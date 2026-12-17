import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { graphProblem, packGraph } from "../src/pack";
import { Addresses } from "../src/scan/addresses";
import { scanProject } from "../src/scan/index";
import { compareSpecificity, middlewareMatcher, routeMatcher, runsFor } from "../src/scan/next";
import { withoutSecrets } from "../src/scan/shared";

/** Found while 0.3.4 was reviewed. Each test failed on the first version of the pull request, unless its name says "still". */

const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function scan(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "wiredmap-"));
  dirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return scanProject(dir).graph;
}

describe("how often a Next.js middleware runs for a route", () => {
  const answer = (matcher: string, url: string, all: string[] = []) => {
    const pattern = middlewareMatcher(matcher);
    if (!pattern) throw new Error(`cannot read ${matcher}`);
    return runsFor(new Addresses(), [{ matcher: pattern, isSure: true }], url, all);
  };
  it.each([
    // One address of the route escapes.
    ["/((?!blog/public).*)", "/blog/[slug]", "sometimes"],
    ["/((?!api|_next/static|favicon.ico).*)", "/[lang]/about", "sometimes"],
    ["/((?!.*\\..*|_next).*)", "/blog/[slug]", "sometimes"],
    ["/blog/:slug(\\d+)", "/blog/[slug]", "sometimes"],
    // It was said never to run, although it does for `/en/about`.
    ["/(en|fr)/:path*", "/[lang]/about", "sometimes"],
    ["/(api|trpc)(.*)", "/[lang]/about", "sometimes"],
    ["/docs/:path*", "/docs/[[...slug]]", "always"],
    ["/docs/:path+", "/docs/[[...slug]]", "sometimes"],
    ["/docs/:path+", "/docs/[...slug]", "always"],
    ["/((?!api|_next/static|favicon.ico).*)", "/blog/[slug]", "always"],
    ["/(api|trpc)(.*)", "/api/users/[id]", "always"],
    ["/((?!api|_next).*)", "/api/users/[id]", "never"],
    ["/(en|fr)/:path*", "/blog/[slug]", "never"],
    ["/:path*", "/[...slug]", "always"],
    // Next.js compares letter case.
    ["/ADMIN/:path*", "/admin/[id]", "never"],
  ])("%s, for %s: %s", (matcher, url, expected) => expect(answer(matcher, url)).toBe(expected));

  it("reads an escaped character, and leaves open what it cannot read", () => {
    expect(middlewareMatcher("/a\\:b")?.test("/a:b")).toBe(true);
    expect(middlewareMatcher("/blog{/old}?")).toBeNull();
  });
  it("leaves out the addresses that a more precise route answers", () => {
    expect(answer("/((?!blog/public$).*)", "/blog/[slug]")).toBe("sometimes");
    expect(answer("/((?!blog/public$).*)", "/blog/[slug]", ["/blog/public", "/blog/[slug]"])).toBe("always");
    expect(answer("/blog/:path*", "/[lang]/[page]", ["/blog/[slug]", "/[lang]/[page]"])).toBe("never");
  });

  it("adds up several matchers, and counts one that looks at a cookie for a part only", () => {
    const rule = (source: string, isSure = true) => ({ matcher: middlewareMatcher(source) as RegExp, isSure });
    expect(runsFor(new Addresses(), [rule("/blog/:id(\\d+)"), rule("/blog/:id(\\D.*)"), rule("/blog/:id(\\d+\\D.*)")], "/blog/[slug]")).toBe("always");
    expect(runsFor(new Addresses(), [rule("/blog/:path*", false)], "/blog/[slug]")).toBe("sometimes");
  });

  it("never says always or never when a real address shows otherwise", () => {
    const words = ["api", "apis", "blog", "public", "en", "x", "_next", "a.png", "12", "new"];
    const paths = ["/", ...words.map((a) => `/${a}`), ...words.flatMap((a) => words.map((b) => `/${a}/${b}`)), ...words.flatMap((a) => words.flatMap((b) => words.map((c) => `/${a}/${b}/${c}`)))];
    let seed = 11;
    const pick = <Item>(items: Item[]): Item => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return items[Math.floor(seed / 65536) % items.length] as Item;
    };
    const rules = ["blog", "api", "en", ":a", ":a*", ":a+", ":a?", "(en|fr)", ":id(\\d+)", "(.*)", "((?!api|_next).*)", "((?!.*\\.png$|blog/public).*)", ":p((?!x|new)[^/]+)"];
    const parts = ["blog", "api", "[id]", "[slug]", "new", "[...rest]", "[[...rest]]"];
    const wrong: string[] = [];
    let checked = 0;
    for (let round = 0; round < 600; round++) {
      const source = `/${Array.from({ length: pick([1, 2, 3]) }, () => pick(rules)).join("/")}`;
      const url = `/${Array.from({ length: pick([0, 1, 2]) }, () => pick(parts.slice(0, 5))).concat(pick(parts)).join("/")}`;
      const all = [url, `/${pick(parts)}`, `/${pick(parts.slice(0, 5))}/${pick(parts)}`];
      const matcher = middlewareMatcher(source) as RegExp;
      const own = paths.filter((path) => routeMatcher(url).test(path) && !all.some((other) => compareSpecificity(other, url) < 0 && routeMatcher(other).test(path)));
      const matched = own.filter((path) => matcher.test(path)).length;
      const said = answer(source, url, all);
      checked++;
      if ((said === "always" && matched < own.length) || (said === "never" && matched > 0)) wrong.push(`${source} for ${url}: ${said}`);
    }
    expect(checked).toBe(600);
    expect(wrong).toEqual([]);
  });

  it("shows it in the scan, for Next.js and for a NestJS consumer", () => {
    const next = scan({
      "package.json": '{"dependencies":{"next":"16"}}',
      "app/blog/[slug]/page.tsx": "export default function Page() { return null; }",
      "middleware.ts": "export function middleware() {} export const config = { matcher: ['/((?!blog/public).*)'] };",
    });
    expect(next.routes[0]?.handlers[0]?.around).toMatchObject([{ role: "middleware", sometimes: true }]);
    const nest = scan({
      "package.json": '{"dependencies":{"@nestjs/common":"11"}}',
      "app.ts": `import { Controller, Get, Module } from '@nestjs/common';
class Auth { use(req, res, next) { next(); } }
class Log { use(req, res, next) { next(); } }
@Controller('users') export class Users { @Get(':id') one() { return 1; } @Get() all() { return 1; } }
@Module({ controllers: [Users] }) export class AppModule { configure(consumer) { consumer.apply(Auth).exclude('users/public').forRoutes(Users); consumer.apply(Log).forRoutes('users/me'); } }`,
    });
    const around = (url: string) => nest.routes.find((route) => route.url === url)?.handlers[0]?.around.map((item) => item.sometimes ?? false);
    expect(around("/users/:id")).toEqual([true, true]);
    expect(around("/users")).toEqual([false]);
  });
});

