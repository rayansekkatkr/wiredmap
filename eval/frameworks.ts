/**
 * Measures the scanner on projects by other authors.
 *
 *   tsx eval/frameworks.ts [folder to keep the clones in]
 *
 * Routes are compared with a list the authors wrote themselves, such as API documentation.
 * Traces are compared with the tables each route uses, checked by hand against the source.
 * Every repository is fetched at a fixed commit, and its code is never run.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanProject } from "../src/scan/index";

interface Project {
  repository: string;
  commit: string;
  path?: string;
  routesFrom?: string;
  routes?: string[];
  /** An OpenAPI file in the repository, for a project that documents only its public routes. */
  openapi?: string;
  /** Routes that exist in the code and that the authors' list leaves out. */
  undocumented?: string[];
  traces?: Record<string, Record<string, string[]>>;
  /** Outside services each route reaches, checked by hand against the source. */
  services?: Record<string, string[]>;
}

const projects = JSON.parse(readFileSync(join(import.meta.dirname, "frameworks.json"), "utf8")) as Project[];
const store = process.argv[2] ?? mkdtempSync(join(tmpdir(), "wiredmap-eval-"));

function fetchProject({ repository, commit }: Project): string {
  const folder = join(store, repository.replace("/", "__"));
  const git = (...args: string[]) => execFileSync("git", ["-C", folder, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (!existsSync(join(folder, ".git"))) {
    mkdirSync(folder, { recursive: true });
    git("init", "-q");
    git("remote", "add", "origin", `https://github.com/${repository}`);
  }
  git("fetch", "-q", "--depth", "1", "origin", commit);
  git("checkout", "-q", commit);
  return folder;
}

/** `/users/:id`, `/users/{user_id}` and `/users/[id]` are the same address. */
const plain = (address: string) => address.replace(/:\w+|\{[^}]+\}|\[[^\]]+\]/g, "{}");

/** The routes an OpenAPI file lists. */
function readOpenApi(file: string): string[] {
  const { paths } = JSON.parse(readFileSync(file, "utf8")) as { paths: Record<string, object> };
  return Object.entries(paths).flatMap(([address, item]) =>
    Object.keys(item)
      .filter((key) => /^(get|post|put|patch|delete)$/.test(key))
      .map((method) => plain(`${method.toUpperCase()} ${address.replace(/(.)\/$/, "$1")}`))
  );
}

let problems = 0;
const total = { routes: 0, found: 0, extra: 0, traces: 0, right: 0 };
for (const project of projects) {
  const folder = join(fetchProject(project), project.path ?? "");
  const { graph } = scanProject(folder);
  const scanned = new Set(graph.routes.flatMap((route) => route.handlers.map((handler) => plain(`${handler.method} ${route.url}`))));
  const expected = project.openapi ? readOpenApi(join(folder, project.openapi)) : (project.routes ?? []);
  const missed = expected.filter((route) => !scanned.has(route));
  const invented = project.routes ? [...scanned].filter((route) => !expected.includes(route) && !project.undocumented?.includes(route)) : [];
  const wrong = Object.entries(project.traces ?? {}).filter(([label, tables]) => {
    const flow = graph.flows.find((item) => item.label === label);
    return JSON.stringify(flow?.touches.models.map(({ name, ops }) => [name, ops]).sort()) !== JSON.stringify(Object.entries(tables).sort());
  });
  for (const [label, services] of Object.entries(project.services ?? {})) {
    const found = graph.flows.find((item) => item.label === label)?.touches.services ?? [];
    if (JSON.stringify(found) !== JSON.stringify(services)) wrong.push([label, { services }]);
  }
  const traces = Object.keys(project.traces ?? {}).length + Object.keys(project.services ?? {}).length;
  console.log(`${project.repository}${project.path ? ` (${project.path})` : ""}: ${graph.project.frameworks.join(", ")}, ${graph.stats.filesAnalysed} files in ${graph.stats.scanMs} ms`);
  if (project.routes) console.log(`  routes: ${expected.length - missed.length} of ${expected.length} found, ${invented.length} invented`);
  if (project.openapi) console.log(`  routes: ${expected.length - missed.length} of ${expected.length} found, plus ${scanned.size - expected.length} the file leaves out`);
  if (traces > 0) console.log(`  traces: ${traces - wrong.length} of ${traces} reach exactly the right tables or services`);
  for (const route of missed) console.log(`  missed: ${route}`);
  for (const route of invented) console.log(`  invented: ${route}`);
  for (const [label, tables] of wrong) console.log(`  wrong trace: ${label}, expected ${JSON.stringify(tables)}`);
  problems += missed.length + invented.length + wrong.length;
  total.routes += expected.length;
  total.found += expected.length - missed.length;
  total.extra += invented.length;
  total.traces += traces;
  total.right += traces - wrong.length;
}
console.log(`\nAll projects: ${total.found} of ${total.routes} routes found, ${total.extra} invented, ${total.right} of ${total.traces} traces right`);
console.log(problems === 0 ? "PASSED" : "FAILED");
process.exitCode = problems === 0 ? 0 : 1;
