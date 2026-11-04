#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildTodo, emptyExplanations, validateExplanations } from "./explain.js";
import { loadViewerAssets, renderHtml } from "./render.js";
import { scanProject, TOOL_VERSION } from "./scan/index.js";
import type { Explanations, Graph } from "./types.js";

const USAGE = `wiredmap ${TOOL_VERSION}: an evidence-backed architecture map for Next.js apps.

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
    if (argument === "--out") out = rest[++index];
    else if (argument === "--language") language = rest[++index] ?? "en";
    else if (argument.startsWith("-")) return null;
    else path = argument;
  }
  const root = resolve(path);
  return { command, path: root, out: resolve(out ?? join(root, ".wiredmap")), language };
}

function readExplanations(directory: string, language: string): unknown {
  const file = join(directory, "explanations.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : emptyExplanations(language);
}

function runScan(options: Options): Graph {
  const { graph } = scanProject(options.path);
  mkdirSync(options.out, { recursive: true });
  writeFileSync(join(options.out, "graph.json"), JSON.stringify(graph, null, 2));
  const existing = validateExplanations(graph, readExplanations(options.out, options.language)).clean;
  const todo = buildTodo(graph, existing);
  writeFileSync(join(options.out, "explain-todo.json"), JSON.stringify(todo, null, 2));
  const { stats } = graph;
  console.log(`Scanned ${stats.filesAnalysed} files in ${stats.scanMs} ms: ${graph.routes.length} routes, ${graph.models.length} models, ${graph.services.length} services, ${stats.edgesProven} proven links, ${stats.unknowns} unknowns.`);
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
  const graph = JSON.parse(readFileSync(graphFile, "utf8")) as Graph;
  const report = validateExplanations(graph, readExplanations(options.out, options.language));
  if (report.errors.length > 0) {
    console.error(`explanations.json has ${report.errors.length} problem(s):`);
    for (const error of report.errors) console.error(`  - ${error}`);
    return false;
  }
  if (report.stale.length > 0) console.log(`Dropped ${report.stale.length} stale explanation(s) because the files changed: ${report.stale.join(", ")}`);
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

process.exitCode = main();
