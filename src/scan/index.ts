import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { version } from "../../package.json";
import { SCHEMA_VERSION, type Edge, type FileNode, type Framework, type Graph, type ModelNode, type Reach } from "../types.js";
import { analyzeProject } from "./analyze.js";
import { discoverFiles, gitInfo, hashContent, packageDependencies } from "./files.js";
import { buildModules, layerFor } from "./modules.js";
import { classifyFile, findAppDir, findNestedApps, findPagesDir, usesNext } from "./next.js";
import { generatedClientDirs, isInside, parsePrismaSchema } from "./prismaSchema.js";
import { buildAdjacency, buildFlows, computeFacts, reachableFrom } from "./trace.js";

export const TOOL_VERSION: string = version;

const BASE_LIMITS = [
  "Links built at runtime (computed URLs, values passed through props or database content) stay unknown.",
  "A Prisma client passed to other code is only followed into parameters typed as a Prisma client. Elsewhere it is noted as unknown.",
  "Databases are recognised through Prisma and a fixed list of libraries. One reached through any other library is missed.",
  "SQL in raw queries is not parsed.",
];

export interface ScanResult {
  graph: Graph;
  importGraph: Map<string, Set<string>>;
}

export function scanProject(rootInput: string): ScanResult {
  const startedAt = Date.now();
  const root = resolve(rootInput);
  const discovered = discoverFiles(root);
  const schemas = discovered.prismaSchemas.map((file) => ({ file, source: readFileSync(join(root, file), "utf8") }));
  const models: ModelNode[] = schemas.flatMap(({ file, source }) => parsePrismaSchema(file, source));
  const generatedClients = schemas.flatMap(({ file, source }) => generatedClientDirs(file, source));
  // A committed generated client is not the app's own code.
  const written = discovered.code.filter((path) => !isInside(path, generatedClients));
  discovered.ignoredCount += discovered.code.length - written.length;
  discovered.code = written;
  const dependencies = packageDependencies(root);
  const appDir = findAppDir(discovered.code);
  const pagesDir = usesNext(discovered.code, dependencies.all) ? findPagesDir(discovered.code) : null;
  const analysis = analyzeProject(root, discovered.code, models, { appDir, pagesDir, otherRoutes: [], generatedClients, workspacePackages: dependencies.workspace });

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
    discovered.code.map((path) => {
      const kind = classifyFile(path, appDir, pagesDir);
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

  const schemaFiles = discovered.prismaSchemas.map((path) => ({ path, kind: "schema" as const, layer: "data" as const }));
  const codeForModules = discovered.code.map((path) => {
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

  const flows = buildFlows(analysis.routes, edges, adjacency, symbolById, modelById, serviceById, analysis.unknowns);
  const facts = computeFacts(files, analysis.routes, models, edges, appReached);

  const limits = [...analysis.limits, ...BASE_LIMITS];
  if (analysis.routes.length === 0) {
    const nested = findNestedApps(discovered.code);
    limits.unshift(`No page or API route was found, so this scan has no entry points.${nested.length > 0 ? ` Scan one of these folders instead: ${nested.join(", ")}.` : ""}`);
  }
  if (analysis.unsupportedRouteFiles.length > 0) limits.unshift(`${analysis.unsupportedRouteFiles.length} parallel or intercepting route file(s) are not analysed.`);

  const { commit, repoUrl, changedFiles } = gitInfo(root);
  return {
    importGraph: analysis.importGraph,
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
        filesAnalysed: discovered.code.length + discovered.prismaSchemas.length,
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
