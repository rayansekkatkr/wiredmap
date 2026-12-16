import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildTodo, emptyExplanations, validateExplanations } from "../src/explain";
import { compareSpecificity, findNestedApps } from "../src/scan/next";
import { generatedClientDirs } from "../src/scan/prismaSchema";
import { scanProject } from "../src/scan/index";
import type { Graph } from "../src/types";
import { version } from "../package.json";

const { graph } = scanProject(join(import.meta.dirname, "fixtures/claims-app"));
const flowIn = (from: Graph, id: string) => {
  const found = from.flows.find((flow) => flow.id === id);
  if (!found) throw new Error(`no flow ${id}`);
  return found;
};
const flow = (id: string) => flowIn(graph, id);

const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "wiredmap-"));
  dirs.push(dir);
  write(dir, files);
  return dir;
}
function write(dir: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { stdio: "ignore" });

describe("a path is never called database-free when it is not", () => {
  it("recognises a database reached without Prisma", () => {
    expect(flow("GET /api/drizzle").touches.services).toEqual(["Drizzle"]);
    expect(flow("GET /api/drizzle").databaseFreeConfirmed).toBe(false);
  });
  it("does not take a table definition or a query helper for a connection", () => {
    expect(graph.edges.some((edge) => edge.from.startsWith("lib/table.ts") && edge.kind === "uses-service")).toBe(false);
  });
  it("follows a client generated into the project, even when that folder is absent", () => {
    expect(flow("GET /api/generated").touches.models).toEqual([{ name: "User", ops: ["findMany"] }]);
  });
  it("follows a client into a parameter typed as one", () => {
    expect(flow("GET /api/typed").touches.models).toEqual([{ name: "User", ops: ["findMany"] }]);
    expect(flow("GET /api/typed").unknowns).toEqual([]);
  });
  it("notes a client passed to a parameter it cannot follow", () => {
    expect(flow("GET /api/untyped").unknowns.map((note) => note.reason)).toEqual(["client-passed"]);
    expect(flow("GET /api/untyped").databaseFreeConfirmed).toBe(false);
  });
  it("notes a package from the same monorepo, whose code it cannot see", () => {
    expect(flow("GET /api/workspace").databaseFreeConfirmed).toBe(false);
  });
  it("reports what a layout reaches, apart from the page's own path", () => {
    const plain = flow("/plain");
    expect(plain.touches.models).toEqual([]);
    expect(plain.layouts.find((layout) => layout.file === "app/(shell)/layout.tsx")?.models).toEqual(["User"]);
    expect(plain.databaseFreeConfirmed).toBe(false);
  });
  it("still confirms a path that reaches no database", () => {
    expect(flow("GET /api/items").databaseFreeConfirmed).toBe(true);
    expect(flow("/").databaseFreeConfirmed).toBe(true);
  });
});

describe("requests reach the right code", () => {
  it("links to the route Next.js serves, not to a catch-all that also matches", () => {
    expect(graph.edges.filter((edge) => edge.detail === "/blog/hello").map((edge) => edge.to)).toEqual(["route:/blog/[slug]"]);
    expect(["/[[...a]]", "/[...a]", "/[a]/b", "/x/[a]", "/x/y"].sort(compareSpecificity)).toEqual(["/x/y", "/x/[a]", "/[a]/b", "/[...a]", "/[[...a]]"]);
  });
  it("only counts a caller for the method it requests", () => {
    expect(flow("GET /api/items").callers.map((caller) => caller.line)).toEqual([10]);
    expect(flow("POST /api/items").callers.map((caller) => caller.line)).toEqual([11]);
    expect(flow("DELETE /api/items").callers).toEqual([]);
  });
  it("keeps a request with a computed method as possible", () => {
    expect(flow("DELETE /api/items").possibleCallers.map((caller) => caller.line)).toEqual([12]);
  });
  it("reads an API route written as route.tsx", () => {
    expect(graph.routes.find((route) => route.url === "/api/image")?.methods).toEqual(["GET"]);
  });
});

describe("finding files", () => {
  const schema = 'generator client {\n  provider = "prisma-client"\n  output = "../generated"\n}\nmodel User {\n  id Int @id\n}\n';

  it("includes new files that are not committed, skips ignored ones, and says which lines may differ", () => {
    const dir = project({ "app/page.tsx": "export default () => null;\n", "lib/same.ts": "export const s = 1;\n", ".gitignore": "ignored\n" });
    git(dir, "init", "-q");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "first");
    write(dir, { "app/page.tsx": "\nexport default () => null;\n", "lib/new.ts": "export const n = 1;\n", "ignored/x.ts": "export const x = 1;\n" });
    const { graph: found } = scanProject(dir);
    expect(found.files.map((file) => file.path)).toEqual(["app/page.tsx", "lib/new.ts", "lib/same.ts"]);
    expect(found.project.changedFiles).toEqual(["app/page.tsx", "lib/new.ts"]);
  });
  it("survives a tracked schema that was deleted", () => {
    const dir = project({ "app/page.tsx": "export default () => null;\n", "prisma/schema.prisma": schema });
    git(dir, "init", "-q");
    git(dir, "add", "-A");
    rmSync(join(dir, "prisma/schema.prisma"));
    expect(scanProject(dir).graph.models).toEqual([]);
  });
  it("leaves a committed generated client out of the map", () => {
    const dir = project({ "app/page.tsx": "export default () => null;\n", "prisma/schema.prisma": schema, "generated/client.ts": "export class PrismaClient {}\n" });
    expect(scanProject(dir).graph.files.some((file) => file.path.startsWith("generated/"))).toBe(false);
  });
  it("never treats a folder outside the project, or the project itself, as generated", () => {
    expect(generatedClientDirs("schema.prisma", schema)).toEqual([]);
    expect(generatedClientDirs("prisma/schema.prisma", schema.replace("../generated", ".."))).toEqual([]);
  });
  it("points to the app when someone scans the root of a monorepo", () => {
    expect(findNestedApps(["apps/web/src/app/page.tsx", "apps/docs/app/a/page.tsx", "src/app/page.tsx", "app/page.tsx"])).toEqual(["apps/docs", "apps/web"]);
  });
});

describe("explanations go stale with the code", () => {
  const files = { "app/api/a/route.ts": 'import { send } from "../../../lib/send";\nexport const GET = () => send();\n', "lib/send.ts": 'export const send = () => fetch("https://api.example.com");\n' };

  it("drops the text of a request and a group when a file behind them changes", () => {
    const dir = project(files);
    const before = scanProject(dir).graph;
    const todo = buildTodo(before, emptyExplanations("en"));
    const written = {
      ...emptyExplanations("en"),
      modules: Object.fromEntries(todo.modules.map(({ id, hash }) => [id, { hash, summary: "Text." }])),
      flows: Object.fromEntries(todo.flows.map(({ id, hash }) => [id, { hash, summary: "Text." }])),
    };
    expect(validateExplanations(before, written).stale).toEqual([]);
    write(dir, { "lib/send.ts": `${files["lib/send.ts"]}// changed\n` });
    const report = validateExplanations(scanProject(dir).graph, written);
    expect(report.stale).toContain("GET /api/a");
    expect(report.clean.flows).toEqual({});
    expect(report.stale.some((id) => id.startsWith("module:"))).toBe(true);
  });
});

it("records the version that was published", () => {
  expect(graph.tool.version).toBe(version);
});
