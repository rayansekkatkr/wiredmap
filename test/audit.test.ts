import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildTodo, emptyExplanations } from "../src/explain";
import { scanProject } from "../src/scan/index";
import { withoutSecrets } from "../src/scan/shared";
import type { Graph } from "../src/types";

/** Each test here failed on version 0.3.3, unless its name says "still". */

const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
type Files = Record<string, string | string[]>;
function write(files: Files, dir = mkdtempSync(join(tmpdir(), "wiredmap-"))): string {
  dirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), Array.isArray(text) ? text.join("\n") : text);
  }
  return dir;
}
const scan = (files: Files): Graph => scanProject(write(files)).graph;
const ids = (graph: Graph) => graph.flows.map((flow) => flow.id).sort();
const labels = (graph: Graph) => graph.flows.map((flow) => flow.label).sort();
function flowOf(graph: Graph, id: string) {
  const found = graph.flows.find((flow) => flow.id === id);
  if (!found) throw new Error(`no flow ${id}, only ${ids(graph).join(", ")}`);
  return found;
}
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
const commit = (dir: string) => (git(dir, "init", "-q"), git(dir, "add", "-A"), git(dir, "commit", "-qm", "first"));

const PG = "import { Pool } from 'pg'; export const pool = new Pool(); export const rows = () => pool.query('select 1');";
const NEXT = { "package.json": '{"dependencies":{"next":"16","pg":"8"}}' };

describe("the same address in two frameworks", () => {
  const manifest = { "package.json": '{"dependencies":{"next":"16","express":"5","@nestjs/common":"11"}}' };
  const express = ["import express from 'express';", "const app = express();"];
  it("keeps every method when Express and NestJS share an address", () => {
    const graph = scan({
      ...manifest,
      "legacy/app.ts": [...express, "app.get('/users', (req, res) => res.json([]));"],
      "api/app.ts": ["import { Controller, Get, Post } from '@nestjs/common';", "@Controller('users')", "export class Users { @Get() list() { return 1; } @Post() add() { return 2; } }"],
    });
    expect(labels(graph).filter((label) => label.startsWith("GET /users"))).toHaveLength(2);
    expect(labels(graph).filter((label) => label.startsWith("POST /users"))).toHaveLength(1);
  });
  it("keeps the Express route behind a Next.js page or route", () => {
    const graph = scan({
      ...manifest,
      "app/page.tsx": "export default function Page() { return null; }",
      "app/api/health/route.ts": "export function GET() { return Response.json(1); }",
      "server/app.ts": [...express, "app.get('/', (req, res) => res.send('a'));", "app.get('/api/health', (req, res) => res.send('a'));", "app.post('/api/health', (req, res) => res.send('a'));"],
    });
    expect(graph.flows.filter((flow) => flow.entry.startsWith("server/"))).toHaveLength(3);
  });
  it("gives each route and each request its own id, FastAPI included", () => {
    const graph = scan({
      ...manifest,
      "app/api/items/route.ts": "export function GET() { return Response.json(1); }",
      "server/app.ts": [...express, "app.get('/api/items', (req, res) => res.send('a'));"],
      "backend/main.py": ["from fastapi import FastAPI", "app = FastAPI()", "@app.get('/api/items')", "def items():", "    return 1"],
    });
    expect(graph.flows).toHaveLength(3);
    expect(new Set(ids(graph)).size).toBe(3);
    expect(new Set(graph.routes.map((route) => route.id)).size).toBe(3);
  });
  it("keeps the routes of two services of one monorepo", () => {
    const graph = scan({
      ...manifest,
      "services/a/app.ts": [...express, "app.get('/health', (req, res) => res.send('a'));"],
      "services/b/app.ts": [...express, "app.get('/health', (req, res) => res.send('b'));"],
      "services/c/main.py": ["from fastapi import FastAPI", "app = FastAPI()", "@app.get('/ready')", "def ready():", "    return 1"],
      "services/d/main.py": ["from fastapi import FastAPI", "app = FastAPI()", "@app.get('/ready')", "def ready():", "    return 2"],
    });
    expect(new Set(graph.flows.map((flow) => flow.entry)).size).toBe(4);
    expect(new Set(ids(graph)).size).toBe(4);
  });
  it("applies the prefix and guards of a NestJS app to that app only", () => {
    const nest = (name: string, main: string) => ({
      [`apps/${name}/main.ts`]: ["import { NestFactory } from '@nestjs/core';", `import { ${name}Module } from './module';`, `async function start() { const app = await NestFactory.create(${name}Module); ${main} await app.listen(3000); }`, "start();"],
      [`apps/${name}/module.ts`]: ["import { Module } from '@nestjs/common';", `import { ${name}Controller } from './controller';`, `@Module({ controllers: [${name}Controller] })`, `export class ${name}Module {}`],
      [`apps/${name}/controller.ts`]: ["import { Controller, Get } from '@nestjs/common';", `@Controller('${name.toLowerCase()}')`, `export class ${name}Controller { @Get() all() { return 1; } }`],
    });
    const graph = scan({ ...manifest, "guard.ts": "export class Guard { canActivate() { return true; } }", ...nest("Shop", "app.setGlobalPrefix('api'); app.useGlobalGuards(new Guard());"), ...nest("Admin", "") });
    expect(labels(graph)).toEqual(["GET /admin", "GET /api/shop"]);
    expect(flowOf(graph, "GET /admin").around).toHaveLength(0);
    expect(flowOf(graph, "GET /api/shop").around).toHaveLength(1);
  });
});

