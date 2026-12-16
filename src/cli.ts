#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import { join, resolve } from "node:path";
import { buildTodo, emptyExplanations, validateExplanations } from "./explain.js";
import { packGraph, unpackGraph, type PackedGraph } from "./pack.js";
import { loadViewerAssets, renderHtml } from "./render.js";
import { ProjectTooLarge, scanProject, TOOL_VERSION } from "./scan/index.js";
import type { Explanations, Graph } from "./types.js";

const USAGE = `wiredmap ${TOOL_VERSION}: an evidence-backed architecture map for Next.js, Express, NestJS and FastAPI projects.

Usage:
  wiredmap scan [path] [--out dir] [--language en]   Analyse a project. Writes graph.json and explain-todo.json.
  wiredmap render [path] [--out dir]                 Validate explanations.json and write map.html.
  wiredmap map [path] [--out dir]                    scan, then render.

The project is only read, and its code is never executed.
Output goes to <path>/.wiredmap unless --out is given.
Exit codes: 0 success, 1 invalid input, 2 usage error.
`;

interface Options {
  command: string;
  path: string;
  out: string;
  language: string;
}

function parseArguments(argv: string[]): Options | null {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") return null;
  let path = ".";
  let out: string | undefined;
  let language = "en";
  for (let index = 0; index < rest.length; index++) {
    const argument = rest[index] as string;
    if (argument === "--out" || argument === "--language") {
      const value = rest[++index];
      if (!value || value.startsWith("-")) return null;
      if (argument === "--out") out = value;
      else language = value;
    }
    else if (argument.startsWith("-")) return null;
    else path = argument;
  }
  const root = resolve(path);
  return { command, path: root, out: resolve(out ?? join(root, ".wiredmap")), language };
}

/** A problem the person can fix, shown without a stack trace. */
class InputError extends Error {}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new InputError(`${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function readExplanations(directory: string, language: string): unknown {
  const file = join(directory, "explanations.json");
  return existsSync(file) ? readJson(file) : emptyExplanations(language);
}

/** One item per line: readable and easy to compare, without a line per field. */
function writeLines(value: object): string {
  const list = (items: unknown[]) => (items.length === 0 ? "[]" : `[\n${items.map((item) => JSON.stringify(item)).join(",\n")}\n]`);
  const entry = ([key, item]: [string, unknown]): string => `${JSON.stringify(key)}: ${Array.isArray(item) ? list(item) : key === "flowItems" ? `{\n${Object.entries(item as object).map(entry).join(",\n")}\n}` : JSON.stringify(item)}`;
  return `{\n${Object.entries(value).map(entry).join(",\n")}\n}\n`;
}

function runScan(options: Options): Graph {
  const { graph } = scanProject(options.path);
  mkdirSync(options.out, { recursive: true });
  writeFileSync(join(options.out, "graph.json"), writeLines(packGraph(graph)));
  const existing = validateExplanations(graph, readExplanations(options.out, options.language)).clean;
  const todo = buildTodo(graph, existing);
  writeFileSync(join(options.out, "explain-todo.json"), JSON.stringify(todo, null, 2));
  const { stats } = graph;
  console.log(`Scanned ${stats.filesAnalysed} files in ${stats.scanMs} ms: ${graph.routes.length} routes, ${graph.models.length} models, ${graph.services.length} services, ${stats.edgesProven} proven links, ${stats.unknowns} unknowns.`);
  if (graph.routes.length === 0) console.log(`Note: ${graph.project.limits[0]}`);
  console.log(`To explain: ${todo.files.length} files, ${todo.modules.length} modules, ${todo.flows.length} flows.`);
  console.log(`Wrote ${join(options.out, "graph.json")}`);
  return graph;
}

function runRender(options: Options): boolean {
  const graphFile = join(options.out, "graph.json");
  if (!existsSync(graphFile)) {
    console.error(`No scan found at ${graphFile}. Run "wiredmap scan" first.`);
    return false;
  }
  const packed = readJson(graphFile) as PackedGraph;
  if (packed.tool?.version !== TOOL_VERSION) {
    console.error(`${graphFile} was written by another version of wiredmap. Run "wiredmap scan" again.`);
    return false;
  }
  const graph = unpackGraph(packed);
  const report = validateExplanations(graph, readExplanations(options.out, options.language));
  if (report.errors.length > 0) {
    console.error(`explanations.json has ${report.errors.length} problem(s):`);
    for (const error of report.errors) console.error(`  - ${error}`);
    return false;
  }
  if (report.stale.length > 0) console.log(`Dropped ${report.stale.length} explanation(s) whose hash does not match the current code: ${report.stale.join(", ")}`);
  if (report.notInScan.length > 0) console.log(`Dropped ${report.notInScan.length} explanation(s) about something that is not in the scan: ${report.notInScan.join(", ")}`);
  const clean: Explanations = report.clean;
  const output = join(options.out, "map.html");
  writeFileSync(output, renderHtml(graph, clean, loadViewerAssets()));
  console.log(`${report.missing} item(s) still have no explanation.`);
  console.log(`Wrote ${output}`);
  printLeads(graph);
  return true;
}

function printLeads(graph: Graph) {
  const { facts } = graph;
  const leads = [
    ...facts.modelsNotUsedByApp.map((item) => `Table ${item.model} is not reached by any page or API route${item.usedBy.length ? ` (only used by ${item.usedBy.join(", ")})` : ""}.`),
    ...facts.apiRoutesWithoutCaller.map((item) => `API route ${item.route} has no proven caller in this repository${item.possibleCallers.length ? ` (possible: ${item.possibleCallers.map((caller) => `${caller.file}:${caller.line}`).join(", ")})` : ""}.`),
    ...facts.filesWithoutReference.map((path) => `File ${path} has no reference in the scanned code.`),
  ];
  if (leads.length === 0) return;
  console.log("\nWorth checking (leads to review, not proof that code is unused):");
  for (const lead of leads) console.log(`  - ${lead}`);
}

function main(): number {
  const options = parseArguments(process.argv.slice(2));
  if (!options) {
    console.log(USAGE);
    return process.argv.length > 2 && !["--help", "-h", "help"].includes(process.argv[2] as string) ? 2 : 0;
  }
  if (!existsSync(options.path)) {
    console.error(`Path not found: ${options.path}`);
    return 1;
  }
  switch (options.command) {
    case "scan":
      runScan(options);
      return 0;
    case "render":
      return runRender(options) ? 0 : 1;
    case "map":
      runScan(options);
      return runRender(options) ? 0 : 1;
    default:
      console.log(USAGE);
      return 2;
  }
}

/** Node stops at about 4 GB by default, even on a computer with more. A large project starts again with the memory it needs. */
function retryWithMemory(needed: number): number | null {
  const room = totalmem() * 0.75;
  if (process.env.WIREDMAP_RETRY || needed > room) return null;
  const script = process.argv[1] as string;
  const { status } = spawnSync(process.execPath, [`--max-old-space-size=${Math.floor(room / 2 ** 20)}`, script, ...process.argv.slice(2)], { stdio: "inherit", env: { ...process.env, WIREDMAP_RETRY: "1" } });
  return status ?? 1;
}

try {
  process.exitCode = main();
} catch (error) {
  if (!(error instanceof InputError) && !(error instanceof ProjectTooLarge)) throw error;
  const retried = error instanceof ProjectTooLarge ? retryWithMemory(error.needed) : null;
  if (retried === null) console.error(error.message);
  process.exitCode = retried ?? 1;
}
