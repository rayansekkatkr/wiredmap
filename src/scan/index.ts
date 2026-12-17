import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { getHeapStatistics } from "node:v8";
import { version } from "../../package.json";
import { SCHEMA_VERSION, type Edge, type FileNode, type Framework, type Graph, type ModelNode, type Reach } from "../types.js";
import { analyzeProject, type AnalysisResult } from "./analyze.js";
import { type ScanOptions, discoverFiles, gitInfo, hashContent, listedDependencies, localPackages, packageDependencies } from "./files.js";
import { buildModules, layerFor } from "./modules.js";
import { classifyFile, findAppDir, findNestedApps, findPagesDir, usesNext } from "./next.js";
import { analyzePython, classifyPython, type PythonAnalysis } from "./python.js";
import { generatedClientDirs, isInside, parsePrismaSchema } from "./prismaSchema.js";
import { packageFinder, TableChoice, TableNames } from "./tables.js";
import { buildAdjacency, buildFlows, computeFacts, reachableFrom } from "./trace.js";

export const TOOL_VERSION: string = version;

const BASE_LIMITS = [
  "Links built at runtime (computed URLs, values passed through props or database content) stay unknown.",
  "A Prisma client passed to other code is only followed into parameters typed as a Prisma client. Elsewhere it is noted as unknown.",
  "Databases are recognised through Prisma and a fixed list of libraries. One reached through any other library is missed.",
  "SQL in raw queries is not parsed.",
];

/** A project that would not fit in memory. */
export class ProjectTooLarge extends Error {
  constructor(
    message: string,
    readonly needed: number
  ) {
    super(message);
  }
}

export interface ScanResult {
  graph: Graph;
  importGraph: Map<string, Set<string>>;
  /** Where the code of each symbol is written in its file. */
  code: AnalysisResult["code"];
  /** Every symbol that runs once these do. */
  reachedFrom: (entries: string[]) => Set<string>;
}

export type { ScanOptions } from "./files.js";

/** Adds what the Python reader found, so that the rest of the scan sees one project. */
function mergePython(analysis: AnalysisResult, python: PythonAnalysis): AnalysisResult {
  const services = new Map([...analysis.services, ...python.services].map((service) => [service.id, service]));
  return {
    ...analysis,
    edges: [...analysis.edges, ...python.edges],
    unknowns: [...analysis.unknowns, ...python.unknowns],
    symbols: [...analysis.symbols, ...python.symbols],
    services: [...services.values()],
    importGraph: new Map([...analysis.importGraph, ...python.importGraph]),
    exportsByFile: new Map([...analysis.exportsByFile, ...python.exportsByFile]),
    models: [...analysis.models, ...python.models],
    startupFiles: new Set([...analysis.startupFiles, ...python.startupFiles]),
    backgroundEntries: [...analysis.backgroundEntries, ...python.backgroundEntries],
    usedTests: new Set([...analysis.usedTests, ...python.usedTests]),
    limits: [...analysis.limits, ...python.limits],
    code: new Map([...analysis.code, ...python.code]),
  };
}