describe("the middleware or proxy of a Next.js project", () => {
  const app = { ...NEXT, "lib/db.ts": PG, "app/page.tsx": "export default function Page() { return null; }", "app/admin/page.tsx": "export default function Page() { return null; }", "app/api/ping/route.ts": "export function GET() { return Response.json(1); }" };
  const body = "import { rows } from './lib/db'; export async function middleware() { await rows(); }";
  it("runs around every request when it names no address", () => {
    const graph = scan({ ...app, "middleware.ts": body });
    for (const id of ["/", "/admin", "GET /api/ping"]) {
      expect([id, flowOf(graph, id).around.map((item) => item.role)]).toEqual([id, ["middleware"]]);
      expect(flowOf(graph, id).databaseFreeConfirmed).toBe(false);
    }
  });
  it("runs only around the addresses its matcher covers", () => {
    const graph = scan({ ...app, "middleware.ts": `${body} export const config = { matcher: ['/admin/:path*', '/((?!api|_next|admin).+)'] };` });
    expect(flowOf(graph, "/admin").around).toHaveLength(1);
    expect(flowOf(graph, "GET /api/ping").around).toHaveLength(0);
    expect(flowOf(graph, "GET /api/ping").databaseFreeConfirmed).toBe(true);
  });
  it("reads proxy.ts, its default export and matchers written as objects", () => {
    const graph = scan({ ...app, "proxy.ts": "import { rows } from './lib/db'; export default async function proxy() { await rows(); } export const config = { matcher: [{ source: '/api/:path*', missing: [{ type: 'header', key: 'x' }] }] };" });
    expect(flowOf(graph, "GET /api/ping").around.map((item) => item.services)).toEqual([["PostgreSQL (pg)"]]);
    expect(flowOf(graph, "/admin").around).toHaveLength(0);
  });
  it("claims nothing when the matcher is computed", () => {
    const graph = scan({ ...app, "middleware.ts": "export function middleware() {} export const config = { matcher: list() };" });
    expect(flowOf(graph, "/admin").databaseFreeConfirmed).toBe(false);
  });
  it("counts for a page with a parameter that the matcher names", () => {
    const graph = scan({ ...app, "app/blog/[slug]/page.tsx": "export default function Page() { return null; }", "middleware.ts": `${body} export const config = { matcher: '/blog/private' };` });
    expect(flowOf(graph, "/blog/[slug]").around).toHaveLength(1);
    expect(flowOf(graph, "/admin").around).toHaveLength(0);
  });
});

describe("what runs around a request", () => {
  it("tells guards, interceptors, pipes and middleware apart, in the order NestJS runs them", () => {
    const graph = scan({
      "package.json": '{"dependencies":{"@nestjs/common":"11"}}',
      "parts.ts": ["export class Auth { canActivate() { return true; } }", "export class Role { canActivate() { return true; } }", "export class Log { intercept() {} }", "export class Check { transform() {} }", "export class Trace { use() {} }"],
      "app.ts": [
        "import { applyDecorators, Controller, Get, MiddlewareConsumer, Module, UseGuards, UseInterceptors, UsePipes } from '@nestjs/common';",
        "import { APP_GUARD, APP_PIPE, NestFactory } from '@nestjs/core';",
        "import { Auth, Check, Log, Role, Trace } from './parts';",
        "export const Admin = () => applyDecorators(UseGuards(Role));",
        "@Controller('cats')",
        "@UseInterceptors(Log)",
        "export class Cats {",
        "  @Get() @UseGuards(Role) all() { return 1; }",
        "  @Get('admin') @Admin() admin() { return 1; }",
        "  @Get('open') open() { return 1; }",
        "}",
        "@Module({ controllers: [Cats], providers: [{ provide: APP_GUARD, useClass: Auth }, { provide: APP_PIPE, useClass: Check }] })",
        "export class App { configure(consumer: MiddlewareConsumer) { consumer.apply(Trace).forRoutes(Cats); } }",
        "NestFactory.create(App);",
      ],
    });
    const roles = (id: string) => flowOf(graph, id).around.map((item) => item.role);
    expect(roles("GET /cats/open")).toEqual(["middleware", "guard", "interceptor", "pipe"]);
    expect(roles("GET /cats")).toEqual(["middleware", "guard", "guard", "interceptor", "pipe"]);
    expect(roles("GET /cats/admin")).toEqual(["middleware", "guard", "guard", "interceptor", "pipe"]);
  });
});

describe("business code in a folder called test", () => {
  it("shows the routes of a NestJS or Express folder that the app imports", () => {
    const graph = scan({
      "package.json": '{"dependencies":{"@nestjs/common":"11","express":"5"}}',
      "src/test/test.controller.ts": ["import { Controller, Get } from '@nestjs/common';", "@Controller('test')", "export class TestController { @Get() all() { return 1; } }"],
      "src/app.module.ts": ["import { Module } from '@nestjs/common';", "import { TestController } from './test/test.controller';", "@Module({ controllers: [TestController] })", "export class AppModule {}"],
      "old/test/router.ts": ["import { Router } from 'express';", "export const router = Router();", "router.get('/exam', (req, res) => res.send('a'));"],
      "old/app.ts": ["import express from 'express';", "import { router } from './test/router';", "const app = express();", "app.use(router);"],
      "test/helper.ts": ["import { Controller, Get } from '@nestjs/common';", "@Controller('fake')", "export class Fake { @Get() all() { return 1; } }"],
    });
    expect(labels(graph)).toEqual(["GET /exam", "GET /test"]);
  });
  it("keeps what the app imports from it in a project of more than 3000 files", () => {
    const graph = scan({
      ...NEXT,
      "tsconfig.json": '{"compilerOptions":{"paths":{"@/*":["./*"]}}}',
      ...Object.fromEntries(Array.from({ length: 3000 }, (_, index) => [`lib/filler/f${index}.ts`, "export {};"])),
      "app/api/test/route.ts": "import { rows } from './store'; import { more } from '@/lib/test/more'; export async function GET() { await rows(); } export async function POST() { await more(); }",
      "app/api/test/store.ts": PG,
      "lib/test/more.ts": "export { rows as more } from './deep';",
      "lib/test/deep.ts": PG,
      "lib/test/unused.ts": "export const a = 1;",
      "e2e/shop.test.ts": "export {};",
    });
    for (const id of ["GET /api/test", "POST /api/test"]) expect([id, flowOf(graph, id).touches.services]).toEqual([id, ["PostgreSQL (pg)"]]);
    expect(graph.files.map((file) => file.path)).not.toContain("e2e/shop.test.ts");
  }, 60_000);
});

