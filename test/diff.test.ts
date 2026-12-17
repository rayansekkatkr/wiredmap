import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { ArchitectureDiff } from "../src/diff";
import { emptyFolder, type Files, write } from "./files";

const IDENTITY = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...IDENTITY } }).trim();
function commit(dir: string, message = "x"): string {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}
function repository(files: Files): string {
  const dir = write(files);
  git(dir, "init", "-q", "-b", "main");
  commit(dir);
  return dir;
}
/** Of its own, so that another run on the same machine does not count as a copy left behind. */
const TEMP = emptyFolder();
/** Runs the command that people install, on real commits. */
function wiredmap(dir: string, args: string[], cwd = dir) {
  const out = emptyFolder();
  const { status, stdout, stderr } = spawnSync(process.execPath, [resolve("dist/cli.js"), "diff", ...args, "--out", out], { cwd, encoding: "utf8", env: { ...process.env, TMPDIR: TEMP, TEMP, TMP: TEMP } });
  const file = join(out, "diff.json");
  return { status, text: stdout, error: stderr, diff: (status === 0 ? JSON.parse(readFileSync(file, "utf8")) : null) as ArchitectureDiff & { split?: object; from: { commit: string }; filesChanged: number; limits: string[] } };
}
const all = (diff: ArchitectureDiff) => diff.requests.changed.flatMap((request) => request.changes.map((change) => `${request.label}: ${change.how} ${change.access ?? ""}${change.access ? " " : ""}${change.name}${change.isCertain ? "" : " (unsure)"}`));

const SHOP: Files = {
  "package.json": '{"name":"shop","dependencies":{"express":"5","mongoose":"8","stripe":"1"}}',
  "src/models.js": "import mongoose from 'mongoose';\nexport const Order = mongoose.model('Order', new mongoose.Schema({}));\nexport const Item = mongoose.model('Item', new mongoose.Schema({}));\n",
  "src/guards.js": "export function requireAdmin(req, res, next) { if (!req.user?.admin) return res.sendStatus(403); next(); }\nexport function log(req, res, next) { next(); }\n",
  "src/orders.js": [
    "import { Router } from 'express';",
    "import { Order } from './models.js';",
    "import { requireAdmin } from './guards.js';",
    "export const orders = Router();",
    "orders.get('/', async (req, res) => res.json(await Order.find()));",
    "orders.delete('/:id', requireAdmin, async (req, res) => res.json(await Order.findByIdAndDelete(req.params.id)));",
    "",
  ].join("\n"),
  "src/app.js": "import express from 'express';\nimport { orders } from './orders.js';\nimport { log } from './guards.js';\nconst app = express();\napp.use(log);\napp.use('/orders', orders);\napp.listen(3000);\n",
};
const edit = (dir: string, path: string, from: string | RegExp, to: string) => {
  const text = readFileSync(join(dir, path), "utf8");
  if (text.replace(from, to) === text) throw new Error(`nothing to change in ${path}`);
  writeFileSync(join(dir, path), text.replace(from, to));
};

