#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import { join, resolve } from "node:path";
import { compareSnapshots } from "./diff.js";
import { diffMarkdown } from "./diffMarkdown.js";
import { diffText, statusOf, summarise } from "./diffText.js";
import { buildTodo, emptyExplanations, validateExplanations } from "./explain.js";
import { graphProblem, packGraph, unpackGraph, type PackedGraph } from "./pack.js";
import { loadViewerAssets, renderHtml } from "./render.js";
import { discoverFiles, gitInfo, readText } from "./scan/files.js";
import { ProjectTooLarge, scanProject, TOOL_VERSION } from "./scan/index.js";
import { withoutSecrets } from "./scan/shared.js";
import { takeSnapshot } from "./snapshot.js";
import type { Explanations, Graph } from "./types.js";
import { chooseVersions, Copies, type Copy, type Version, VersionError } from "./versions.js";

const USAGE = `wiredmap ${TOOL_VERSION}: see what a pull request changes in your app, and map the whole app.
For Next.js, Express, NestJS and FastAPI.

Usage:
  wiredmap scan [path] [--out dir] [--language en]   Analyse a project. Writes graph.json and explain-todo.json.
  wiredmap render [path] [--out dir]                 Validate explanations.json and write map.html.
  wiredmap map [path] [--out dir]                    scan, then render.
  wiredmap diff [from] [to] [--path folder] [--out dir] [--direct] [--markdown]
                                                     Compare two versions. Writes diff.json, and diff.md with --markdown.
  wiredmap --version

diff compares your last commit with your files as they are now, or the commits, branches and tags you give:
  wiredmap diff              what you have not committed yet
  wiredmap diff main         everything since you left main
  wiredmap diff v1.2 v1.3    two releases
When two branches went separate ways, the comparison starts at their last common commit. --direct compares them as they are.

The project is only read, and its code is never executed.
Output goes to <path>/.wiredmap unless --out is given.
Exit codes: 0 success, 1 invalid input, 2 usage error.
`;

interface Options {
  command: string;
  path: string;
  out: string;
  /** False for the usual `.wiredmap` folder inside the project. */
  isOutGiven: boolean;
  language: string;
  /** For `diff`: the commits to compare, and whether to ignore their common past. */
  versions: string[];
  isDirect: boolean;
  /** Also write the result for a pull request. */
  isMarkdown: boolean;
}

const COMMANDS = ["scan", "render", "map", "diff"];

/** Returns the options, or what is wrong with them. */
function parseArguments(argv: string[]): Options | string {
  const [command = "", ...rest] = argv;
  if (!COMMANDS.includes(command)) return `Unknown command "${command}". Use ${COMMANDS.join(", ")} or --help.`;
  const isDiff = command === "diff";
  const versions: string[] = [];
  let isDirect = false;
  let isMarkdown = false;
  let path: string | undefined;
  let out: string | undefined;
  let language = "en";
  for (let index = 0; index < rest.length; index++) {
    const argument = rest[index] as string;
    const [name = "", joined] = argument.startsWith("--") && argument.includes("=") ? [argument.slice(0, argument.indexOf("=")), argument.slice(argument.indexOf("=") + 1)] : [argument];
    if (isDiff && argument === "--direct") isDirect = true;
    else if (isDiff && argument === "--markdown") isMarkdown = true;
    else if (name === "--out" || (name === "--language" && !isDiff) || (name === "--path" && isDiff)) {
      const value = joined ?? rest[++index];
      if (!value || (joined === undefined && value.startsWith("-"))) return `${name} needs a value.`;
      if (name === "--out") out = value;
      else if (name === "--path") path = value;
      else if (/^[a-z]{2,3}([-_][a-z0-9]{2,8})*$/i.test(value)) language = value;
      else return `"${value}" is not a language code, such as en, fr or pt-BR.`;
    } else if (argument.startsWith("-")) return `Unknown option "${argument}".`;
    else if (isDiff) {
      versions.push(argument);
      if (versions.length > 2) return `Give two versions at most: "${versions.join('", "')}".`;
    } else if (path !== undefined) return `Give one folder, not two: "${path}" and "${argument}".`;
    else path = argument;
  }
  const root = resolve(path ?? ".");
  return { command, path: root, out: resolve(out ?? join(root, ".wiredmap")), isOutGiven: out !== undefined, language, versions, isDirect, isMarkdown };
}