describe("a request and the method its route answers", () => {
  const route = { ...NEXT, "app/api/items/route.ts": "export function GET() { return Response.json(1); }" };
  const page = (call: string) => ({ "app/page.tsx": `'use client'; export default function Page() { return <button onClick={() => ${call}}>a</button>; }` });
  it("does not prove a link to a route that has no such method", () => {
    const graph = scan({ ...route, ...page("fetch('/api/items', { method: 'DELETE' })") });
    expect(graph.edges.filter((edge) => edge.kind === "fetches-route" && edge.state === "proven")).toEqual([]);
    expect(graph.facts.apiRoutesWithoutCaller.map((item) => item.route)).toEqual(["/api/items"]);
    expect(graph.unknowns.some((note) => note.detail?.includes("DELETE"))).toBe(true);
  });
  it("still proves a request whose method is answered, with fetch's own default", () => {
    const graph = scan({ ...route, ...page("fetch('/api/items')") });
    expect(flowOf(graph, "GET /api/items").callers).toHaveLength(1);
    expect(graph.edges.find((edge) => edge.kind === "fetches-route")?.method).toBe("GET");
  });
  it("still proves it in a pages folder, whatever the depth of each file", () => {
    const graph = scan({
      ...NEXT,
      "pages/api/account/index.ts": "export default function handler(req, res) { if (req.method === 'PATCH') return res.json(1); }",
      "pages/settings/profile/name.tsx": "export default function Name() { return <button onClick={() => fetch('/api/account', { method: 'PATCH' })} />; }",
    });
    expect(graph.edges.filter((edge) => edge.kind === "fetches-route").map((edge) => [edge.to, edge.state])).toEqual([["route:/api/account", "proven"]]);
  });
  it("picks, between two matching addresses, the one that answers the method", () => {
    const graph = scan({
      "package.json": '{"dependencies":{"express":"5"}}',
      "app.ts": ["import express from 'express';", "const app = express();", "app.get('/users/me', (req, res) => res.send('a'));", "app.delete('/users/:id', (req, res) => res.send('a'));"],
      "client.ts": "export const drop = () => fetch('/users/me', { method: 'DELETE' });",
    });
    expect(graph.edges.filter((edge) => edge.kind === "fetches-route").map((edge) => [edge.to, edge.state])).toEqual([["route:/users/:id", "proven"]]);
  });
});

describe("a request in a project with several servers", () => {
  const server = (text: string) => ["import express from 'express';", "const app = express();", ...text.split("\n")];
  it("means the server beside it, and proves nothing about another one", () => {
    const graph = scan({
      "package.json": '{"dependencies":{"express":"5"}}',
      "shop/server/app.js": server("app.post('/login', (req, res) => res.send('a'));"),
      "shop/client/a.js": "export const login = () => fetch('/login', { method: 'POST' }); export const leave = () => fetch('/logout', { method: 'DELETE' });",
      "blog/server/app.js": server("app.post('/login', (req, res) => res.send('a'));\napp.delete('/logout', (req, res) => res.send('a'));"),
    });
    const calls = graph.edges.filter((edge) => edge.kind === "fetches-route");
    const target = (edge: (typeof calls)[number]) => graph.routes.find((route) => route.id === edge.to)?.app;
    expect(calls.map((edge) => [edge.method, target(edge), edge.state])).toEqual([["POST", "shop/server", "proven"], ["DELETE", "blog/server", "unknown"]]);
  });
  it("still links a front end to the only back end", () => {
    const graph = scan({ ...NEXT, "app/page.tsx": "export default async function Page() { await fetch('/items'); return null; }", "app/api/x/route.ts": "export function GET() { return 1; }", "backend/main.py": ["from fastapi import FastAPI", "app = FastAPI()", "@app.get('/items')", "def items():", "    return 1"] });
    expect(graph.edges.filter((edge) => edge.kind === "fetches-route").map((edge) => edge.state)).toEqual(["proven"]);
  });
});