describe("a graph.json that was edited or cut short", () => {
  const graph = JSON.parse(
    JSON.stringify(
      packGraph(
        scan({
          "package.json": '{"dependencies":{"next":"16","pg":"8","stripe":"1","@prisma/client":"6"}}',
          "prisma/schema.prisma": "model User {\n  id Int @id\n}\nmodel Unused {\n  id Int @id\n}",
          "middleware.ts": "export function middleware() {} export const config = { matcher: ['/((?!users/public).*)'] };",
          "lib/db.ts": "import { PrismaClient } from '@prisma/client'; import { Pool } from 'pg'; import Stripe from 'stripe'; export const prisma = new PrismaClient(); export const pool = new Pool(); export const stripe = new Stripe('x');",
          "app/users/[id]/page.tsx": "import { prisma } from '../../../lib/db'; export default async function Page() { return <a href='/api/pay'>{await prisma.user.findMany()}</a>; }",
          "app/api/pay/route.ts": "import { pool, stripe } from '../../../lib/db'; export async function POST(request) { await fetch('https://api.example.com/x'); await import(request.name); await stripe.charges.create({}); return Response.json(await pool.query('select 1')); }",
          "app/shop/page.tsx": "export default function Page(props) { return <button onClick={() => { fetch('/api/pay', { method: 'POST' }); fetch(props.url); }} />; }",
        })
      )
    )
  );
  type Place = { holder: Record<string, unknown>; key: string; path: string };
  const places: Place[] = [];
  const collect = (value: unknown, path: string) => {
    if (typeof value !== "object" || value === null) return;
    for (const key of Object.keys(value)) {
      places.push({ holder: value as Record<string, unknown>, key, path: `${path}.${key}` });
      collect((value as Record<string, unknown>)[key], `${path}.${key}`);
    }
  };
  collect(graph, "");
  const changed = (place: Place, value: unknown) => {
    const before = place.holder[place.key];
    if (value === undefined) delete place.holder[place.key];
    else place.holder[place.key] = value;
    const problem = graphProblem(JSON.parse(JSON.stringify(graph)));
    place.holder[place.key] = before;
    return problem;
  };

  it("still accepts a good one", () => expect(graphProblem(graph)).toBeNull());
  it("is refused when any value has the wrong type, however deep", () => {
    expect(places.length).toBeGreaterThan(300);
    const accepted = places.filter((place) => changed(place, typeof place.holder[place.key] === "number" ? "x" : 7.5) === null);
    expect(accepted.map((place) => place.path)).toEqual([]);
  });
  it("is refused when any field is missing, apart from those a scan can leave out", () => {
    const left = places.filter((place) => !Array.isArray(place.holder) && changed(place, undefined) === null);
    expect([...new Set(left.map((place) => place.key))].filter((key) => !["detail", "method", "sometimes", "only", "line", "file", "allSteps", "prefixUnknown"].includes(key))).toEqual([]);
  });
  it("is refused when a name is not one the map can draw, or leads nowhere", () => {
    const at = (path: string) => places.find((place) => place.path === path) as Place;
    expect(changed(at(".files.0.layer"), "cloud")).toContain("files[0].layer");
    expect(changed(at(".unknowns.0.reason"), "because")).toContain("unknowns[0].reason");
    expect(changed(at(".schemaVersion"), 2)).toContain("schemaVersion");
    expect(changed(at(".flows.0.routeId"), "route:/gone")).toContain("missing route");
    expect(changed(at(".files.0.moduleId"), "gone")).toContain("missing group");
    expect(changed(at(".flows.1.id"), graph.flows[0].id)).toContain("twice");
  });
});