/** A problem the person can fix, shown without a stack trace. */
class InputError extends Error {}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readText(file));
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

/**
 * Creates the output folder. A repository could contain `.wiredmap` as a link to another folder of the computer,
 * so the usual folder is only used when it is a real one.
 */
function prepareOutput({ out, isOutGiven }: Options) {
  const found = lstatSync(out, { throwIfNoEntry: false });
  if (found?.isSymbolicLink() && !isOutGiven) throw new InputError(`${out} is a link to another folder. Remove it, or choose a folder with --out.`);
  if (found && !statSync(out, { throwIfNoEntry: false })?.isDirectory()) throw new InputError(`${out} is not a folder.`);
  mkdirSync(out, { recursive: true });
}

/** Writes beside the old file, then swaps them: a link is replaced instead of followed, and a stopped run leaves no half file. */
function writeOutput(options: Options, name: string, text: string): string {
  const file = join(options.out, name);
  if (lstatSync(file, { throwIfNoEntry: false })?.isDirectory()) throw new InputError(`${file} is a folder.`);
  const waiting = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(waiting, text, { flag: "wx" });
    renameSync(waiting, file);
  } catch (error) {
    rmSync(waiting, { force: true });
    throw error;
  }
  return file;
}

function runScan(options: Options): Graph {
  const { graph } = scanProject(options.path);
  prepareOutput(options);
  const written = writeOutput(options, "graph.json", withoutSecrets(writeLines(packGraph(graph))));
  const existing = validateExplanations(graph, readExplanations(options.out, options.language)).clean;
  const todo = buildTodo(graph, existing);
  writeOutput(options, "explain-todo.json", withoutSecrets(JSON.stringify(todo, null, 2)));
  const { stats } = graph;
  console.log(`Scanned ${stats.filesAnalysed} files in ${stats.scanMs} ms: ${graph.routes.length} routes, ${graph.models.length} models, ${graph.services.length} services, ${stats.edgesProven} proven links, ${stats.unknowns} unknowns.`);
  if (graph.routes.length === 0) console.log(`Note: ${graph.project.limits[0]}`);
  console.log(`To explain: ${todo.files.length} files, ${todo.modules.length} modules, ${todo.flows.length} flows.`);
  console.log(`Wrote ${written}`);
  return graph;
}

function runRender(options: Options): boolean {
  const graphFile = join(options.out, "graph.json");
  if (!existsSync(graphFile)) {
    console.error(`No scan found at ${graphFile}. Run "wiredmap scan" first.`);
    return false;
  }
  const packed = readJson(graphFile) as PackedGraph | null;
  if (typeof packed?.tool?.version === "string" && packed.tool.version !== TOOL_VERSION) {
    console.error(`${graphFile} was written by another version of wiredmap. Run "wiredmap scan" again.`);
    return false;
  }
  const problem = graphProblem(packed);
  if (problem) {
    console.error(`${graphFile} is damaged: ${problem}. Run "wiredmap scan" again.`);
    return false;
  }
  const graph = unpackGraph(packed as PackedGraph);
  const report = validateExplanations(graph, readExplanations(options.out, options.language));
  if (report.errors.length > 0) {
    console.error(`explanations.json has ${report.errors.length} problem(s):`);
    for (const error of report.errors) console.error(`  - ${error}`);
    return false;
  }
  if (report.stale.length > 0) console.log(`Dropped ${report.stale.length} explanation(s) whose hash does not match the current code: ${report.stale.join(", ")}`);
  if (report.notInScan.length > 0) console.log(`Dropped ${report.notInScan.length} explanation(s) about something that is not in the scan: ${report.notInScan.join(", ")}`);
  const clean: Explanations = report.clean;
  prepareOutput(options);
  const output = writeOutput(options, "map.html", renderHtml(graph, clean, loadViewerAssets()));
  console.log(`${report.missing} item(s) still have no explanation.`);
  console.log(`Wrote ${output}`);
  printLeads(graph);
  return true;
}