describe("explanations that no longer match the code", () => {
  const base: Files = { ...NEXT, "lib/a.ts": "import { b } from './b'; export const a = () => b() + 1;", "lib/b.ts": "import { c } from './c'; export const b = () => c();", "lib/c.ts": "export const c = () => 1;", "lib/db.ts": PG, "app/api/sum/route.ts": "import { a } from '../../../lib/a'; import { rows } from '../../../lib/db'; export async function GET() { await rows(); return Response.json(a()); }" };
  const hashOf = (files: Files) => {
    const todo = buildTodo(scan(files), emptyExplanations("en"));
    return { flow: todo.flows[0]?.hash, overview: todo.overviewHash };
  };
  it("asks again after a change deep in the code a request goes through", () => {
    expect(hashOf({ ...base, "lib/c.ts": "export const c = () => 2;" }).flow).not.toBe(hashOf(base).flow);
  });
  it("still leaves a request alone when unrelated code changes", () => {
    expect(hashOf({ ...base, "lib/other.ts": "export const z = 1;" }).flow).toBe(hashOf(base).flow);
  });
  it("asks for a new overview when a route answers another method", () => {
    expect(hashOf({ ...base, "app/api/sum/route.ts": "export async function POST() { return Response.json(1); }" }).overview).not.toBe(hashOf(base).overview);
  });
});

describe("what a scan reads and writes", () => {
  // The program as it is published, built from the current sources.
  const root = join(import.meta.dirname, "..");
  beforeAll(() => void execFileSync(process.execPath, ["build.mjs"], { cwd: root, stdio: "pipe" }), 60_000);
  const run = (args: string[]) => {
    try {
      return { code: 0, text: execFileSync(process.execPath, [join(root, "dist/cli.js"), ...args], { encoding: "utf8", stdio: "pipe", cwd: root }) };
    } catch (error) {
      const failed = error as { status: number; stdout: string; stderr: string };
      return { code: failed.status, text: failed.stdout + failed.stderr };
    }
  };
  const project = { "package.json": "{}", "a.ts": "export const a = 1;" };
  const fingerprint = (dir: string): Record<string, string> =>
    Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => [join(entry.parentPath, entry.name), createHash("sha256").update(readFileSync(join(entry.parentPath, entry.name))).digest("hex")]));

  it("leaves every file as it was, the index of Git included", () => {
    const dir = write(project);
    commit(dir);
    // Same content with a new date: Git likes to write that down in its index.
    utimesSync(join(dir, "a.ts"), new Date(0), new Date(0));
    const before = fingerprint(dir);
    scanProject(dir);
    expect(fingerprint(dir)).toEqual(before);
  });
  it("never runs a program named in the repository's own Git settings", () => {
    const dir = write({ ...project, ".gitattributes": "*.ts filter=evil diff=evil" });
    commit(dir);
    const proof = join(dir, "..", `proof-${Date.now()}`);
    for (const key of ["filter.evil.clean", "filter.evil.smudge", "diff.evil.textconv", "diff.external", "core.fsmonitor"]) git(dir, "config", key, `touch ${proof}; cat`);
    // Same size and a new date: Git has to read the file again to compare it.
    utimesSync(join(dir, "a.ts"), new Date(0), new Date(0));
    scanProject(dir);
    expect(existsSync(proof)).toBe(false);
  });
  it.skipIf(process.platform === "win32")("does not follow a folder replaced by a link", () => {
    const outside = write({ "secret.ts": "export const outsideOnly = 1;" });
    const dir = write({ ...project, "src/secret.ts": "export const inside = 1;" });
    commit(dir);
    rmSync(join(dir, "src"), { recursive: true });
    symlinkSync(outside, join(dir, "src"));
    expect(JSON.stringify(scanProject(dir).graph)).not.toContain("outsideOnly");
  });
  it.skipIf(process.platform === "win32")("does not write through a link that the repository contains", () => {
    const precious = join(write({ "precious.txt": "keep me" }), "precious.txt");
    const dir = write(project);
    mkdirSync(join(dir, ".wiredmap"));
    symlinkSync(precious, join(dir, ".wiredmap/graph.json"));
    run(["map", dir]);
    expect(readFileSync(precious, "utf8")).toBe("keep me");
    const other = write(project);
    const elsewhere = write({ "x.txt": "x" });
    symlinkSync(elsewhere, join(other, ".wiredmap"));
    expect(run(["map", other]).code).toBe(1);
    expect(readdirSync(elsewhere)).toEqual(["x.txt"]);
  }, 60_000);
  it("honours the .gitignore of a folder outside Git", () => {
    const graph = scan({ ...project, "web/.gitignore": "private/\n/local.ts", "web/private/a.ts": "export const hidden = 1;", "web/local.ts": "export const hidden = 1;", "web/b.ts": "export const b = 1;" });
    expect(graph.files.map((file) => file.path)).toEqual(["a.ts", "web/b.ts"]);
  });
  it("keeps every kind of secret out of the files it writes", () => {
    const secret = "sk_live_51HxQ2eZvKYlo2CabcdEFGH";
    const dir = write({
      ...NEXT,
      ".env": `KEY=${secret}`,
      ".env.ts": `export const key = "${secret}";`,
      "keys/server.pem": secret,
      "lib/a.ts": [`export const key = "${secret}";`, `export const call = () => fetch("https://user:${secret}@api.example.com/v1?key=${secret}");`, `export const own = () => fetch("/api/hook/${secret}?token=${secret}");`, `export const env = process.env.KEY ?? "${secret}";`, `/** ${secret} */ export const sql = () => run("select '${secret}'");`],
      "app/api/hook/[id]/route.ts": "export function GET() { return Response.json(1); }",
      "main.py": ["from fastapi import FastAPI", "app = FastAPI()", `KEY = "${secret}"`, "@app.get('/a')", `def a(key: str = "${secret}"):`, "    return 1"],
    });
    run(["map", dir]);
    for (const name of ["graph.json", "map.html", "explain-todo.json"]) expect([name, readFileSync(join(dir, ".wiredmap", name), "utf8").includes(secret)]).toEqual([name, false]);
  }, 60_000);

  describe("the command line", () => {
    const dir = write(project);
    const clean = (result: { text: string }) => expect(result.text).not.toMatch(/\n\s+at |TypeError|node:internal/);
    it("explains a wrong argument in one line", () => {
      for (const [args, code] of [[["map", dir, dir], 2], [["map", join(dir, "a.ts")], 1], [["map", dir, "--out", join(dir, "a.ts")], 1], [["map", dir, "--language", "not a language!"], 2], [["map", dir, "--unknown"], 2], [["nothing", dir], 2]] as const) {
        const result = run([...args]);
        clean(result);
        expect([args.join(" "), result.code]).toEqual([args.join(" "), code]);
      }
    }, 60_000);
    it("prints its version", () => {
      expect(run(["--version"])).toEqual({ code: 0, text: `${(JSON.parse(readFileSync(join(import.meta.dirname, "../package.json"), "utf8")) as { version: string }).version}\n` });
    }, 60_000);
    it("accepts --out=folder", () => {
      const out = join(dir, "given");
      expect(run(["map", dir, `--out=${out}`]).code).toBe(0);
      expect(lstatSync(join(out, "map.html")).isFile()).toBe(true);
    }, 60_000);
    it("refuses a damaged graph.json without a stack trace", () => {
      const out = mkdtempSync(join(tmpdir(), "wiredmap-out-"));
      dirs.push(out);
      expect(run(["scan", dir, "--out", out]).code).toBe(0);
      const good = JSON.parse(readFileSync(join(out, "graph.json"), "utf8"));
      for (const bad of ["", "{", "null", "[]", "3", JSON.stringify({ tool: good.tool }), JSON.stringify({ ...good, flows: null }), JSON.stringify({ ...good, flowItems: {} }), JSON.stringify({ ...good, files: [1] })]) {
        writeFileSync(join(out, "graph.json"), bad);
        const result = run(["render", dir, "--out", out]);
        clean(result);
        expect([bad.slice(0, 40), result.code]).toEqual([bad.slice(0, 40), 1]);
      }
    }, 120_000);
    it("refuses a damaged explanations.json without a stack trace", () => {
      const out = mkdtempSync(join(tmpdir(), "wiredmap-out-"));
      dirs.push(out);
      for (const bad of ["{", "null", "[]", '"a"', '{"schemaVersion":1,"files":[]}', '{"schemaVersion":1,"files":{"a.ts":null}}', '{"schemaVersion":1,"files":{"a.ts":"text"}}', '{"schemaVersion":1,"language":4}', '{"schemaVersion":1,"overview":4}', '{"schemaVersion":1,"overview":"a","overviewHash":4}']) {
        writeFileSync(join(out, "explanations.json"), bad);
        const result = run(["map", dir, "--out", out]);
        clean(result);
        expect([bad, result.code]).toEqual([bad, 1]);
      }
    }, 120_000);
    it("reads JSON files that start with a byte order mark", () => {
      const marked = write({ "package.json": '﻿{"dependencies":{"next":"16"}}', "pages/index.tsx": "export default function Page() { return null; }", "tsconfig.json": '﻿{"compilerOptions":{"paths":{"@/*":["./*"]}}}' });
      mkdirSync(join(marked, ".wiredmap"));
      writeFileSync(join(marked, ".wiredmap/explanations.json"), '﻿{"schemaVersion":1,"language":"en","files":{},"modules":{},"flows":{}}');
      const result = run(["map", marked]);
      expect(result.code).toBe(0);
      expect(result.text).toContain("1 routes");
    }, 60_000);
  });
});

