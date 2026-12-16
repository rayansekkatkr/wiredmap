/**
 * Measures the scanner on a real repository.
 *
 *   tsx eval/run.ts <repo> [truth.json]
 *
 * Always runs two checks that need no annotation:
 *   - import cross-check against TypeScript's preProcessFile, a separate parser
 *   - evidence check: the cited line of every proven link must contain the name it claims
 * With a truth file, it also computes precision and recall against hand-written expectations.
 * Exits non-zero below the thresholds, so CI fails when accuracy regresses.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { ts } from "ts-morph";
import { delegateName } from "../src/scan/prismaSchema";
import { scanProject } from "../src/scan/index";
import type { Edge, Graph } from "../src/types";

interface Truth {
  commit: string;
  effects: { file: string; to: string; kind: Edge["kind"]; detail: string }[];
  flows: Record<string, { steps: string[]; models: Record<string, string[]>; services: string[]; rawSql?: boolean; databaseFreeConfirmed?: boolean; provenCallers?: number }>;
  facts: { modelsNotUsedByApp: string[]; apiRoutesWithoutProvenCaller: string[]; routes: Record<string, { kind: string; groups: string[] }> };
}

const EFFECT_KINDS = new Set<Edge["kind"]>(["reads-model", "writes-model", "raw-sql", "uses-service", "uses-validation", "fetches-external", "fetches-route", "links-to-route"]);

function ratio(hit: number, total: number): number {
  return total === 0 ? 1 : hit / total;
}
const percent = (value: number) => `${(value * 100).toFixed(1)}%`;

/** The same check for Python, against CPython's own parser. Skipped when Python is not installed. */
function pythonCrossCheck(root: string, importGraph: Map<string, Set<string>>) {
  let output: string;
  try {
    output = execFileSync("python3", ["-I", join(import.meta.dirname, "python_imports.py"), root], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  } catch {
    return null;
  }
  const { edges, unreadable } = JSON.parse(output) as { edges: [string, string][]; unreadable: string[] };
  const skipped = new Set(unreadable);
  const independent = new Set(edges.map(([from, to]) => `${from}>${to}`));
  const scanned = new Set([...importGraph].filter(([from]) => from.endsWith(".py") && !skipped.has(from)).flatMap(([from, targets]) => [...targets].map((to) => `${from}>${to}`)));
  const agreed = [...scanned].filter((edge) => independent.has(edge)).length;
  return { scanned: scanned.size, independent: independent.size, recall: ratio(agreed, independent.size), precision: ratio(agreed, scanned.size), missed: [...independent].filter((edge) => !scanned.has(edge)), extra: [...scanned].filter((edge) => !independent.has(edge)) };
}

function importCrossCheck(root: string, graph: Graph, importGraph: Map<string, Set<string>>) {
  // Aliases come from the nearest tsconfig.json or jsconfig.json that defines some.
  const optionsOf = (path: string): ts.CompilerOptions => {
    const options: ts.CompilerOptions = { moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext, allowJs: true, jsx: ts.JsxEmit.Preserve };
    for (let folder = dirname(path); ; folder = dirname(folder)) {
      const configPath = ["tsconfig.json", "jsconfig.json"].map((name) => join(root, folder, name)).find((path) => existsSync(path));
      const paths = configPath ? ts.readConfigFile(configPath, ts.sys.readFile).config?.compilerOptions?.paths : undefined;
      if (paths) return { ...options, paths, baseUrl: join(root, folder) };
      if (folder === ".") return options;
    }
  };
  const known = new Set(graph.files.map((file) => file.path));
  const independent = new Set<string>();
  for (const file of graph.files) {
    if (/\.(prisma|py)$/.test(file.path)) continue;
    const text = readFileSync(join(root, file.path), "utf8");
    const options = optionsOf(file.path);
    for (const reference of ts.preProcessFile(text, true, true).importedFiles) {
      const resolved = ts.resolveModuleName(reference.fileName, join(root, file.path), options, ts.sys).resolvedModule;
      if (!resolved) continue;
      const target = relative(root, resolved.resolvedFileName).split(sep).join("/");
      // A .d.ts describes its .js neighbour, which is the file that runs.
      const stem = target.replace(/\.d\.[cm]?ts$/, "");
      const runs = known.has(target) ? target : [".js", ".jsx", ".mjs", ".cjs"].map((extension) => `${stem}${extension}`).find((candidate) => known.has(candidate));
      if (runs) independent.add(`${file.path}>${runs}`);
    }
  }
  const scanned = new Set([...importGraph].filter(([from]) => !from.endsWith(".py")).flatMap(([from, targets]) => [...targets].map((to) => `${from}>${to}`)));
  const agreed = [...scanned].filter((edge) => independent.has(edge)).length;
  return {
    scanned: scanned.size,
    independent: independent.size,
    recall: ratio(agreed, independent.size),
    precision: ratio(agreed, scanned.size),
    missed: [...independent].filter((edge) => !scanned.has(edge)),
    extra: [...scanned].filter((edge) => !independent.has(edge)),
  };
}

function evidenceCheck(root: string, graph: Graph) {
  const cache = new Map<string, string[]>();
  const lineOf = (file: string, line: number) => {
    let lines = cache.get(file);
    if (!lines) {
      lines = readFileSync(join(root, file), "utf8").split(/\r?\n/);
      cache.set(file, lines);
    }
    return lines[line - 1] ?? "";
  };
  const failures: string[] = [];
  let checked = 0;
  for (const edge of graph.edges) {
    if (edge.state !== "proven" || edge.kind === "wrapped-by") continue;
    let name: string | undefined;
    const inPrisma = graph.models.find((model) => model.id === edge.to)?.file.endsWith(".prisma");
    if (edge.kind === "reads-model" || edge.kind === "writes-model") name = inPrisma ? delegateName(edge.to.slice(6)) : edge.detail;
    else if (edge.kind === "reads-env") name = edge.detail ?? edge.to.slice(4);
    else if (edge.kind === "raw-sql") name = edge.detail;
    else if (edge.kind === "fetches-external") name = edge.to.slice(9);
    else if (edge.kind === "dynamic-import") name = lineOf(edge.evidence.file, edge.evidence.line).includes("require") ? "require" : "import";
    else if (edge.kind === "side-effect-import") name = "import";
    else if (edge.kind === "fetches-route" || edge.kind === "links-to-route") name = edge.detail;
    else if (edge.kind === "uses-service" && !edge.detail) name = graph.services.find((service) => service.id === edge.to)?.pkg;
    else name = edge.detail ?? edge.to.slice(edge.to.lastIndexOf("#") + 1);
    if (!name || name === "default" || name === "<module>") continue;
    checked++;
    if (!lineOf(edge.evidence.file, edge.evidence.line).includes(name)) failures.push(`${edge.evidence.file}:${edge.evidence.line} should mention ${name} (${edge.kind})`);
  }
  return { checked, failures };
}

function truthCheck(graph: Graph, truth: Truth) {
  const problems: string[] = [];
  const keyOf = (file: string, to: string, kind: string, detail?: string) => `${file}|${to}|${kind}|${detail ?? ""}`;
  const expected = new Set(truth.effects.map((effect) => keyOf(effect.file, effect.to, effect.kind, effect.detail)));
  const actual = new Set(graph.edges.filter((edge) => EFFECT_KINDS.has(edge.kind) && edge.state === "proven").map((edge) => keyOf(edge.evidence.file, edge.to, edge.kind, edge.detail)));
  const hits = [...actual].filter((key) => expected.has(key)).length;
  for (const key of expected) if (!actual.has(key)) problems.push(`Missed link: ${key}`);
  for (const key of actual) if (!expected.has(key)) problems.push(`Invented link: ${key}`);

  let flowChecks = 0;
  let flowPasses = 0;
  const check = (condition: boolean, message: string) => {
    flowChecks++;
    if (condition) flowPasses++;
    else problems.push(message);
  };
  for (const [id, want] of Object.entries(truth.flows)) {
    const flow = graph.flows.find((candidate) => candidate.id === id);
    if (!flow) {
      check(false, `Missing flow ${id}`);
      continue;
    }
    const steps = new Set(flow.steps.map((step) => step.id));
    for (const step of want.steps) check(steps.has(step), `${id}: missing step ${step}`);
    const models = Object.fromEntries(flow.touches.models.map((model) => [model.name, model.ops]));
    check(JSON.stringify(models) === JSON.stringify(want.models), `${id}: models ${JSON.stringify(models)}`);
    check(JSON.stringify(flow.touches.services) === JSON.stringify(want.services), `${id}: services ${JSON.stringify(flow.touches.services)}`);
    if (want.rawSql !== undefined) check(flow.touches.rawSql === want.rawSql, `${id}: rawSql`);
    if (want.databaseFreeConfirmed !== undefined) check(flow.databaseFreeConfirmed === want.databaseFreeConfirmed, `${id}: databaseFreeConfirmed`);
    if (want.provenCallers !== undefined) check(flow.callers.length === want.provenCallers, `${id}: proven callers ${flow.callers.length}`);
  }
  check(JSON.stringify(graph.facts.modelsNotUsedByApp.map((model) => model.model).sort()) === JSON.stringify(truth.facts.modelsNotUsedByApp), "modelsNotUsedByApp");
  check(JSON.stringify(graph.facts.apiRoutesWithoutCaller.map((route) => route.route).sort()) === JSON.stringify(truth.facts.apiRoutesWithoutProvenCaller), "apiRoutesWithoutCaller");
  for (const [url, want] of Object.entries(truth.facts.routes)) {
    const route = graph.routes.find((candidate) => candidate.url === url);
    check(route?.kind === want.kind && JSON.stringify(route?.groups) === JSON.stringify(want.groups), `route ${url}`);
  }
  return { expected: expected.size, actual: actual.size, hits, precision: ratio(hits, actual.size), recall: ratio(hits, expected.size), flowChecks, flowPasses, problems };
}

function main(): number {
  const [repoArgument, truthArgument] = process.argv.slice(2);
  if (!repoArgument) {
    console.error("Usage: tsx eval/run.ts <repo> [truth.json]");
    return 2;
  }
  const root = resolve(repoArgument);
  const { graph, importGraph } = scanProject(root);
  console.log(`${graph.project.name} at ${graph.project.commit?.slice(0, 7) ?? "no commit"}: ${graph.stats.filesAnalysed} files, ${graph.stats.loc} lines, ${graph.routes.length} routes, ${graph.models.length} models, scanned in ${graph.stats.scanMs} ms`);
  console.log(`${graph.stats.edgesProven} proven links, ${graph.stats.unknowns} unknown notes, ${graph.flows.length} flows`);

  let failed = false;
  const imports = importCrossCheck(root, graph, importGraph);
  console.log(`\nImport cross-check against ts.preProcessFile: ${imports.scanned} scanned, ${imports.independent} independent`);
  console.log(`  recall ${percent(imports.recall)}, precision ${percent(imports.precision)}`);
  for (const edge of imports.missed.slice(0, 15)) console.log(`  missed: ${edge}`);
  for (const edge of imports.extra.slice(0, 15)) console.log(`  extra: ${edge}`);
  if (imports.recall < 0.98 || imports.precision < 0.98) failed = true;
  if (graph.files.some((file) => file.path.endsWith(".py"))) {
    const python = pythonCrossCheck(root, importGraph);
    if (!python) console.log("\nPython imports not checked: python3 is not available");
    else {
      console.log(`\nPython import cross-check against CPython: ${python.scanned} scanned, ${python.independent} independent`);
      console.log(`  recall ${percent(python.recall)}, precision ${percent(python.precision)}`);
      for (const edge of python.missed.slice(0, 15)) console.log(`  missed: ${edge}`);
      for (const edge of python.extra.slice(0, 15)) console.log(`  extra: ${edge}`);
      if (python.recall < 0.98 || python.precision < 0.98) failed = true;
    }
  }

  const evidence = evidenceCheck(root, graph);
  console.log(`\nEvidence check: ${evidence.checked} proven links, ${evidence.failures.length} whose cited line lacks the claimed name`);
  for (const failure of evidence.failures.slice(0, 15)) console.log(`  ${failure}`);
  if (evidence.failures.length / Math.max(1, evidence.checked) > 0.02) failed = true;

  if (truthArgument) {
    const truth = JSON.parse(readFileSync(resolve(truthArgument), "utf8")) as Truth;
    if (graph.project.commit !== truth.commit) {
      console.error(`\nTruth file is for commit ${truth.commit}, but the repository is at ${graph.project.commit}.`);
      return 1;
    }
    const result = truthCheck(graph, truth);
    console.log(`\nHand-written truth: ${result.expected} links to data, services, validation and routes`);
    console.log(`  precision ${percent(result.precision)} (${result.hits}/${result.actual}), recall ${percent(result.recall)} (${result.hits}/${result.expected})`);
    console.log(`  flow and fact expectations: ${result.flowPasses}/${result.flowChecks}`);
    for (const problem of result.problems) console.log(`  ${problem}`);
    if (result.problems.length > 0) failed = true;
  }
  console.log(failed ? "\nFAILED" : "\nPASSED");
  return failed ? 1 : 0;
}

process.exitCode = main();
