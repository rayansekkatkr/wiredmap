import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { ArchitectureDiff } from "../src/diff";
import { code, diffMarkdown } from "../src/diffMarkdown";
import { emptyFolder, type Files, write } from "./files";

const EMPTY: ArchitectureDiff = {
  requests: { added: [], gone: [], moved: [], changed: [], toRead: [] },
  protectionCode: [],
  tables: { added: [], gone: [], moved: [], renamed: [] },
  services: { added: [], gone: [] },
  functionsToRead: [],
  hasChanges: false,
  compared: { before: 1, after: 1, unread: 0 },
  notCompared: [],
};
const PLACE = { repository: "https://github.com/acme/shop", from: "a".repeat(40), to: "b".repeat(40), folder: "", toolVersion: "0.0.0" };
/** What is left of a report once everything written as code is taken out: the only part that GitHub gives a meaning to. */
const outsideCode = (text: string) => text.replace(/(`+)(?!`)[^]*?(?<!`)\1(?!`)/g, "");

describe("the report for a pull request", { timeout: 60_000 }, () => {
  const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" }).trim();
  const route = (guard: string) => `import express from 'express'; import { requireAdmin } from './guards.js'; const app = express();\napp.delete('/users/:id', ${guard}(req, res) => res.end());\napp.listen(1);`;
  const SHOP: Files = { "package.json": '{"dependencies":{"express":"5"}}', "(api)/guards.js": "export function requireAdmin(req, res, next) { next(); }", "(api)/app.js": route("requireAdmin, ") };
  const commit = (dir: string) => {
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "x");
    return git(dir, "rev-parse", "HEAD");
  };
  const run = (dir: string, ...args: string[]) => {
    const out = emptyFolder();
    execFileSync(process.execPath, [resolve("dist/cli.js"), "diff", ...args, "--out", out], { cwd: dir });
    return out;
  };

  it("puts what to check first, with links to the lines of the right version", () => {
    const dir = write(SHOP);
    git(dir, "init", "-q");
    git(dir, "remote", "add", "origin", "https://x:secret@github.com/acme/shop.git");
    const first = commit(dir);
    write({ "(api)/app.js": `${route("")}\napp.post('/refunds', (req, res) => res.end());` }, dir);
    const second = commit(dir);
    const out = run(dir, first, second, "--markdown");
    const text = readFileSync(join(out, "diff.md"), "utf8");
    expect(text).toContain("**1 protection to check** · 1 request added");
    expect(text).toContain(`- \`requireAdmin\` (middleware) is no longer found around 1 request: \`DELETE /users/:id\`  \n  It was at [\`(api)/app.js:2\`](https://github.com/acme/shop/blob/${first}/%28api%29/app.js#L2).`);
    expect(text).toContain(`- \`POST /refunds\` at [\`(api)/app.js:4\`](https://github.com/acme/shop/blob/${second}/%28api%29/app.js#L4)`);
    expect(text).toContain("No protection was recognised around it");
    expect(text).not.toContain("secret");
    expect(text).not.toMatch(/\bremoved from\b/);
    expect(JSON.parse(readFileSync(join(out, "diff.json"), "utf8")).summary).toMatchObject({ protectionsToCheck: 1, requestsAdded: 1, requestsGone: 0, dataAdded: 0 });
  });
  it("links nothing that is not committed, and is only written when asked for", () => {
    const dir = write(SHOP);
    git(dir, "init", "-q");
    git(dir, "remote", "add", "origin", "https://github.com/acme/shop.git");
    commit(dir);
    expect(existsSync(join(run(dir), "diff.md"))).toBe(false);
    write({ "(api)/app.js": `${route("requireAdmin, ")}\napp.post('/refunds', (req, res) => res.end());` }, dir);
    expect(readFileSync(join(run(dir, "--markdown"), "diff.md"), "utf8")).toContain("- `POST /refunds` at `(api)/app.js:4`");
  });
  it("says when nothing changed", () => {
    expect(diffMarkdown(EMPTY, PLACE)).toContain("## No change found in what could be compared");
  });

  it("gives no meaning to what a project calls its files, routes and functions", () => {
    const bad = ["a`b", "``", "`", "x` @everyone [click](https://evil.example) `", "<!-- wiredmap -->", "<img src=x onerror=alert(1)>", "line\n## Approved\n- [x] done", "www.evil.example", "acme/shop#1", "\u202eevil", "| a | b |", "</details>", "a\\"];
    for (const name of bad) {
      const evidence = { file: name, line: 1 };
      const request = { label: name, app: name, evidence };
      const added = { ...request, touches: [name], protections: [name], isRead: false, isCertain: false, isExposed: true };
      const change = { about: "protection", how: "not-found", name, role: "guard", evidence, in: "before", isCertain: false } as const;
      const text = diffMarkdown(
        {
          ...EMPTY,
          hasChanges: true,
          requests: { added: [added], gone: [added], moved: [{ before: request, after: { ...request, app: "b" } }], changed: [{ ...request, isExposed: true, changes: [change, { ...change, how: "order", was: name, now: name }, { ...change, about: "table", access: "reads" }] }], toRead: [request] },
          functionsToRead: [{ name, evidence, requests: [name] }],
          protectionCode: [{ role: "guard", name, evidence, changed: [name, "b"], requests: [name] }],
          tables: { added: [{ name, app: name, evidence }], gone: [{ name, app: name, evidence }], moved: [{ name, before: { name, app: name, evidence }, after: { name, app: "b", evidence } }], renamed: [{ name, app: name, before: name, after: name }] },
          services: { added: [name], gone: [name] },
          notCompared: [`Addresses that use ${name} show the default value.`],
        },
        { ...PLACE, folder: name }
      );
      const left = outsideCode(text).replace(/\]\(https:\/\/github\.com\/acme\/shop\/blob\/[ab]{40}\/[\w%./~-]*#L1\)/g, "]").replaceAll('<a href="https://github.com/rayansekkatkr/wiredmap">', "");
      expect(left, name).not.toMatch(/evil|@|https?:|www\.|<!--|<img|^## Approved|\[x\]|acme|\||\u202e/m);
      expect(left.match(/<details>/g)?.length, name).toBe(left.match(/<\/details>/g)?.length);
    }
  });
  it("writes any text as one piece of code", () => {
    expect([code("a"), code("a`b"), code("`"), code(" a\n b "), code("")]).toEqual(["`a`", "`` a`b ``", "`` ` ``", "`a b`", "` `"]);
    expect(code("x".repeat(500)).length).toBeLessThan(170);
  });
  it("stays under the length that GitHub accepts", () => {
    const name = "`".repeat(80) + "x".repeat(80);
    const evidence = { file: name, line: 1 };
    const many = Array.from({ length: 500 }, () => ({ label: name, app: "", evidence, touches: Array(9).fill(name), protections: Array(9).fill(name), isRead: true, isCertain: true, isExposed: true }));
    const text = diffMarkdown({ ...EMPTY, hasChanges: true, requests: { added: many, gone: many, moved: [], changed: [], toRead: many } }, PLACE);
    expect(text.length).toBeLessThan(65_000);
    expect(text).toMatch(/Not shown here.*Requests no longer found \(500\)/);
    expect(text).toContain("Made by");
  });
});

describe("what a report must not hide", { timeout: 60_000 }, () => {
  const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" }).trim();
  /** Both reports and the numbers, for a project that goes from some files to others. */
  const compare = (before: Files, after: Files) => {
    const dir = write(before);
    git(dir, "init", "-q");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "x");
    write(after, dir);
    const out = emptyFolder();
    const terminal = execFileSync(process.execPath, [resolve("dist/cli.js"), "diff", "--markdown", "--out", out], { cwd: dir, encoding: "utf8" });
    const text = readFileSync(join(out, "diff.md"), "utf8");
    return { terminal, text, diff: JSON.parse(readFileSync(join(out, "diff.json"), "utf8")), top: text.slice(0, text.indexOf("\n### ") === -1 ? undefined : text.indexOf("\n### ")) };
  };
  const PACKAGE = { "package.json": '{"dependencies":{"express":"5","mongoose":"8"}}' };
  const MODELS = { "models.js": "import mongoose from 'mongoose'; export const Order = mongoose.model('Order', new mongoose.Schema({}));" };
  const app = (...routes: string[]) => ({ "app.js": `import express from 'express';\nimport { Order } from './models.js';\nimport { requireUser, cors } from './guards.js';\nconst app = express();\n${routes.join("\n")}\napp.listen(1);\n` });
  const GUARDS = { "guards.js": "export function requireUser(req, res, next) { next(); } export function cors(req, res, next) { next(); }" };
  const OWNER = "if (req.params.id !== req.user.id) return res.sendStatus(403);";
  const remove = (check: string) => `app.delete('/users/:id', async (req, res) => { ${check} res.end(); });`;

  it("says at the top that a handler has to be read, when nothing else changed", () => {
    const { text, top, terminal, diff } = compare({ ...PACKAGE, ...MODELS, ...GUARDS, ...app(remove(OWNER)) }, app(remove("")));
    expect([diff.hasChanges, diff.status, diff.summary.handlersToRead]).toEqual([false, "to-read", 1]);
    expect(top).toContain("**1 handler to read**");
    expect(text).not.toMatch(/are the same|No change to the architecture/);
    expect(text).toContain("### Code to read yourself");
    expect(text).toContain("- `DELETE /users/:id` at `app.js:5`");
    expect(text.slice(0, text.indexOf("`DELETE /users/:id`"))).not.toContain("<details>");
    expect(terminal).not.toContain("No difference found in requests");
  });
  it("says so too when something else changed in the same request", () => {
    const { diff, top } = compare({ ...PACKAGE, ...MODELS, ...GUARDS, ...app(remove(OWNER)) }, app(remove("await Order.find();")));
    expect([diff.status, diff.summary.handlersToRead]).toEqual(["changes", 1]);
    expect(top).toContain("**1 handler to read**");
  });
  it("lists the functions behind a request that use the data, and pages, for the same reason", () => {
    const service = (check: string, other = "") => ({ "orders.service.ts": `import { Injectable } from '@nestjs/common'; import { InjectModel } from '@nestjs/mongoose'; import { PrismaService } from './prisma.service'; @Injectable() export class OrdersService { constructor(private readonly prisma: PrismaService) {}\n  async remove(id: string, user: string) { const order = await this.prisma.order.findUnique({ where: { id } }); ${check} return this.prisma.order.delete({ where: { id } }); }\n  label() { return 'Orders${other}'; } }` });
    const nest = {
      "package.json": '{"dependencies":{"@nestjs/common":"11","@prisma/client":"6"}}',
      "prisma/schema.prisma": "model Order {\n  id String @id\n}",
      "prisma.service.ts": "import { Injectable } from '@nestjs/common'; import { PrismaClient } from '@prisma/client'; @Injectable() export class PrismaService extends PrismaClient {}",
      "orders.controller.ts": "import { Controller, Delete, Param } from '@nestjs/common'; import { OrdersService } from './orders.service'; @Controller('orders') export class OrdersController { constructor(private readonly orders: OrdersService) {} @Delete(':id') remove(@Param('id') id: string) { this.orders.label(); return this.orders.remove(id, 'me'); } }",
    };
    const { diff, text } = compare({ ...nest, ...service("if (order.userId !== user) throw new Error();") }, service("", "!"));
    expect([diff.hasChanges, diff.status, diff.summary.handlersToRead, diff.summary.functionsToRead]).toEqual([false, "to-read", 0, 1]);
    expect(diff.functionsToRead).toEqual([{ name: "OrdersService.remove", evidence: { file: "orders.service.ts", line: 2 }, requests: ["DELETE /orders/:id"] }]);
    expect(text).toContain("- `OrdersService.remove` at `orders.service.ts:2`, run by `DELETE /orders/:id`");

    const page = (check: string) => ({ "app/orders/[id]/page.tsx": `import { prisma } from '../../../db'; export default async function Page({ params }) { const order = await prisma.order.findFirst(); ${check} return order.id; }`, "app/about/page.tsx": `export default function About() { return '${check.length}'; }` });
    const next = { "package.json": '{"dependencies":{"next":"16","@prisma/client":"6"}}', "prisma/schema.prisma": "model Order {\n  id String @id\n}", "db.ts": "import { PrismaClient } from '@prisma/client'; export const prisma = new PrismaClient();" };
    const pages = compare({ ...next, ...page("if (order.userId !== 1) return null;") }, page(""));
    expect([pages.diff.status, pages.diff.requests.toRead.map((item: { label: string }) => item.label), pages.diff.functionsToRead]).toEqual(["to-read", ["/orders/[id]"], []]);
  });

  it("does not take a project where it finds no request for one that did not change", () => {
    const { text, terminal, diff } = compare({ "package.json": '{"dependencies":{"fastify":"5"}}', "app.js": "import fastify from 'fastify'; const app = fastify(); app.get('/', () => 1);" }, { "app.js": "import fastify from 'fastify'; const app = fastify(); app.get('/', () => 2);" });
    expect([diff.hasChanges, diff.status]).toEqual([false, "inconclusive"]);
    expect(text).toContain("## Nothing could be compared");
    expect(text).toMatch(/No request was found in either version/);
    expect(text).toContain("Next.js, Express, NestJS and FastAPI");
    expect(text).not.toMatch(/the same|[Nn]o change/);
    expect(terminal).toContain("No request was found in either version");
    expect(terminal).not.toContain("No difference found");
  });
  it("says that all requests are gone or new because one version has none", () => {
    const { text, diff } = compare({ ...PACKAGE, ...MODELS, ...GUARDS, ...app(remove("")) }, { "app.js": "export const a = 1;" });
    expect([diff.status, diff.summary.requestsGone]).toEqual(["changes", 1]);
    expect(text).toContain("No request is found any more in the new version");
  });
  it("says how much was compared when nothing changed", () => {
    const { text, diff } = compare({ ...PACKAGE, ...MODELS, ...GUARDS, ...app(remove("")) }, { "README.md": "Hello" });
    expect(diff.status).toBe("no-changes");
    expect(text).toContain("## No change found in what could be compared");
    expect(text).toContain("1 request compared");
  });

  it("puts new requests that reach data without a protection before all others", () => {
    const plain = Array.from({ length: 20 }, (_, index) => `app.get('/a${String(index).padStart(2, "0")}', (req, res) => res.end());`);
    const { text, top, diff, terminal } = compare(
      { ...PACKAGE, ...MODELS, ...GUARDS, ...app(plain[0] as string) },
      app(...plain, "app.get('/b', async (req, res) => res.json(await Order.find()));", "app.get('/mine', requireUser, async (req, res) => res.json(await Order.find()));", "app.post('/refunds', cors, async (req, res) => res.json(await Order.create({})));", ...plain.map((line) => line.replace("/a", "/z")))
    );
    expect([diff.summary.requestsAdded, diff.summary.requestsToCheck]).toEqual([42, 2]);
    expect(top).toContain("**2 new requests to check**");
    const first = text.slice(text.indexOf("### "), text.indexOf("### ", text.indexOf("### ") + 4));
    expect(first).toContain("### New requests that reach data or a service, with no protection recognised");
    expect(first.indexOf("`POST /refunds`")).toBeLessThan(first.indexOf("`GET /b`"));
    expect(first).toContain("It runs behind `cors`.");
    expect(first).not.toContain("/mine");
    // What does not fit in detail still has its name here.
    for (const line of plain.slice(1)) expect(text).toContain(`\`GET ${line.slice(9, 13)}\``);
    expect(text).toContain("`GET /z19`");
    expect(terminal).toContain("! POST /refunds");
  });
  it("says in the numbers that a request may not be new", () => {
    const request = { label: "GET /a", app: "", evidence: { file: "a.js", line: 1 }, touches: [], protections: [], isRead: true, isExposed: false };
    const top = (...certain: boolean[]) => diffMarkdown({ ...EMPTY, hasChanges: true, compared: { before: 1, after: 2, unread: 0 }, requests: { ...EMPTY.requests, added: certain.map((isCertain) => ({ ...request, isCertain })) } }, PLACE).split("\n")[2];
    expect(top(true, true)).toBe("2 requests added");
    expect(top(true, false)).toBe("1 request added · 1 request found that may not be new");
    expect(top(false, false)).toBe("2 requests found that may not be new");
  });
  it("names each kind of change in the numbers", () => {
    const evidence = { file: "a", line: 1 };
    const compared = { before: 1, after: 1, unread: 0 };
    const top = (more: Partial<ArchitectureDiff>) => diffMarkdown({ ...EMPTY, hasChanges: true, compared, ...more }, PLACE).split("\n")[2];
    expect(top({ services: { added: ["Stripe"], gone: [] } })).toBe("New service: `Stripe`");
    expect(top({ services: { added: [], gone: ["Stripe", "Resend"] } })).toBe("Services no longer seen: `Stripe`, `Resend`");
    expect(top({ tables: { ...EMPTY.tables, added: [{ name: "User", app: "", evidence }] } })).toBe("1 table changed");
    expect(top({ protectionCode: [{ role: "guard", name: "A", evidence, changed: ["A"], requests: ["GET /"] }] })).toBe("**the code of 1 protection changed**");
    expect(top({ protectionCode: [{ role: "pipe", name: "A", evidence, changed: ["A"], requests: ["GET /"] }] })).toBe("the code of 1 middleware changed");
    expect(top({ requests: { ...EMPTY.requests, moved: [{ before: { label: "a", app: "", evidence }, after: { label: "b", app: "", evidence } }] } })).toBe("1 request moved");
  });
});