describe("protections set in less common places", () => {
  const nest = { "package.json": '{"dependencies":{"@nestjs/common":"11"}}' };
  const controller = ["@Controller('cats')", "export class Cats { @Get() all() { return 1; } @Get('open') open() { return 1; } }", "@Module({ controllers: [Cats] })"];
  it("counts app.use() and a helper that sets up the app", () => {
    const graph = scan({
      ...nest,
      "setup.ts": ["import { INestApplication } from '@nestjs/common';", "class Guard { canActivate() { return true; } }", "export function setup(app: INestApplication) { app.setGlobalPrefix('v1'); app.useGlobalGuards(new Guard()); }"],
      "main.ts": ["import { Controller, Get, Module } from '@nestjs/common';", "import { NestFactory } from '@nestjs/core';", "import { setup } from './setup';", "import { pool } from './db';", ...controller, "export class App {}", "async function start() { const app = await NestFactory.create(App); setup(app); app.use(async (req, res, next) => { await pool.query('select 1'); next(); }); await app.listen(1); }", "start();"],
      "db.ts": PG,
    });
    const flow = flowOf(graph, "GET /v1/cats");
    expect(flow.around.map((item) => item.role)).toEqual(["middleware", "guard"]);
    expect(flow.databaseFreeConfirmed).toBe(false);
  });
  it("leaves out the addresses that a module excludes from its middleware", () => {
    const graph = scan({ ...nest, "app.ts": ["import { Controller, Get, Module } from '@nestjs/common';", "class Trace { use() {} }", ...controller, "export class App { configure(consumer) { consumer.apply(Trace).exclude('cats/open').forRoutes(Cats); } }"] });
    expect(flowOf(graph, "GET /cats").around).toHaveLength(1);
    expect(flowOf(graph, "GET /cats/open").around).toHaveLength(0);
  });
  it("tells a FastAPI dependency from a middleware, and runs the middleware first", () => {
    const graph = scan({ "main.py": ["from fastapi import Depends, FastAPI", "def user():", "    return 1", "app = FastAPI(dependencies=[Depends(user)])", "@app.middleware('http')", "async def log(request, call_next):", "    return await call_next(request)", "@app.get('/a')", "def a():", "    return 1"] });
    expect(flowOf(graph, "GET /a").around.map((item) => item.role)).toEqual(["middleware", "dependency"]);
  });
});