describe("wiredmap diff", { timeout: 60_000 }, () => {
  it("finds nothing between a commit and itself, or a clean project", () => {
    const dir = repository(SHOP);
    for (const args of [["HEAD", "HEAD"], [], ["HEAD"]]) {
      const { diff, text } = wiredmap(dir, args);
      expect([args, diff.hasChanges, diff.requests.toRead, diff.functionsToRead, diff.filesChanged]).toEqual([args, false, [], [], 0]);
      expect(text).toContain("No difference found");
    }
  });
  it("does not count a script that can be executed as changed", () => {
    const dir = write({ ...SHOP, "scripts/check.mjs": "export const a = 1;" });
    chmodSync(join(dir, "scripts/check.mjs"), 0o755);
    git(dir, "init", "-q", "-b", "main");
    commit(dir);
    expect(wiredmap(dir, []).diff.filesChanged).toBe(0);
  });
  it("finds nothing when code only moves in its file, or is laid out on Windows", () => {
    const dir = repository(SHOP);
    edit(dir, "src/orders.js", /^/, "// A comment.\n\n\n");
    edit(dir, "src/app.js", "app.use(log);", "\n\napp.use(log);");
    edit(dir, "src/guards.js", /\n/g, "\r\n");
    const { diff } = wiredmap(dir, []);
    expect(diff.filesChanged).toBe(3);
    expect([diff.hasChanges, diff.requests.toRead, diff.functionsToRead]).toEqual([false, [], []]);
  });
  it("finds nothing when files are renamed, or a whole service is", () => {
    const dir = repository(Object.fromEntries(Object.entries(SHOP).map(([path, text]) => [`apps/shop/${path}`, text])));
    git(dir, "mv", "apps/shop/src/guards.js", "apps/shop/src/security.js");
    edit(dir, "apps/shop/src/orders.js", "guards", "security");
    edit(dir, "apps/shop/src/app.js", "guards", "security");
    expect(wiredmap(dir, []).diff.hasChanges).toBe(false);
    commit(dir);
    git(dir, "mv", "apps/shop", "apps/store");
    const { diff } = wiredmap(dir, ["HEAD~1"]);
    expect([diff.hasChanges, diff.requests.toRead, diff.functionsToRead]).toEqual([false, [], []]);
  });

  it("tells apart two servers that answer the same address with the same code", () => {
    const server = (guard: string) => `import express from 'express'; import { orders } from './orders.js'; import { ${guard} } from './guards.js'; const app = express(); app.use(${guard}); app.use('/orders', orders); app.listen(3000);`;
    const dir = repository({ ...SHOP, "src/app.js": server("log"), "src/back.js": server("requireAdmin") });
    git(dir, "mv", "src/app.js", "src/z.js");
    expect(wiredmap(dir, []).diff.requests.changed).toEqual([]);
    write({ "src/back.js": server("log") }, dir);
    expect(all(wiredmap(dir, []).diff).map((line) => line.replace(" (express)", "")).sort()).toEqual(["DELETE /orders/:id: found log", "DELETE /orders/:id: not-found requireAdmin", "GET /orders: found log", "GET /orders: not-found requireAdmin"]);
  });

  it("shows what is not committed: changed, new and deleted files", () => {
    const dir = repository(SHOP);
    edit(dir, "src/app.js", "app.listen", "app.use('/items', items);\napp.listen");
    edit(dir, "src/app.js", /^/, "import { items } from './items.js';\n");
    write({ "src/items.js": "import { Router } from 'express'; import { Item } from './models.js'; export const items = Router(); items.get('/', async (req, res) => res.json(await Item.find()));" }, dir);
    const { diff, text } = wiredmap(dir, []);
    expect(diff.requests.added.map(({ label, touches, protections }) => ({ label, touches, protections }))).toEqual([{ label: "GET /items", touches: ["MongoDB (Mongoose)", "reads Item"], protections: ["log"] }]);
    expect(diff.requests.gone).toEqual([]);
    expect(text).toContain("! GET /items  src/items.js:1");
    commit(dir);
    git(dir, "rm", "-q", "src/items.js");
    edit(dir, "src/app.js", /.*items.*\n/g, "");
    expect(wiredmap(dir, []).diff.requests.gone.map((item) => item.label)).toEqual(["GET /items"]);
  });
  it("leaves out what Git ignores, in both versions", () => {
    const dir = repository({ ...SHOP, ".gitignore": "scratch/\n" });
    write({ "scratch/app.js": "import express from 'express'; const app = express(); app.get('/secret', (req, res) => res.send('x')); app.listen(1);" }, dir);
    expect(wiredmap(dir, []).diff.hasChanges).toBe(false);
  });

  it("shows a protection that is no longer found, with where it was", () => {
    const dir = repository(SHOP);
    edit(dir, "src/orders.js", "requireAdmin, async", "async");
    const { diff, text } = wiredmap(dir, []);
    expect(all(diff)).toEqual(["DELETE /orders/:id: not-found requireAdmin"]);
    expect(diff.requests.changed[0]?.changes[0]).toMatchObject({ about: "protection", in: "before", evidence: { file: "src/orders.js", line: 6 } });
    expect(text).toContain("! requireAdmin (middleware) is no longer found around 1 request: DELETE /orders/:id");
  });
  it("says once that a protection is gone from several requests of a file", () => {
    const route = (guard: string) => ["put", "delete"].map((method) => `orders.${method}('/:id', ${guard}(req, res) => res.end());\n`).join("");
    const dir = repository({ ...SHOP, "src/orders.js": `import { Router } from 'express';\nimport { requireAdmin } from './guards.js';\nexport const orders = Router();\n${route("requireAdmin, ")}` });
    write({ "src/orders.js": `import { Router } from 'express';\nexport const orders = Router();\n${route("")}` }, dir);
    expect(wiredmap(dir, []).text).toContain("! requireAdmin (middleware) is no longer found around 2 requests: DELETE /orders/:id, PUT /orders/:id\n      it was at src/orders.js:4, 5\n");
  });
  it("never says that it was removed, and says so when the code could not be read in full", () => {
    const dir = repository(SHOP);
    edit(dir, "src/orders.js", "requireAdmin, async (req, res) =>", "async (req, res) => (await import(req.query.plugin)) &&");
    const { diff, text } = wiredmap(dir, []);
    expect(all(diff)).toEqual(["DELETE /orders/:id: not-found requireAdmin (unsure)"]);
    expect(text).toContain("it may still run: this code could not be read in full");
    expect(text).not.toMatch(/\bremoved\b(?!\.)/);
    expect(text).toContain("not proof that it was removed");
  });
  it("says that something found may not be new when the earlier version could not be read in full", () => {
    const dir = repository({ ...SHOP, "src/orders.js": (SHOP["src/orders.js"] as string).replace("requireAdmin, async (req, res) =>", "async (req, res) => (await import(req.query.plugin)) &&") });
    write({ "src/orders.js": SHOP["src/orders.js"] as string }, dir);
    expect(all(wiredmap(dir, []).diff)).toEqual(["DELETE /orders/:id: found requireAdmin (unsure)"]);
  });
  it("does not report a protection that moved from the route to its router or to the app", () => {
    const dir = repository(SHOP);
    edit(dir, "src/orders.js", "requireAdmin, async", "async");
    edit(dir, "src/orders.js", "orders.delete(", "orders.use(requireAdmin);\norders.delete(");
    expect(wiredmap(dir, []).diff.requests.changed).toEqual([]);
  });
  it("does not report what such a protection checks either", () => {
    const app = (shared: string, own: string) => `import { Router } from 'express'; import express from 'express'; import { requireUser } from './guards.js'; const router = Router(); ${shared} router.get('/', ${own}(req, res) => res.end()); const app = express(); app.use('/orders', router); app.listen(1);`;
    const guards = "function verifyToken(req) { return isFresh(req.token); } function isFresh(token) { return token; } export function requireUser(req, res, next) { verifyToken(req); next(); }";
    const dir = repository({ "package.json": '{"dependencies":{"express":"5"}}', "guards.js": guards, "app.js": app("", "requireUser, ") });
    write({ "app.js": app("router.use(requireUser);", "") }, dir);
    expect(wiredmap(dir, []).diff.requests.changed).toEqual([]);
  });
  it("shows that the code of a protection changed, once for all its requests", () => {
    const dir = repository(SHOP);
    edit(dir, "src/guards.js", "if (!req.user?.admin) return res.sendStatus(403); ", "");
    const { diff } = wiredmap(dir, []);
    expect(diff.requests.changed).toEqual([]);
    expect(diff.protectionCode).toEqual([{ role: "middleware", name: "requireAdmin", evidence: { file: "src/orders.js", line: 6 }, changed: ["requireAdmin"], requests: ["DELETE /orders/:id"] }]);
  });
  it("shows a check that a handler no longer calls", () => {
    const page = (body: string) => `import { requireUser } from '../../../lib/session'; export async function GET() { ${body} return Response.json(1); }`;
    const dir = repository({ "package.json": '{"dependencies":{"next":"16"}}', "lib/session.ts": "export async function requireUser() { throw new Error('no'); }", "app/api/me/route.ts": page("await requireUser();") });
    write({ "app/api/me/route.ts": page("") }, dir);
    expect(all(wiredmap(dir, []).diff)).toEqual(["GET /api/me: not-found requireUser"]);
  });
  it("tells a Next.js middleware that now leaves some addresses out from one that no longer runs", () => {
    const middleware = (matcher: string) => `export function middleware() {} export const config = { matcher: ['${matcher}'] };`;
    const dir = repository({ "package.json": '{"dependencies":{"next":"16"}}', "app/blog/[slug]/page.tsx": "export default function Page() { return null; }", "middleware.ts": middleware("/blog/:path*") });
    write({ "middleware.ts": middleware("/((?!blog/public).*)") }, dir);
    expect(all(wiredmap(dir, []).diff)).toEqual(["/blog/[slug]: sometimes middleware"]);
    write({ "middleware.ts": middleware("/admin/:path*") }, dir);
    expect(all(wiredmap(dir, []).diff)).toEqual(["/blog/[slug]: not-found middleware"]);
  });
  it("follows a Next.js middleware whose function or file takes another name", () => {
    const dir = repository({ "package.json": '{"dependencies":{"next":"16","next-auth":"5"}}', "app/a/page.tsx": "export default function Page() { return null; }", "middleware.ts": "import { withAuth } from 'next-auth/middleware'; export default withAuth({}); export const config = { matcher: ['/a'] };" });
    git(dir, "mv", "middleware.ts", "proxy.ts");
    write({ "proxy.ts": "export function proxy() { return null; } export const config = { matcher: ['/:path*'] };" }, dir);
    const { diff } = wiredmap(dir, []);
    expect(diff.requests.changed).toEqual([]);
    expect(diff.protectionCode.map(({ name, requests }) => [name, requests])).toEqual([["middleware", ["/a"]]]);
  });
  it("follows NestJS guards and FastAPI dependencies", () => {
    const nest = (guards: string, routes = "") => `import { Controller, Delete, Get, UseGuards } from '@nestjs/common'; class AuthGuard {} class RolesGuard {} @Controller('users') ${guards} export class Users { @Get() list() { return 1; } ${routes} }`;
    const dir = repository({ "package.json": '{"dependencies":{"@nestjs/common":"11"}}', "users.ts": nest("@UseGuards(AuthGuard, RolesGuard)") });
    write({ "users.ts": nest("@UseGuards(AuthGuard)", "@Delete(':id') remove() { return 1; }") }, dir);
    const nested = wiredmap(dir, []).diff;
    expect(all(nested)).toEqual(["GET /users: not-found RolesGuard"]);
    expect(nested.requests.added.map(({ label, protections }) => [label, protections])).toEqual([["DELETE /users/:id", ["AuthGuard"]]]);
    const fast = (dependencies: string) => `from fastapi import APIRouter, Depends, FastAPI\ndef verify_key():\n    return 1\ndef count():\n    return 1\napp = FastAPI()\nrouter = APIRouter(dependencies=[${dependencies}])\n@router.get("/items")\ndef items():\n    return 1\napp.include_router(router)\n`;
    const python = repository({ "main.py": fast("Depends(verify_key), Depends(count)") });
    write({ "main.py": fast("Depends(count)") }, python);
    expect(all(wiredmap(python, []).diff)).toEqual(["GET /items: not-found verify_key"]);
  });

  it("says which requests it could not compare, even when nothing else changed", () => {
    const upload = (name: string, guard: string) => `import { Controller, Post, UseGuards } from '@nestjs/common'; class AuthGuard {} @Controller('files') export class ${name} { ${guard} @Post() upload() { return 1; } }`;
    const dir = repository({ "package.json": '{"dependencies":{"@nestjs/common":"11"}}', "a/local.ts": upload("Local", "@UseGuards(AuthGuard)"), "b/remote.ts": upload("Remote", "@UseGuards(AuthGuard)") });
    write({ "b/remote.ts": upload("Remote", "") }, dir);
    const { diff, text } = wiredmap(dir, []);
    expect(diff.hasChanges).toBe(false);
    expect(diff.notCompared).toEqual([expect.stringContaining("1 function(s) answer the same method and address as another one")]);
    expect(text).toContain("Not compared\n  ? 1 function(s)");
  });
  it("lists the requests whose own code changed when nothing else tells, such as an owner check", () => {
    const route = (check: string) => `import { db } from "./db"; export async function GET(req) { const item = await db.item.findFirst(); ${check} return Response.json(item); } export async function POST() { return Response.json({}); }`;
    const dir = repository({ "package.json": '{"dependencies":{"next":"16"}}', "db.ts": "export const db = null as any;", "app/api/items/route.ts": route("if (item.userId !== req.user.id) return new Response(null, { status: 403 });") });
    write({ "app/api/items/route.ts": route("") }, dir);
    const { diff, text } = wiredmap(dir, []);
    expect(diff.hasChanges).toBe(false);
    expect(diff.requests.toRead.map((item) => item.label)).toEqual(["GET /api/items"]);
    // A Server Action answers requests too, without an address to show it at.
    const action = (check: string) => `"use server";\nimport { db } from "./db";\nexport async function getItems(id: string) { ${check} return db.item.findMany(); }\nexport async function other() { return 1; }\n`;
    const next = repository({ "package.json": '{"dependencies":{"next":"16"}}', "app/page.tsx": "import { getItems } from '../actions'; export default async function Page() { await getItems('1'); return null; }", "db.ts": "export const db = null as any;", "actions.ts": action("if (!(await isOwner(id))) return [];") });
    write({ "actions.ts": action("") }, next);
    expect(wiredmap(next, []).diff.requests.toRead).toEqual([{ label: "Server Action getItems", app: "", evidence: { file: "actions.ts", line: 3 } }]);

    expect(text).toContain("a condition written there is not compared\n  ~ GET /api/items  app/api/items/route.ts:1");

    const shop = repository({ ...SHOP, "src/list.js": "export const list = (req, res) => res.json([]);\n" });
    edit(shop, "src/orders.js", "async (req, res) => res.json(await Order.find())", "list");
    edit(shop, "src/orders.js", /^/, "import { list } from './list.js';\n");
    commit(shop);
    edit(shop, "src/list.js", "[]", "[1]");
    expect(wiredmap(shop, []).diff.requests.toRead.map((item) => item.label)).toEqual(["GET /orders"]);
    edit(shop, "src/list.js", "[1]", "[]");
    edit(shop, "src/guards.js", "403", "401");
    expect(wiredmap(shop, []).diff.requests.toRead).toEqual([]);
  });
  it("names a middleware loaded by `require` after its package", () => {
    const app = (line: string) => `const express = require('express'); const app = express(); ${line} app.get('/', (req, res) => res.end()); app.listen(1);`;
    const dir = repository({ "package.json": '{"dependencies":{"express":"4"}}', "app.js": app("app.use(require('helmet')());") });
    write({ "app.js": app("") }, dir);
    expect(all(wiredmap(dir, []).diff)).toEqual(["GET /: not-found helmet"]);
  });

  it("shows new and lost access to tables and services, and an address that changed", () => {
    const dir = repository(SHOP);
    edit(dir, "src/orders.js", "res.json(await Order.find())", "{ await stripe.charges.list(); res.json(await Item.create({})); }");
    edit(dir, "src/orders.js", /^/, "import Stripe from 'stripe'; import { Item } from './models.js'; const stripe = new Stripe('x');\n");
    edit(dir, "src/orders.js", "'/:id'", "'/:id/forever'");
    const { diff } = wiredmap(dir, []);
    expect(all(diff).sort()).toEqual(["GET /orders: found uses Stripe", "GET /orders: found writes Item", "GET /orders: not-found reads Order"]);
    expect(diff.requests.moved.map(({ before, after }) => [before.label, after.label])).toEqual([["DELETE /orders/:id", "DELETE /orders/:id/forever"]]);
    expect([diff.requests.added, diff.requests.gone]).toEqual([[], []]);
    expect(diff.services).toEqual({ added: ["Stripe"], gone: [] });
  });
  it("does not take a renamed parameter for another address", () => {
    const dir = repository(SHOP);
    edit(dir, "src/orders.js", "'/:id'", "'/:orderId'");
    expect(wiredmap(dir, []).diff.hasChanges).toBe(false);
  });
  it("shows tables that appear, go or are stored elsewhere, each in its service", () => {
    const schema = (body: string) => `${body}\n`;
    const dir = repository({ "apps/a/package.json": "{}", "apps/b/package.json": "{}", "apps/a/prisma/schema.prisma": schema("model User {\n  id Int @id\n}\nmodel Old {\n  id Int @id\n}"), "apps/b/prisma/schema.prisma": schema("model User {\n  id Int @id\n}") });
    write({ "apps/a/prisma/schema.prisma": schema("model User {\n  id Int @id\n  @@map(\"people\")\n}\nmodel New {\n  id Int @id\n}") }, dir);
    const { tables } = wiredmap(dir, []).diff;
    expect([tables.added.map((item) => [item.name, item.app]), tables.gone.map((item) => item.name), tables.renamed]).toEqual([[["New", "apps/a"]], ["Old"], [{ name: "User", app: "apps/a", before: "User", after: "people" }]]);
  });

  it("keeps apart the same tables written once for each database", () => {
    const schema = (more = "") => `model User {\n  id Int @id\n}\n${more}`;
    const dir = repository({ "package.json": '{"dependencies":{"express":"5","@prisma/client":"6"}}', "db/mysql/schema.prisma": schema(), "db/postgresql/schema.prisma": schema() });
    write({ "README.md": "Nothing to see." }, dir);
    expect(wiredmap(dir, []).diff.tables).toEqual({ added: [], gone: [], moved: [], renamed: [] });
    write({ "db/mysql/schema.prisma": schema("model Report {\n  id Int @id\n}\n"), "db/postgresql/schema.prisma": schema("model Report {\n  id Int @id\n}\n") }, dir);
    git(dir, "mv", "db/postgresql", "db/pg");
    const { diff } = wiredmap(dir, []);
    expect(diff.tables.added.map(({ name, evidence }) => [name, evidence.file])).toEqual([["Report", "db/mysql/schema.prisma"], ["Report", "db/pg/schema.prisma"]]);
    expect(diff.tables.gone).toEqual([]);
  });
  it("starts at the last common commit when two branches went separate ways", () => {
    const dir = repository(SHOP);
    git(dir, "switch", "-q", "-c", "feature");
    edit(dir, "src/orders.js", "requireAdmin, async", "async");
    commit(dir);
    git(dir, "switch", "-q", "main");
    edit(dir, "src/app.js", "app.listen", "app.get('/status', (req, res) => res.send('ok'));\napp.listen");
    commit(dir);
    for (const args of [["main", "feature"], ["main...feature"]]) {
      const { diff, text } = wiredmap(dir, args);
      expect(all(diff)).toEqual(["DELETE /orders/:id: not-found requireAdmin"]);
      expect(diff.requests.gone).toEqual([]);
      expect(diff.split).toMatchObject({ from: "main" });
      expect(text).toContain("went separate ways");
    }
    for (const args of [["main", "feature", "--direct"], ["main..feature"]]) expect(wiredmap(dir, args).diff.requests.gone.map((item) => item.label)).toEqual(["GET /status"]);
  });
  it("reads one folder of a monorepo, with the settings kept above it", () => {
    const dir = repository({
      "tsconfig.base.json": '{"compilerOptions":{"paths":{"@lib/*":["./apps/shop/lib/*"]}}}',
      "apps/shop/tsconfig.json": '{"extends":"../../tsconfig.base.json"}',
      "apps/shop/package.json": '{"dependencies":{"next":"16"}}',
      "apps/shop/lib/session.ts": "export async function requireUser() { throw new Error('no'); }",
      "apps/shop/app/api/me/route.ts": "import { requireUser } from '@lib/session'; export async function GET() { await requireUser(); return Response.json(1); }",
      "apps/other/index.ts": "export const a = 1;",
    });
    write({ "apps/shop/app/api/me/route.ts": "export async function GET() { return Response.json(1); }", "apps/other/index.ts": "export const a = 2;" }, dir);
    const shown = ["GET /api/me: not-found requireUser"];
    expect(all(wiredmap(dir, ["--path", "apps/shop"]).diff)).toEqual(shown);
    const inside = wiredmap(dir, [], join(dir, "apps/shop"));
    expect(all(inside.diff)).toEqual(shown);
    expect(inside.diff.filesChanged).toBe(1);
  });

  it("leaves the project, its index and its branches as they were, and no copy behind", () => {
    const dir = repository(SHOP);
    const first = git(dir, "rev-parse", "HEAD");
    edit(dir, "src/app.js", "app.use(log);\n", "");
    commit(dir);
    edit(dir, "src/guards.js", "403", "401");
    write({ "src/new.js": "export const a = 1;" }, dir);
    git(dir, "add", "src/guards.js");
    edit(dir, "src/guards.js", "401", "404");
    const state = () => {
      const files = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(join(folder, entry.name)) : [join(folder, entry.name)]));
      return files(dir).sort().map((file) => [file, readFileSync(file).toString("base64"), lstatSync(file).mtimeMs]);
    };
    const copies = () => readdirSync(TEMP);
    const before = state();
    expect(wiredmap(dir, [first]).status).toBe(0);
    expect(state()).toEqual(before);
    expect(copies()).toEqual([]);
  });
  it("runs no program that the repository names, and writes outside its copies through no link or name", () => {
    const dir = repository({ ...SHOP, ".gitattributes": "*.js filter=bad diff=bad export-ignore\n" });
    const mark = join(emptyFolder(), "ran");
    for (const key of ["filter.bad.smudge", "filter.bad.clean", "diff.bad.textconv", "diff.bad.command", "core.fsmonitor", "core.sshCommand"]) git(dir, "config", key, `sh -c 'touch ${mark}; cat'`);
    const outside = emptyFolder();
    symlinkSync(outside, join(dir, "linked"));
    edit(dir, "src/app.js", "app.use(log);\n", "");
    const { diff } = wiredmap(dir, []);
    expect(existsSync(mark)).toBe(false);
    expect(readdirSync(outside)).toEqual([]);
    expect(all(diff)).toEqual(["DELETE /orders/:id: not-found log", "GET /orders: not-found log"]);
  });
  it("keeps secrets out of what it writes", () => {
    const dir = repository({ "package.json": '{"dependencies":{"express":"5"}}', "app.js": "import express from 'express'; const app = express(); app.listen(1);", ".env": "KEY=1" });
    const secret = "sk_live_" + "a1B2c3D4e5F6g7H8";
    edit(dir, "app.js", "app.listen", `app.get('/x/${secret}', (req, res) => res.send(1)); app.listen`);
    const { diff, text } = wiredmap(dir, []);
    expect(diff.requests.added).toHaveLength(1);
    expect(JSON.stringify(diff) + text).not.toContain(secret);
  });

  it("explains every mistake in a sentence, without a stack trace", () => {
    const dir = repository(SHOP);
    const plain = write(SHOP);
    const empty = emptyFolder();
    git(empty, "init", "-q");
    const shallow = join(emptyFolder(), "copy");
    commit(dir);
    git(tmpdir(), "clone", "-q", "--depth", "1", `file://${dir}`, shallow);
    const orphan = repository(SHOP);
    git(orphan, "switch", "-q", "--orphan", "other");
    commit(orphan);
    const cases: [string, string[], number, RegExp][] = [
      [dir, ["nowhere"], 1, /"nowhere" is not a commit, a branch or a tag/],
      [dir, ["./src"], 1, /To choose a folder, use --path/],
      [dir, ["--output=/tmp/x"], 2, /Unknown option/],
      [dir, ["a", "b", "c"], 2, /two versions at most/],
      [dir, ["--path", "missing"], 1, /Path not found/],
      [plain, [], 1, /not in a Git repository/],
      [empty, [], 1, /no commit yet/],
      [shallow, ["HEAD~1"], 1, /git fetch --unshallow/],
      [orphan, ["main", "other"], 1, /no common commit.*--direct/],
    ];
    for (const [folder, args, status, message] of cases) {
      const result = wiredmap(folder, args);
      expect([args, result.status]).toEqual([args, status]);
      expect(result.error).toMatch(message);
      expect(result.error).not.toMatch(/\n\s+at /);
    }
  });
});