/** Compares two versions with the same scanner and the same rules, on copies of both. */
function runDiff(options: Options): number {
  const comparison = chooseVersions(options.path, options.versions, options.isDirect);
  const copies = new Copies(comparison);
  // Ctrl+C would leave the copies behind.
  const stop = () => {
    copies.remove();
    process.exit(130);
  };
  process.once("SIGINT", stop).once("SIGTERM", stop);
  try {
    const before = copies.make("before", comparison.from);
    const after = copies.make("after", comparison.to);
    // A project that became large between the two would otherwise be read in two ways.
    const sizes = [before, after].map(({ root, files }) => discoverFiles(root, { files }).isLarge);
    const isLarge = { code: sizes.some((size) => size.code), python: sizes.some((size) => size.python) };
    const look = ({ root, files }: Copy) => takeSnapshot(scanProject(root, { files, isLarge }), root);
    const old = look(before);
    const now = look(after);
    const { renamed, changed } = copies.changes();
    const diff = compareSnapshots(old, now, renamed);

    prepareOutput(options);
    const version = ({ name, commit }: Version) => ({ name, commit });
    const limits = [...new Set([...old.limits, ...now.limits])];
    const written = writeOutput(options, "diff.json", withoutSecrets(`${JSON.stringify({ schemaVersion: 1, tool: { name: "wiredmap", version: TOOL_VERSION }, folder: comparison.folder, from: version(comparison.from), to: version(comparison.to), ...(comparison.split ? { split: comparison.split } : {}), filesChanged: changed, status: statusOf(diff), summary: summarise(diff), limits, ...diff }, null, 2)}\n`));

    const short = ({ name, commit }: Version) => (commit === null ? name : commit.startsWith(name) ? commit.slice(0, 7) : `${name} (${commit.slice(0, 7)})`);
    console.log(`Compared ${short(comparison.from)} with ${short(comparison.to)}${comparison.folder ? `, in ${comparison.folder}` : ""}: ${diff.compared.before} requests before, ${diff.compared.after} after, ${changed === -1 ? "an unknown number of" : changed} file(s) changed.`);
    if (comparison.split) console.log(`These versions went separate ways, so the comparison starts at their last common commit, ${comparison.split.base.slice(0, 7)}.`);
    const skipped = before.skipped + after.skipped;
    if (skipped > 0) console.log(`${skipped} file(s) could not be copied and are left out.`);
    for (const line of diffText(diff)) console.log(withoutSecrets(line));
    console.log("\nOnly what the scan can read is compared. Something no longer found is not proof that it was removed.");
    console.log(`Wrote ${written}`);
    if (options.isMarkdown) {
      const { repoUrl } = gitInfo(comparison.top);
      const report = diffMarkdown(diff, { repository: repoUrl, from: comparison.from.commit, to: comparison.to.commit, folder: comparison.folder, toolVersion: TOOL_VERSION });
      console.log(`Wrote ${writeOutput(options, "diff.md", withoutSecrets(report))}`);
    }
    return 0;
  } finally {
    process.off("SIGINT", stop).off("SIGTERM", stop);
    copies.remove();
  }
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
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.some((argument) => argument === "--help" || argument === "-h") || argv[0] === "help") {
    console.log(USAGE);
    return 0;
  }
  if (argv[0] === "--version" || argv[0] === "-v") {
    console.log(TOOL_VERSION);
    return 0;
  }
  const options = parseArguments(argv);
  if (typeof options === "string") {
    console.error(`${options}\n\n${USAGE}`);
    return 2;
  }
  const folder = statSync(options.path, { throwIfNoEntry: false });
  if (!folder?.isDirectory()) throw new InputError(folder ? `${options.path} is a file. Give the folder of the project.` : `Path not found: ${options.path}`);
  if (options.command === "diff") return runDiff(options);
  if (options.command === "render") return runRender(options) ? 0 : 1;
  runScan(options);
  return options.command === "scan" || runRender(options) ? 0 : 1;
}

/** Problems that come from the disk, such as a full one or a folder that cannot be written to. */
const DISK_PROBLEMS = new Set(["EACCES", "EPERM", "ENOSPC", "EROFS", "ENOTDIR", "ENOENT", "EISDIR", "EEXIST", "EMFILE", "EBUSY"]);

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
  const isDisk = error instanceof Error && DISK_PROBLEMS.has((error as NodeJS.ErrnoException).code ?? "");
  if (!(error instanceof InputError) && !(error instanceof VersionError) && !(error instanceof ProjectTooLarge) && !isDisk) throw error;
  const retried = error instanceof ProjectTooLarge ? retryWithMemory(error.needed) : null;
  if (retried === null) console.error((error as Error).message);
  process.exitCode = retried ?? 1;
}