describe("a feature called test, in Python", () => {
  it("keeps its routes when the app includes them", () => {
    const graph = scan({
      "app/main.py": ["from fastapi import FastAPI", "from app.test.router import router", "app = FastAPI()", "app.include_router(router, prefix='/exams')"],
      "app/test/__init__.py": "",
      "app/test/router.py": ["from fastapi import APIRouter", "router = APIRouter()", "@router.get('/all')", "def all_exams():", "    return 1"],
      "tests/fake.py": ["from fastapi import FastAPI", "app = FastAPI()", "@app.get('/fake')", "def fake():", "    return 1"],
    });
    expect(ids(graph)).toEqual(["GET /exams/all"]);
  });
});

describe("text that only looks like a credential", () => {
  it("shows names that contain part of one", () => {
    const graph = scan({ ...NEXT, "app/task-management-dashboard-overview/page.tsx": "export default function Page() { return null; }", "lib/more_authenticationTokens.ts": "export const a = 1;" });
    const text = withoutSecrets(JSON.stringify(graph));
    expect(text).toContain("/task-management-dashboard-overview");
    expect(text).toContain("more_authenticationTokens");
  });
});

/** The flows that say "no database", which must be right every time. */
const withoutDatabase = (graph: Graph) => graph.flows.filter((flow) => flow.databaseFreeConfirmed).map((flow) => flow.label);
const databases = (graph: Graph, id: string) => flowOf(graph, id).touches.services.filter((service) => /pg|postgres/i.test(service));

describe("what a route takes from the function around it", () => {
  it("counts for the route, in TypeScript", () => {
    const graph = scan({
      "package.json": '{"dependencies":{"express":"5","pg":"8"}}',
      "db.ts": [PG, "export const makeStore = () => ({ list: () => rows() });", "export const pages = () => ({ view: (req, res) => rows().then((all) => res.json(all)) });"],
      "app.ts": [
        "import express, { Router } from 'express';",
        "import { makeStore, pages } from './db';",
        "const app = express();",
        "function build(config) {",
        "  const r = Router(); const store = makeStore(); const held = pages(); const { list } = makeStore(); const label = 'x';",
        "  let later; later = makeStore();",
        "  const direct = async (req, res) => res.json(await store.list());",
        "  function declared(req, res) { return store.list(); }",
        "  r.get('/closure', async (req, res) => res.json(await store.list()));",
        "  r.get('/member', held.view);",
        "  r.get('/taken', async (req, res) => res.json(await list()));",
        "  r.get('/direct', direct);",
        "  r.get('/declared', declared);",
        "  r.get('/later', async (req, res) => res.json(await later.list()));",
        "  r.get('/given', config.handler);",
        "  r.get('/plain', (req, res) => res.send(label));",
        "  return r;",
        "}",
        "app.use('/a', build({}));",
      ],
    });
    expect(withoutDatabase(graph)).toEqual(["GET /a/plain"]);
    for (const name of ["closure", "member", "taken", "direct", "declared", "later"]) expect(databases(graph, `GET /a/${name}`), name).toHaveLength(1);
    expect(flowOf(graph, "GET /a/given").unknowns.length).toBeGreaterThan(0);
  });
  it("counts for the route, in Python", () => {
    const graph = scan({
      "main.py": [
        "from fastapi import APIRouter, FastAPI",
        "import asyncpg",
        "class Store:",
        "    async def all(self):",
        "        conn = await asyncpg.connect('x')",
        "        return await conn.fetch('q')",
        "def build(config):",
        "    router = APIRouter()",
        "    store = Store()",
        "    load = store.all",
        "    label = 'x'",
        "    async def inner():",
        "        return await store.all()",
        "    @router.get('/py/load')",
        "    async def a():",
        "        return await load()",
        "    @router.get('/py/inner')",
        "    async def b():",
        "        return await inner()",
        "    @router.get('/py/param')",
        "    async def c():",
        "        return await config.run()",
        "    @router.get('/py/plain')",
        "    async def d():",
        "        return label",
        "    router.add_api_route('/py/member', store.all)",
        "    router.add_api_route('/py/given', config.handler)",
        "    return router",
        "app = FastAPI()",
        "app.include_router(build({}))",
      ],
    });
    expect(labels(graph)).toHaveLength(6);
    expect(withoutDatabase(graph)).toEqual(["GET /py/plain"]);
    for (const name of ["load", "inner", "member"]) expect(databases(graph, `GET /py/${name}`), name).toHaveLength(1);
  });
});

describe("the object a server is started with", () => {
  it("still does not tie every module to each request", () => {
    const graph = scan({
      "package.json": '{"dependencies":{"@nestjs/common":"11","@nestjs/core":"11","pg":"8"}}',
      "db.ts": PG,
      "app.ts": [
        "import { Controller, Get, Injectable, Module } from '@nestjs/common';",
        "import { rows } from './db';",
        "@Injectable() export class Store { list() { return rows(); } }",
        "@Controller('hello') export class Hello { @Get() hi() { return 'hi'; } }",
        "@Module({ controllers: [Hello], providers: [Store] }) export class AppModule {}",
      ],
      "main.ts": [
        "import { NestFactory, Reflector } from '@nestjs/core';",
        "import { AppModule } from './app';",
        "class Plain { constructor(private given) {} }",
        "async function start() { const app = await NestFactory.create(AppModule); app.useGlobalInterceptors(new Plain(app.get(Reflector))); await app.listen(3000); }",
        "start();",
      ],
    });
    expect(withoutDatabase(graph)).toEqual(["GET /hello"]);
  });
});