describe("what a comparison once missed", { timeout: 60_000 }, () => {
  const EXPRESS = { "package.json": '{"dependencies":{"express":"5","mongoose":"8"}}' };
  const NEXT = { "package.json": '{"dependencies":{"next":"16"}}' };

  it("sees a new write to a table that was read, at the end of a long way", () => {
    // More steps than a map draws, each with a way of its own to a table.
    const chain = (last: string) =>
      Object.fromEntries(
        Array.from({ length: 12 }, (_, file) => [
          `src/step${file}.js`,
          [
            "import { User } from './models.js';",
            file < 11 ? `import { f0 as next } from './step${file + 1}.js';` : "",
            ...Array.from({ length: 30 }, (_, index) => `export async function f${index}(id) { ${index < 29 ? `await f${index + 1}(id);` : file < 11 ? "await next(id);" : last} }`),
          ].join("\n"),
        ])
      );
    const app = { ...EXPRESS, "src/models.js": "import mongoose from 'mongoose';\nexport const User = mongoose.model('User', new mongoose.Schema({}));", "src/app.js": "import express from 'express'; import { User } from './models.js'; import { f0 } from './step0.js'; const app = express(); app.get('/users', async (req, res) => { await User.find(); await f0(req.query.id); res.end(); }); app.listen(1);" };
    const read = "await User.findById(id);";
    const dir = repository({ ...app, ...chain(read) });
    write(chain(`${read} await User.updateOne({ id }, { seen: true });`), dir);
    const { diff } = wiredmap(dir, []);
    expect(all(diff)).toEqual(["GET /users: found writes User"]);
    expect(diff.requests.changed[0]?.changes[0]?.evidence).toEqual({ file: "src/step11.js", line: 32 });
  });

  it("sees that a middleware runs for other addresses of the same route", () => {
    const middleware = (...matcher: string[]) => `export function middleware() {} export const config = { matcher: ${JSON.stringify(matcher)} };`;
    const dir = repository({ ...NEXT, "app/blog/[slug]/page.tsx": "export default function Page() { return null; }", "app/other/page.tsx": "export default function Page() { return null; }", "middleware.ts": middleware("/blog/admin") });
    write({ "middleware.ts": middleware("/blog/public") }, dir);
    const { diff, text } = wiredmap(dir, []);
    expect(diff.hasChanges).toBe(true);
    expect(diff.requests.changed.map(({ label, changes }) => [label, changes])).toEqual([["/blog/[slug]", [expect.objectContaining({ about: "protection", how: "other-addresses", name: "middleware", was: "/blog/admin", now: "/blog/public" })]]]);
    expect(text).toContain("! middleware (middleware) runs for some addresses only, and they are not the same: /blog/[slug]");
    expect(text).toContain("it was for /blog/admin, and is now for /blog/public");
    // Another way to write the same addresses, and an address of another route, change nothing here.
    write({ "middleware.ts": middleware("/blog/(admin)", "/other/:path*", "/nothing") }, dir);
    expect(all(wiredmap(dir, []).diff)).toEqual(["/other: found middleware"]);
  });
  it("sees that a condition beside the address of a middleware changed", () => {
    const middleware = (cookie: string) => `export function middleware() {} export const config = { matcher: [{ source: "/blog/:path*", missing: [{ type: "cookie", key: "${cookie}" }] }] };`;
    const dir = repository({ ...NEXT, "app/blog/page.tsx": "export default function Page() { return null; }", "middleware.ts": middleware("session") });
    write({ "middleware.ts": middleware("theme") }, dir);
    expect(all(wiredmap(dir, []).diff)).toEqual(["/blog: other-addresses middleware"]);
  });
  it("sees the same for Express and NestJS", () => {
    const app = (path: string) => `import express from 'express'; import { requireUser } from './guards.js'; const app = express(); app.use('${path}', requireUser); app.get('/blog/:slug', (req, res) => res.end()); app.listen(1);`;
    const dir = repository({ ...EXPRESS, "guards.js": "export function requireUser(req, res, next) { next(); }", "app.js": app("/blog/admin") });
    write({ "app.js": app("/blog/public") }, dir);
    expect(all(wiredmap(dir, []).diff)).toEqual(["GET /blog/:slug: other-addresses requireUser"]);

    const nest = (path: string) => `import { Controller, Get, Module } from '@nestjs/common'; class Log { use(req, res, next) { next(); } } @Controller('blog') class Blog { @Get(':slug') one() { return 1; } } @Module({ controllers: [Blog] }) export class AppModule { configure(consumer) { consumer.apply(Log).forRoutes('${path}'); } }`;
    const other = repository({ "package.json": '{"dependencies":{"@nestjs/common":"11"}}', "app.ts": nest("blog/admin") });
    write({ "app.ts": nest("blog/public") }, other);
    expect(all(wiredmap(other, []).diff)).toEqual(["GET /blog/:slug: other-addresses Log"]);
  });

  it("sees a check that goes, however deep it was", () => {
    const steps = (last: string) => `import { requireOwner } from './guards.js';\n${["a", "b", "c", "d", "e"].map((name, index, all) => `export async function ${name}(req) { ${all[index + 1] ? `await ${all[index + 1]}(req);` : last} }`).join("\n")}`;
    const dir = repository({ ...EXPRESS, "guards.js": "export function requireOwner(req) { if (!req.user) throw new Error(); }", "steps.js": steps("requireOwner(req);"), "app.js": "import express from 'express'; import { a } from './steps.js'; const app = express(); app.get('/orders', async (req, res) => { await a(req); res.end(); }); app.listen(1);" });
    write({ "steps.js": steps("") }, dir);
    expect(all(wiredmap(dir, []).diff)).toEqual(["GET /orders: not-found requireOwner"]);
  });
  it("sees that what runs around a request runs in another order", () => {
    const app = (first: string, second: string) => `import express from 'express'; import { requireAuth, setTenant, log } from './guards.js'; const app = express(); app.use(log); app.use(${first}); app.use(${second}); app.get('/orders', (req, res) => res.end()); app.listen(1);`;
    const guards = ["requireAuth", "setTenant", "log"].map((name) => `export function ${name}(req, res, next) { next(); }`).join("\n");
    const dir = repository({ ...EXPRESS, "guards.js": guards, "app.js": app("requireAuth", "setTenant") });
    write({ "app.js": app("setTenant", "requireAuth") }, dir);
    const { diff, text } = wiredmap(dir, []);
    expect(diff.requests.changed.flatMap((request) => request.changes)).toEqual([expect.objectContaining({ about: "protection", how: "order", was: "requireAuth, setTenant", now: "setTenant, requireAuth" })]);
    expect(text).toContain("! What runs before the code runs in another order: GET /orders");
    expect(text).toContain("it was requireAuth, setTenant, and is now setTenant, requireAuth");

    const nest = (guards: string) => `import { Controller, Get, UseGuards } from '@nestjs/common'; class AuthGuard {} class TenantGuard {} @Controller('users') export class Users { @UseGuards(${guards}) @Get() list() { return 1; } }`;
    const other = repository({ "package.json": '{"dependencies":{"@nestjs/common":"11"}}', "users.ts": nest("AuthGuard, TenantGuard") });
    write({ "users.ts": nest("TenantGuard, AuthGuard") }, other);
    expect(wiredmap(other, []).diff.requests.changed[0]?.changes).toEqual([expect.objectContaining({ how: "order", was: "AuthGuard, TenantGuard", now: "TenantGuard, AuthGuard" })]);
  });

  it("sees that the last part of an address became optional", () => {
    const page = "export default function Page() { return null; }";
    const dir = repository({ ...NEXT, "app/docs/[...slug]/page.tsx": page });
    git(dir, "mv", "app/docs/[...slug]", "app/docs/[[...slug]]");
    const moved = () => wiredmap(dir, []).diff.requests.moved.map(({ before, after }) => [before.label, after.label]);
    expect(moved()).toEqual([["/docs/[...slug]", "/docs/[[...slug]]"]]);
    // With other code, it still is the same page.
    write({ "app/docs/[[...slug]]/page.tsx": "import { x } from './x'; export default async function Docs({ params }) { const { slug = [] } = await params; return x(slug.join('/')); }" }, dir);
    expect(moved()).toEqual([["/docs/[...slug]", "/docs/[[...slug]]"]]);
  });

  describe("two services with the same address", () => {
    const service = (name: string, route: string) => ({
      [`apps/${name}/package.json`]: `{"name":"${name}","dependencies":{"express":"5"}}`,
      [`apps/${name}/src/app.js`]: `import express from 'express';\n// ${name}\nconst app = express();\n${route}\napp.listen(1);\n`,
    });
    const orders = "app.get('/orders', requireUser, async (req, res) => {\n  const items = await fetch('https://stock.example.com/items');\n  res.json(await items.json());\n});";
    const bills = "app.get('/orders', (req, res) => res.send('Bills'));";

    it("does not take a route of one for a route of the other", () => {
      const dir = repository({ ...service("shop", `${orders}\napp.get('/cart', (req, res) => res.end());`), ...service("billing", "app.get('/bills', (req, res) => res.end());") });
      write({ ...service("shop", "app.get('/cart', (req, res) => res.end());"), ...service("billing", `app.get('/bills', (req, res) => res.end());\n${bills}`) }, dir);
      const { requests } = wiredmap(dir, []).diff;
      expect(requests.gone.map(({ label, app }) => [label, app])).toEqual([["GET /orders", "apps/shop"]]);
      expect(requests.added.map(({ label, app }) => [label, app])).toEqual([["GET /orders", "apps/billing"]]);
      expect([requests.changed, requests.moved]).toEqual([[], []]);
    });
    it("says when the same code went from one to the other", () => {
      const dir = repository({ ...service("shop", `${bills}\napp.get('/cart', (req, res) => res.end());`), ...service("billing", "app.get('/bills', (req, res) => res.end());") });
      write({ ...service("shop", "app.get('/cart', (req, res) => res.end());"), ...service("billing", `app.get('/bills', (req, res) => res.end());\n${bills}`) }, dir);
      const { diff, text } = wiredmap(dir, []);
      expect(diff.requests.moved.map(({ before, after }) => [before.app, after.app])).toEqual([["apps/shop", "apps/billing"]]);
      expect(text).toContain("~ GET /orders of apps/shop is now in apps/billing");
    });
    it("does not take a table of one for a table of the other", () => {
      const schema = (fields: string) => `model User {\n  id Int @id\n${fields}}`;
      const dir = repository({ ...service("shop", bills), ...service("billing", bills), "apps/shop/prisma/schema.prisma": schema("") });
      write({ "apps/billing/prisma/schema.prisma": schema("  email String\n  address String\n  country String\n  phone String\n  vat String\n  notes String\n") }, dir);
      git(dir, "rm", "-q", "apps/shop/prisma/schema.prisma");
      const { tables } = wiredmap(dir, []).diff;
      expect([tables.gone, tables.added].map((list) => list.map(({ name, app }) => [name, app]))).toEqual([[["User", "apps/shop"]], [["User", "apps/billing"]]]);
    });
  });

  it("counts every file that changed, also those that the scan does not read", () => {
    const dir = repository({ ...SHOP, "README.md": "One\n", "db/001.sql": "create table a (id int);\n", "logo.png": "one", ".env.production": "TOKEN=one\n", ".gitattributes": "*.sql text\n" });
    const first = git(dir, "rev-parse", "HEAD");
    expect(wiredmap(dir, []).diff.filesChanged).toBe(0);
    write({ "README.md": "Two\n", "db/001.sql": "create table b (id int);\n" }, dir);
    expect(wiredmap(dir, []).diff.filesChanged).toBe(2);
    git(dir, "add", "README.md");
    expect(wiredmap(dir, []).diff.filesChanged).toBe(2);
    // The lines of a file that Git converts end in another way on Windows.
    write({ "README.md": "One\n", "db/001.sql": "create table a (id int);\r\n", ".env.production": "TOKEN=two\n" }, dir);
    const { diff, text } = wiredmap(dir, []);
    expect([diff.filesChanged, text.includes("two")]).toEqual([1, false]);
    commit(dir);
    git(dir, "mv", "logo.png", "brand.png");
    write({ "notes.md": "New" }, dir);
    commit(dir);
    expect(wiredmap(dir, [first, "HEAD"]).diff.filesChanged).toBe(3);
    expect(wiredmap(dir, [first]).diff.filesChanged).toBe(3);
  });
});