describe("a login written in an address", () => {
  it.each(["https://bob:hunter2@h.io/x", "HTTPS://bob:hunter2@h.io/x", "Postgres://bob:hunter2@h.io/x", "MONGODB+SRV://bob:hunter2@h.io/x", "postgres://bob:hun@ter2@h.io/x", "postgres://bob:hun/ter2@h.io/x", "redis://:hunter2@h.io"])("is left out of %s", (address) => {
    const text = withoutSecrets(JSON.stringify({ a: `see ${address} now`, b: 1 }));
    expect(text).not.toMatch(/bob|hun|ter2/);
    expect(JSON.parse(text)).toMatchObject({ a: expect.stringContaining("@h.io"), b: 1 });
  });
  it("still leaves an address with a port alone", () => {
    for (const address of ["http://localhost:3000/@bob", "https://h.io:8080/a?mail=a@b.c", "https://h.io/a:b@c"]) expect(withoutSecrets(address)).toBe(address);
  });
});

describe("a middleware of Express given an address", () => {
  it("is found around the routes of a router mounted above that address, and around a part of a wider route", () => {
    const graph = scan({
      "package.json": '{"dependencies":{"express":"5"}}',
      "guards.js": "export function requireAdmin(req, res, next) { next(); } export function log(req, res, next) { next(); }",
      "api.js": "import { Router } from 'express'; export const api = Router(); api.get('/admin/users', (req, res) => res.end()); api.get('/:kind/list', (req, res) => res.end()); api.get('/open', (req, res) => res.end());",
      "app.js": "import express from 'express'; import { api } from './api.js'; import { log, requireAdmin } from './guards.js'; const app = express(); app.use(log); app.use(['/api/admin', '/api/staff'], requireAdmin); app.use('/api', api); app.get('/api/admin/late', (req, res) => res.end()); app.use('/api/open', requireAdmin); app.use('/files(?!/old)/:name', log); app.get('/files/:name', (req, res) => res.end()); app.listen(1);",
    });
    const around = Object.fromEntries(graph.flows.map((flow) => [flow.label, flow.around.map((item) => `${item.label}${item.sometimes ? " sometimes" : ""}`)]));
    expect(around).toEqual({
      "GET /api/admin/users": ["use log", "use requireAdmin"],
      "GET /api/:kind/list": ["use log", "use requireAdmin sometimes"],
      "GET /api/open": ["use log"],
      "GET /api/admin/late": ["use log", "use requireAdmin"],
      "GET /files/:name": ["use log", "use log (2) sometimes"],
    });
    expect(graph.routes.find((route) => route.url === "/api/:kind/list")?.handlers[0]?.around[1]?.only?.written).toBe("/api/admin, /api/staff");
  });
});