describe("an alias the scan cannot follow", () => {
  const app = (specifier: string) => ["import express from 'express';", `import { read } from '${specifier}';`, "const app = express();", "app.get('/a', async (req, res) => res.json(await read()));"];
  const manifest = { "package.json": '{"dependencies":{"express":"5"}}' };
  const db = "import { Pool } from 'pg'; export const read = () => new Pool().query('select 1');";
  it("is never taken for a package, which would hide what it reaches", () => {
    for (const specifier of ["@/lib/read", "~/lib/read", "#read", "$lib/read"]) expect(withoutDatabase(scan({ ...manifest, "app.ts": app(specifier), "lib/read.ts": db })), specifier).toEqual([]);
  });
  it("is followed when deno.json declares it", () => {
    const graph = scan({ "deno.json": '{\n// aliases\n"imports":{"@/":"./","express":"npm:express@^4"}}', "app.ts": app("@/lib/read.ts"), "lib/read.ts": db.replace("'pg'", "'npm:pg@8.11'") });
    expect(databases(graph, "GET /a")).toHaveLength(1);
  });
});

describe("a document that is loaded, then saved or removed", () => {
  it("counts as a write to its table", () => {
    const graph = scan({
      "package.json": '{"dependencies":{"express":"5","mongoose":"8"}}',
      "course.js": ["import mongoose from 'mongoose';", "export const Course = mongoose.model('Course', new mongoose.Schema({ name: String }));"],
      "service.js": ["import { Course } from './course.js';", "export const byId = async (id) => Course.findById(id);"],
      "app.js": [
        "import express from 'express';",
        "import { Course } from './course.js';",
        "import { byId } from './service.js';",
        "const app = express();",
        "app.delete('/a/:id', async (req, res) => { const course = await Course.findById(req.params.id).populate('x'); await course.remove(); res.json({}); });",
        "app.put('/b/:id', async (req, res) => { let course; course = await byId(req.params.id); course.name = 'x'; await course.save(); res.json({}); });",
        "app.post('/c', async (req, res) => { const course = new Course(req.body); await course.save(); res.json({}); });",
        "app.get('/d/:id', async (req, res) => { const course = await Course.findById(req.params.id).lean(); course.save(); res.json(course); });",
      ],
    });
    const operations = (id: string) => flowOf(graph, id).touches.models.flatMap((model) => model.ops).sort();
    expect(operations("DELETE /a/:id")).toEqual(["findById", "remove"]);
    expect(operations("PUT /b/:id")).toEqual(["findById", "save"]);
    expect(operations("POST /c")).toEqual(["save"]);
    expect(operations("GET /d/:id")).toEqual(["findById"]);
  });
});

describe("a database library imported through one of its own files", () => {
  it("is that library", () => {
    const graph = scan({
      "package.json": '{"dependencies":{"@nestjs/common":"11","@nestjs/typeorm":"11","typeorm":"0.3"}}',
      "user.ts": ["import { Entity } from 'typeorm/decorator/entity/Entity';", "@Entity('users') export class User { id: string; }"],
      "users.ts": [
        "import { Controller, Injectable, Post } from '@nestjs/common';",
        "import { InjectRepository } from '@nestjs/typeorm';",
        "import { Repository } from 'typeorm/repository/Repository';",
        "import { User } from './user';",
        "@Injectable() export class Users { constructor(@InjectRepository(User) private repo: Repository<User>) {} add(dto) { return this.repo.save(dto); } }",
        "@Controller('users') export class UsersController { constructor(private users: Users) {} @Post() add() { return this.users.add({}); } }",
      ],
    });
    expect(flowOf(graph, "POST /users").touches.models).toEqual([{ name: "User", ops: ["save"] }]);
  });
});

describe("a metrics page", () => {
  it("is never said to use no database, because it runs the collectors registered elsewhere", () => {
    const python = scan({ "main.py": ["from fastapi import FastAPI", "from prometheus_client import Counter, REGISTRY, generate_latest", "app = FastAPI()", "hits = Counter('a', 'b')", "@app.get('/metrics')", "def metrics():", "    return generate_latest(REGISTRY)", "@app.get('/plain')", "def plain():", "    hits.inc()", "    return 1"] });
    expect(withoutDatabase(python)).toEqual(["GET /plain"]);
    const node = scan({
      "package.json": '{"dependencies":{"express":"5","prom-client":"15"}}',
      "app.ts": ["import express from 'express';", "import { Counter, register } from 'prom-client';", "const app = express();", "const hits = new Counter({ name: 'a', help: 'b', registers: [register] });", "app.get('/metrics', async (req, res) => res.send(await register.metrics()));", "app.get('/plain', (req, res) => { hits.inc(); res.send('x'); });"],
    });
    expect(withoutDatabase(node)).toEqual(["GET /plain"]);
  });
});