export function scanProject(rootInput: string, options: ScanOptions = {}): ScanResult {
  const startedAt = Date.now();
  const root = resolve(rootInput);
  const discovered = discoverFiles(root, options);
  // TypeScript keeps about 45 bytes in memory for each byte of source. Better to say so now than to stop halfway.
  const needed = discovered.codeBytes * 45;
  const available = getHeapStatistics().heap_size_limit;
  if (needed > available) {
    const apps = [...new Set(discovered.manifests.map((path) => path.slice(0, -"/package.json".length)))].filter((path) => /^(apps?|packages|services)\/[^/]+$/.test(path)).slice(0, 6);
    throw new ProjectTooLarge(`This project is too large to scan at once: ${discovered.code.length} JavaScript and TypeScript files need about ${Math.round(needed / 1e9)} GB of memory, and ${Math.round(available / 1e9)} GB is available.${apps.length > 0 ? ` Scan one folder at a time, such as ${apps.join(", ")}.` : " Scan one folder at a time."}`, needed);
  }
  const schemas = discovered.prismaSchemas.map((file) => ({ file, source: readFileSync(join(root, file), "utf8") }));
  const packageOf = packageFinder(discovered.manifests);
  const tables = new TableNames(packageOf);
  const models: ModelNode[] = schemas.flatMap(({ file, source }) => parsePrismaSchema(file, source)).map((model) => tables.add(model));
  const clients = new Map(schemas.map(({ file, source }) => [file, generatedClientDirs(file, source)]));
  const generatedClients = [...clients.values()].flat();
  // A committed generated client is not the app's own code.
  const written = discovered.code.filter((path) => !isInside(path, generatedClients));
  discovered.ignoredCount += discovered.code.length - written.length;
  discovered.code = written;
  const dependencies = packageDependencies(root);
  const appDir = findAppDir(discovered.code, usesNext(discovered.code, dependencies.all));
  const pagesDir = usesNext(discovered.code, dependencies.all) ? findPagesDir(discovered.code) : null;
  const python = analyzePython(root, discovered.python, tables);
  const analysis = mergePython(analyzeProject(root, discovered.code, models, { appDir, pagesDir, tables, tableChoice: new TableChoice(packageOf, clients), otherRoutes: python.routes, generatedClients, workspacePackages: dependencies.workspace, localPackages: localPackages(root, discovered.manifests), dependencies: new Set([...dependencies.all, ...listedDependencies(root, discovered.manifests)]) }), python);
  const allCode = [...discovered.code, ...discovered.python];

  // Framework conventions are links too: a layout wraps the pages under it.
  const edges: Edge[] = [...analysis.edges];
  for (const route of analysis.routes) {
    for (const layout of route.layouts) {
      if (route.entrySymbols[0]) edges.push({ from: route.entrySymbols[0], to: analysis.symbolForExport(layout, "default"), kind: "wrapped-by", state: "proven", evidence: { file: layout, line: 1 } });
    }
  }

  models.push(...analysis.models.filter((model) => !models.some((known) => known.id === model.id)));
  const adjacency = buildAdjacency(edges, analysis.startupFiles);
  const symbolById = new Map(analysis.symbols.map((symbol) => [symbol.id, symbol]));
  const modelById = new Map(models.map((model) => [model.id, model]));
  const serviceById = new Map(analysis.services.map((service) => [service.id, service]));

  const isBackend = analysis.routes.some((route) => !route.framework.startsWith("next-"));
  const routeFiles = new Set(analysis.routes.flatMap((route) => route.handlers.map((handler) => handler.file)));
  const modelFiles = new Set(analysis.models.map((model) => model.file));
  const kinds = new Map(
    allCode.map((path) => {
      const kind = path.endsWith(".py") ? classifyPython(path, analysis.usedTests.has(path)) : classifyFile(path, appDir, pagesDir, analysis.usedTests.has(path));
      if (python.scriptFiles.has(path) && kind === "logic" && !analysis.startupFiles.has(path) && ![...python.importGraph.values()].some((targets) => targets.has(path))) return [path, "tooling" as const];
      if (isBackend && kind !== "test" && /(^|\/)(migrations?|seeds?|seeders|alembic)\//.test(path)) return [path, "tooling" as const];
      return [path, kind === "logic" && routeFiles.has(path) ? ("route" as const) : kind];
    })
  );
  const appEntries: string[] = [...analysis.backgroundEntries];
  for (const route of analysis.routes) appEntries.push(...route.handlers.flatMap((handler) => [...handler.entries, ...handler.around.map((item) => item.entry)]), ...route.entrySymbols);
  for (const [path, kind] of kinds) {
    if (kind === "layout" || kind === "special" || kind === "middleware" || kind === "metadata") {
      appEntries.push(...(analysis.exportsByFile.get(path) ?? []).map((name) => analysis.symbolForExport(path, name)), `${path}#<module>`);
    }
    if ((kind === "page" || kind === "route") && !analysis.startupFiles.has(path)) appEntries.push(`${path}#<module>`);
  }
  const appReached = reachableFrom(appEntries, adjacency);
  // Starting the server loads files too, but that says nothing about what a request reaches.
  const started = reachableFrom([...analysis.startupFiles].map((path) => `${path}#<module>`), buildAdjacency(edges));
  const reachedFiles = new Set([...appReached, ...started].filter((id) => id.includes("#")).map((id) => id.slice(0, id.lastIndexOf("#"))));

  const importedBy = new Map<string, Set<string>>();
  for (const [from, targets] of analysis.importGraph) {
    for (const target of targets) (importedBy.get(target) ?? importedBy.set(target, new Set()).get(target))?.add(from);
  }

  // Links skip over barrels, so a barrel imported by reached code counts as reached too.
  for (let changed = true; changed; ) {
    changed = false;
    for (const file of analysis.reexportingFiles) {
      if (!reachedFiles.has(file) && [...(importedBy.get(file) ?? [])].some((importer) => reachedFiles.has(importer))) {
        reachedFiles.add(file);
        changed = true;
      }
    }
  }

  // Python loads `__init__.py` whenever it loads something from that folder.
  for (const path of python.packageFiles) {
    const folder = path.slice(0, -"__init__.py".length);
    if ([...reachedFiles].some((reached) => reached.startsWith(folder))) reachedFiles.add(path);
  }

  const schemaFiles = discovered.prismaSchemas.map((path) => ({ path, kind: "schema" as const, layer: "data" as const }));
  const codeForModules = allCode.map((path) => {
    const kind = kinds.get(path) ?? "other";
    return { path, kind, layer: layerFor(kind, path, analysis.clientFiles.has(path) || modelFiles.has(path), isBackend) };
  });
  const { modules, moduleOf } = buildModules([...codeForModules, ...schemaFiles], appDir, pagesDir, isBackend ? analysis.routes.map((route) => route.url) : null);

  const files: FileNode[] = [];
  let totalLoc = 0;
  const entryKinds = new Set(["page", "layout", "route", "metadata", "special", "middleware"]);
  for (const { path, kind, layer } of [...codeForModules, ...schemaFiles]) {
    const text = readFileSync(join(root, path), "utf8");
    const loc = text.split(/\r?\n/).length;
    totalLoc += loc;
    let reach: Reach;
    if (entryKinds.has(kind)) reach = "entry";
    else if (kind === "config" || kind === "test" || kind === "tooling" || kind === "schema") reach = "not-applicable";
    else if (reachedFiles.has(path)) reach = "reachable";
    else if (importedBy.get(path)?.size) reach = "referenced";
    else if (discovered.unreadInterfaces > 0 && !path.endsWith(".py")) reach = "not-applicable";
    else reach = "none";
    const segments = path.split("/");
    const tags = segments.filter((segment) => segment.startsWith("(") && segment.endsWith(")")).map((segment) => segment.slice(1, -1));
    files.push({
      path,
      loc,
      hash: hashContent(text),
      kind,
      layer,
      moduleId: moduleOf.get(path) ?? "module:unclassified",
      isClient: analysis.useClientFiles.has(path),
      exports: analysis.exportsByFile.get(path) ?? [],
      tags,
      reach,
    });
  }

  const flows = buildFlows(analysis.routes, edges, adjacency, symbolById, modelById, serviceById, analysis.unknowns, new Map(files.map((file) => [file.path, file.hash])));
  const facts = computeFacts(files, analysis.routes, models, edges, appReached);

  const limits = [...analysis.limits, ...BASE_LIMITS];
  if (discovered.skippedTests > 0) limits.unshift(`${discovered.skippedTests} test file(s) were left out, because the project is large. A file that only they use is reported as unreferenced.`);
  if (discovered.unreadInterfaces > 0) limits.unshift(`${discovered.unreadInterfaces} .vue, .svelte or .astro file(s) are not read. JavaScript files that only they use are not reported as unreferenced.`);
  const nestedApps = appDir || pagesDir || analysis.routes.length === 0 ? [] : findNestedApps(discovered.code);
  if (nestedApps.length > 0) limits.unshift(`The pages of the Next.js app in ${nestedApps.join(", ")} are not read from here. Scan that folder on its own to see them.`);
  if (analysis.unsupportedRouteFiles.length > 0) limits.unshift(`${analysis.unsupportedRouteFiles.length} parallel or intercepting route file(s) are not analysed.`);

  // Last, so that it comes first: without routes, nothing else on the map matters as much.
  if (analysis.routes.length === 0) {
    const nested = findNestedApps(discovered.code);
    limits.unshift(`No page or API route was found, so this scan has no entry points.${nested.length > 0 ? ` Scan one of these folders instead: ${nested.join(", ")}.` : ""}`);
  }

  const { commit, repoUrl, changedFiles } = gitInfo(root);
  return {
    importGraph: analysis.importGraph,
    code: analysis.code,
    reachedFrom: (entries) => reachableFrom(entries, adjacency),
    graph: {
      schemaVersion: SCHEMA_VERSION,
      tool: { name: "wiredmap", version: TOOL_VERSION },
      project: {
        name: repoUrl?.split("/").pop() ?? basename(root),
        commit,
        repoUrl,
        changedFiles,
        frameworks: [...new Set<Framework>(analysis.routes.map((route) => route.framework))].sort(),
        limits,
      },
      stats: {
        filesAnalysed: allCode.length + discovered.prismaSchemas.length,
        filesIgnored: discovered.ignoredCount,
        loc: totalLoc,
        edgesProven: edges.filter((edge) => edge.state === "proven").length,
        unknowns: analysis.unknowns.length + edges.filter((edge) => edge.state === "unknown").length,
        scanMs: Date.now() - startedAt,
      },
      files: files.sort((a, b) => a.path.localeCompare(b.path)),
      symbols: analysis.symbols,
      routes: analysis.routes,
      models,
      services: analysis.services,
      edges,
      unknowns: analysis.unknowns,
      flows,
      modules,
      facts,
    },
  };
}