describe("a model that NestJS injects, used with new", () => {
  const files = (token: string, type: string) => ({
    "package.json": '{"dependencies":{"@nestjs/common":"11","@nestjs/mongoose":"11","mongoose":"8"}}',
    "cat.ts": ["import { Prop, Schema } from '@nestjs/mongoose';", "@Schema() export class Cat { @Prop() name: string; }", "export interface Shape { name: string }"],
    "cats.ts": [
      "import { Controller, Injectable, Post } from '@nestjs/common';",
      "import { InjectModel } from '@nestjs/mongoose';",
      "import { Model } from 'mongoose';",
      "import { Cat, Shape } from './cat';",
      `@Injectable() export class Cats { constructor(@InjectModel(${token}) private model: Model<${type}>) {} add(dto) { const cat = new this.model(dto); return cat.save(); } }`,
      "@Controller('cats') export class CatsController { constructor(private cats: Cats) {} @Post() add() { return this.cats.add({}); } }",
    ],
  });
  it("reaches the database, and the table when the code names it", () => {
    const named = scan(files("Cat.name", "Cat"));
    expect(flowOf(named, "POST /cats").touches.models).toEqual([{ name: "Cat", ops: ["save"] }]);
    const unnamed = scan(files("'Cat'", "Shape"));
    expect(withoutDatabase(unnamed)).toEqual([]);
    expect(flowOf(unnamed, "POST /cats").touches.services.join()).toContain("MongoDB");
  });
});

describe("routes written in a less common way", () => {
  const nest = { "package.json": '{"dependencies":{"@nestjs/common":"11","@nestjs/terminus":"11"}}' };
  it("reads a NestJS controller behind a decorator of the project", () => {
    const graph = scan({
      ...nest,
      "api.ts": [
        "import { applyDecorators, Controller, Get, UseGuards } from '@nestjs/common';",
        "class AuthGuard { canActivate() { return true; } }",
        "export function Api(name: string, secured = true) {",
        "  const all = [Controller(name)];",
        "  if (secured) all.push(UseGuards(AuthGuard));",
        "  return applyDecorators(...all);",
        "}",
        "export const Read = (path?: string) => applyDecorators(Get(path));",
      ],
      "users.ts": ["import { Api, Read } from './api';", "@Api('users')", "export class Users { @Read() list() { return 1; } @Read(':id') one() { return 1; } }"],
    });
    expect(labels(graph)).toEqual(["GET /users", "GET /users/:id"]);
    expect(graph.routes[0]?.handlers[0]?.around).toMatchObject([{ role: "guard", sometimes: true }]);
  });
  it("shows the routes a NestJS controller inherits, with the guards of its parent", () => {
    const graph = scan({
      ...nest,
      "base.ts": ["import { Get, Post, UseGuards } from '@nestjs/common';", "class AuthGuard {}", "@UseGuards(AuthGuard)", "export abstract class Base { @Get() list() { return 1; } @Post() add() { return 1; } }"],
      "users.ts": ["import { Controller } from '@nestjs/common';", "import { Base } from './base';", "@Controller('users')", "export class Users extends Base { add() { return 2; } }"],
    });
    expect(labels(graph)).toEqual(["GET /users"]);
    expect(graph.routes[0]?.handlers[0]?.around).toMatchObject([{ role: "guard" }]);
  });
  it("says so when a NestJS class has routes and no address it can read", () => {
    const graph = scan({ ...nest, "users.ts": ["import { Get } from '@nestjs/common';", "import { Made } from 'some-library';", "@Made('users')", "export class Users { @Get() list() { return 1; } }"] });
    expect(graph.project.limits.join()).toContain("no controller address");
  });
  it("says so when a library adds the routes of a NestJS controller", () => {
    const graph = scan({ ...nest, "users.ts": ["import { Controller } from '@nestjs/common';", "import { Crud } from '@nestjsx/crud';", "@Crud({ model: {} })", "@Controller('users')", "export class Users {}"] });
    expect(graph.project.limits.join()).toContain("1 NestJS controller(s) get routes from a library");
  });
  it("never says that a health check of the database uses none", () => {
    const graph = scan({
      ...nest,
      "health.ts": [
        "import { Controller, Get } from '@nestjs/common';",
        "import { HealthCheckService, TypeOrmHealthIndicator } from '@nestjs/terminus';",
        "@Controller('health')",
        "export class Health { constructor(private health: HealthCheckService, private db: TypeOrmHealthIndicator) {} @Get() check() { return this.health.check([() => this.db.pingCheck('database')]); } }",
      ],
    });
    expect(withoutDatabase(graph)).toEqual([]);
  });
  it("reads an Express app set up in one chain", () => {
    const graph = scan({ "package.json": '{"dependencies":{"express":"5"}}', "app.ts": ["import express from 'express';", "export const make = () => {", "  const app = express();", "  app.disable('x-powered-by').use(express.json()).set('a', 1).get('/status', (req, res) => res.json(1));", "  return app;", "};", "make().listen(3000);"] });
    expect(labels(graph)).toEqual(["GET /status"]);
  });
  it("mentions calls that look like routes on something it cannot read", () => {
    const graph = scan({
      "package.json": '{"dependencies":{"express":"5","axios":"1"}}',
      "app.ts": ["import axios from 'axios';", "export const hook = (name, args) => { args.app.get('/health', (req, res) => res.json(1)); };", "export const read = () => axios.get('/other', {});"],
    });
    expect(graph.project.limits.join()).toContain("1 call(s) look like routes");
  });
  it("mentions routers that a library builds for FastAPI", () => {
    const graph = scan({ "main.py": ["from fastapi import FastAPI", "from lib import users", "app = FastAPI()", "app.include_router(users.get_auth_router('x'))"] });
    expect(graph.project.limits.join()).toContain("1 router(s)");
  });
});
