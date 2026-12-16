import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildTodo, emptyExplanations, validateExplanations } from "../src/explain";
import { normaliseRemote } from "../src/scan/files";
import { routeMatcher, urlFromSegments } from "../src/scan/next";
import { CONTENT_SECURITY_POLICY, renderHtml, safeJson } from "../src/render";
import { scanProject } from "../src/scan/index";
import type { Edge } from "../src/types";

const root = join(import.meta.dirname, "fixtures/trap-app");
const { graph, importGraph } = scanProject(root);
const has = (from: string, to: string, kind: Edge["kind"], state: Edge["state"] = "proven") => graph.edges.some((e) => e.from === from && e.to === to && e.kind === kind && e.state === state);
const flow = (id: string) => {
  const found = graph.flows.find((f) => f.id === id);
  if (!found) throw new Error(`no flow ${id}`);
  return found;
};

describe("Prisma detection", () => {
  it("follows a factory, an alias and a re-exported client", () => {
    expect(has("lib/orders.ts#listOrders", "model:Order", "reads-model")).toBe(true);
  });
  it("classifies writes separately from reads", () => {
    expect(has("lib/orders.ts#unrelatedExport", "model:AuditLog", "writes-model")).toBe(true);
  });
  it("follows the transaction callback parameter", () => {
    const edge = graph.edges.find((e) => e.from === "lib/orders.ts#recordInTransaction" && e.to === "model:AuditLog");
    expect(edge?.detail).toBe("update");
  });
  it("ignores strings, comments and template text that look like queries", () => {
    expect(graph.edges.some((e) => e.to === "model:NeverQueried")).toBe(false);
  });
  it("does not confuse a shadowing local variable with the client", () => {
    expect(graph.edges.some((e) => e.from === "lib/orders.ts#shadowed" && e.to.startsWith("model:"))).toBe(false);
  });
  it("records computed model access as unknown instead of guessing", () => {
    expect(graph.unknowns.some((u) => u.owner === "lib/orders.ts#dynamicModel" && u.reason === "dynamic-model-access")).toBe(true);
  });
  it("records raw SQL as proven SQL with unknown tables", () => {
    expect(has("app/api/ghost/route.ts#GET", "database:raw", "raw-sql")).toBe(true);
    expect(flow("GET /api/ghost").touches.models).toEqual([]);
    expect(flow("GET /api/ghost").databaseFreeConfirmed).toBe(false);
  });
});

describe("symbol-level precision", () => {
  it("does not attribute another export's query to a caller of the same file", () => {
    const shop = flow("/shop");
    expect(shop.touches.models).toEqual([{ name: "Order", ops: ["findMany"] }]);
  });
  it("resolves a named import through a barrel without pulling its siblings", () => {
    expect(has("app/shop/page.tsx#ShopPage", "components/barrel/OrderList.tsx#OrderList", "renders")).toBe(true);
    expect(graph.edges.some((e) => e.from === "app/shop/page.tsx#ShopPage" && e.to.includes("Unused"))).toBe(false);
  });
  it("makes no link for a type-only import, but still counts the file as referenced", () => {
    expect(graph.edges.some((e) => e.to.startsWith("lib/types-only.ts"))).toBe(false);
    expect(importGraph.get("lib/orders.ts")?.has("lib/types-only.ts")).toBe(true);
    expect(graph.files.find((f) => f.path === "lib/types-only.ts")?.reach).toBe("referenced");
  });
});

describe("flows", () => {
  it("traces an API route through validation and an outside service, with no invented database", () => {
    const orders = flow("POST /api/orders");
    expect(orders.touches.services).toEqual(["Resend"]);
    expect(orders.touches.models).toEqual([]);
    expect(orders.databaseFreeConfirmed).toBe(true);
    expect(orders.steps.map((s) => s.id)).toEqual(expect.arrayContaining(["validation:zod", "service:Resend", "lib/mail.ts#send"]));
    expect(orders.envVars).toEqual(["MAIL_TOKEN"]);
  });
  it("lists steps in the order the code reaches them", () => {
    const ids = flow("POST /api/orders").steps.map((s) => s.id);
    expect(ids[0]).toBe("app/api/orders/route.ts#POST");
    expect(ids.indexOf("lib/schema.ts#orderSchema")).toBeLessThan(ids.indexOf("lib/mail.ts#send"));
  });
  it("reports an API called without an SDK by its host", () => {
    expect(flow("/old").touches.externalHosts).toEqual(["api.example.com"]);
  });
  it("gives every link in a flow a file and a line", () => {
    for (const f of graph.flows) for (const link of f.links) {
      expect(link.evidence.file).toBeTruthy();
      expect(link.evidence.line).toBeGreaterThan(0);
    }
  });
  it("never confirms a database-free path when part of it is unknown", () => {
    const old = flow("/old");
    expect(old.unknowns.length).toBeGreaterThan(0);
    expect(old.databaseFreeConfirmed).toBe(false);
  });
});

describe("callers and links", () => {
  it("proves a literal fetch and a literal link", () => {
    expect(has("app/(legacy)/old/page.tsx#OldPage", "route:/api/orders", "fetches-route")).toBe(true);
    expect(has("components/barrel/OrderList.tsx#OrderList", "route:/shop", "links-to-route")).toBe(true);
  });
  it("treats a template URL with a named path as possible, never proven", () => {
    expect(has("scripts/smoke.mjs#<module>", "route:/api/ghost", "fetches-route", "unknown")).toBe(true);
    expect(has("scripts/smoke.mjs#<module>", "route:/api/ghost", "fetches-route", "proven")).toBe(false);
  });
  it("keeps a partly computed URL as possible, never proven", () => {
    expect(has("app/(legacy)/old/page.tsx#OldPage", "route:/api/ghost", "fetches-route", "unknown")).toBe(true);
    expect(has("app/(legacy)/old/page.tsx#OldPage", "route:/api/ghost", "fetches-route", "proven")).toBe(false);
  });
  it("makes no claim for a fully computed URL", () => {
    expect(graph.unknowns.some((u) => u.reason === "dynamic-url" && u.file === "scripts/smoke.mjs" && u.detail === "**")).toBe(true);
    expect(graph.edges.filter((e) => e.from === "scripts/smoke.mjs#<module>" && e.kind === "fetches-route" && e.evidence.line === 3)).toEqual([]);
  });
  it("keeps only the host of an outside URL, dropping query strings", () => {
    expect(has("app/(legacy)/old/page.tsx#OldPage", "external:api.example.com", "fetches-external")).toBe(true);
    expect(JSON.stringify(graph)).not.toContain("token=secret");
  });
  it("records a plain string that equals a route as possible only", () => {
    expect(has("lib/copy.ts#NAV", "route:/api/ghost", "fetches-route", "unknown")).toBe(true);
  });
  it("reports an API route with no proven caller, without calling it dead", () => {
    const ghost = graph.facts.apiRoutesWithoutCaller.find((r) => r.route === "/api/ghost");
    expect(ghost?.possibleCallers.length).toBeGreaterThan(0);
    expect(graph.facts.apiRoutesWithoutCaller.some((r) => r.route === "/api/orders")).toBe(false);
  });
});

describe("imports", () => {
  it("records a dynamic import with a literal path and flags a computed one", () => {
    expect(has("app/(legacy)/old/page.tsx#OldPage", "lib/lazy-target.ts#lazy", "dynamic-import")).toBe(true);
    expect(graph.unknowns.some((u) => u.reason === "dynamic-import" && u.file === "app/(legacy)/old/page.tsx")).toBe(true);
  });
  it("resolves to the JavaScript file that runs, not its .d.ts neighbour", () => {
    expect(importGraph.get("lib/uses-js.ts")?.has("lib/js-impl.js")).toBe(true);
    expect(graph.unknowns.some((u) => u.detail === "@/lib/js-impl")).toBe(false);
  });
  it("follows CommonJS require in JavaScript files", () => {
    expect(importGraph.get("scripts/cjs-user.js")?.has("scripts/cjs-lib.js")).toBe(true);
  });
  it("reports a broken internal import as unknown", () => {
    expect(graph.unknowns.some((u) => u.reason === "unresolved-import" && u.detail === "./does-not-exist")).toBe(true);
  });
});

describe("facts", () => {
  it("separates models the app reaches from models only tooling uses", () => {
    const names = graph.facts.modelsNotUsedByApp.map((m) => m.model).sort();
    expect(names).toEqual(["AuditLog", "NeverQueried", "SeedOnly"]);
    expect(graph.facts.modelsNotUsedByApp.find((m) => m.model === "SeedOnly")?.usedBy).toEqual(["prisma/seed.ts"]);
  });
  it("counts a barrel as reachable even though links skip over it", () => {
    expect(graph.files.find((f) => f.path === "components/barrel/index.ts")?.reach).toBe("reachable");
  });
  it("treats a route path passed as a component prop as a possible link", () => {
    expect(has("components/barrel/OrderList.tsx#Back", "route:/shop", "links-to-route", "unknown")).toBe(true);
  });
  it("marks files by reach without calling them dead", () => {
    const reach = (path: string) => graph.files.find((f) => f.path === path)?.reach;
    expect(reach("lib/orphan.ts")).toBe("none");
    expect(reach("lib/orders.ts")).toBe("reachable");
    expect(reach("app/shop/page.tsx")).toBe("entry");
    expect(reach("scripts/smoke.mjs")).toBe("not-applicable");
  });
});

describe("routes", () => {
  it("strips route groups from URLs and keeps them as a label", () => {
    const old = graph.routes.find((r) => r.url === "/old");
    expect(old?.groups).toEqual(["legacy"]);
    expect(urlFromSegments(["(main)", "[locale]"]).url).toBe("/[locale]");
    expect(urlFromSegments(["@modal", "x"]).supported).toBe(false);
  });
  it("matches dynamic segments", () => {
    expect(routeMatcher("/blog/[slug]").test("/blog/hello")).toBe(true);
    expect(routeMatcher("/blog/[slug]").test("/blog")).toBe(false);
    expect(routeMatcher("/docs/[...all]").test("/docs/a/b")).toBe(true);
  });
  it("groups a generic-folder file with its feature and leaves unmatched files visible", () => {
    const contact = graph.modules.find((m) => m.id === "module:orders");
    expect(contact?.files).toEqual(expect.arrayContaining(["app/api/orders/route.ts", "lib/orders.ts"]));
  });
});

describe("safety", () => {
  it("never reads or embeds a committed .env file", () => {
    expect(graph.files.some((f) => f.path.includes(".env"))).toBe(false);
    expect(JSON.stringify(graph)).not.toContain("do-not-read-me");
  });
  it("stores names of environment variables, never values", () => {
    expect(graph.edges.some((e) => e.to === "env:MAIL_TOKEN")).toBe(true);
  });
  it("cannot be escaped from inside a script tag", () => {
    const json = safeJson({ path: "</script><script>alert(1)</script>" });
    expect(json).not.toContain("</script");
    expect(JSON.parse(json).path).toContain("</script>");
  });
  it("renders a page whose policy forbids all network access", () => {
    const html = renderHtml(graph, emptyExplanations("en"), { script: "void 0", style: "" });
    expect(html).toContain(CONTENT_SECURITY_POLICY);
    expect(CONTENT_SECURITY_POLICY).toContain("connect-src 'none'");
    expect(html).not.toMatch(/<script[^>]+src=/);
  });
  it("strips credentials from a remote URL", () => {
    expect(normaliseRemote("https://user:tok123@github.com/a/b.git")).toBe("https://github.com/a/b");
    expect(normaliseRemote("git@github.com:a/b.git")).toBe("https://github.com/a/b");
    expect(normaliseRemote("https://gitlab.internal/a/b.git")).toBeNull();
  });
});

describe("explanations", () => {
  const path = "lib/mail.ts";
  const hash = graph.files.find((f) => f.path === path)?.hash as string;
  const base = () => ({ ...emptyExplanations("en"), files: { [path]: { hash, summary: "Sends email through Resend." } } });

  it("accepts text tied to the current file hash and lists only what is missing", () => {
    const report = validateExplanations(graph, base());
    expect(report.errors).toEqual([]);
    expect(report.clean.files[path]?.summary).toBe("Sends email through Resend.");
    expect(buildTodo(graph, report.clean).files.some((f) => f.path === path)).toBe(false);
  });
  it("drops text written against an older version of the file", () => {
    const report = validateExplanations(graph, { ...base(), files: { [path]: { hash: "old", summary: "Old" } } });
    expect(report.stale).toEqual([path]);
    expect(report.clean.files[path]).toBeUndefined();
  });
  it("drops text about files that are not in the scan, without blocking the rest", () => {
    const report = validateExplanations(graph, { ...base(), files: { "lib/made-up.ts": { hash: "x", summary: "Invented" } } });
    expect(report.errors).toEqual([]);
    expect(report.notInScan).toEqual(["lib/made-up.ts"]);
    expect(report.clean.files["lib/made-up.ts"]).toBeUndefined();
  });
  it("drops the text of a request when a guard around it changes", () => {
    const { graph: nest } = scanProject(join(import.meta.dirname, "fixtures/nest-app"));
    const flow = nest.flows.find((item) => item.around.some((around) => !item.steps.some((step) => step.file === around.file)));
    const guard = flow?.around.find((around) => !flow.steps.some((step) => step.file === around.file))?.file;
    const listed = buildTodo(nest, emptyExplanations("en")).flows.find((item) => item.id === flow?.id);
    const text = { ...emptyExplanations("en"), flows: { [listed?.id as string]: { hash: listed?.hash as string, summary: "Lists things." } } };
    expect(validateExplanations(nest, text).stale).toEqual([]);
    const changed = { ...nest, files: nest.files.map((file) => (file.path === guard ? { ...file, hash: "changed" } : file)) };
    expect(validateExplanations(changed, text).stale).toEqual([flow?.id]);
  });
  it("drops the overview when a route appears, and not when a file changes", () => {
    const { overviewHash } = buildTodo(graph, emptyExplanations("en"));
    const text = { ...base(), overview: "A small shop.", overviewHash };
    const edited = { ...graph, files: graph.files.map((file) => (file.path === path ? file : { ...file, hash: "changed" })) };
    expect(validateExplanations(edited, text).clean.overview).toBe("A small shop.");
    expect(buildTodo(graph, validateExplanations(graph, text).clean).overview).toBe(false);
    const grown = { ...graph, routes: [...graph.routes, { ...graph.routes[0], url: "/new" } as (typeof graph.routes)[number]] };
    expect(validateExplanations(grown, text).stale).toEqual(["overview"]);
    expect(validateExplanations(grown, text).clean.overview).toBeUndefined();
  });
  it("keeps an overview written before it had a hash, and asks to check it", () => {
    const { clean } = validateExplanations(graph, { ...base(), overview: "A small shop." });
    expect(clean.overview).toBe("A small shop.");
    expect(buildTodo(graph, clean).overview).toBe(true);
  });
  it("rejects text that looks like a credential", () => {
    const report = validateExplanations(graph, { ...base(), overview: "Uses key sk_live_abcdefghijkl1234" });
    expect(report.errors[0]).toContain("credential");
  });
});

describe("read-only guarantee", () => {
  const dirs: string[] = [];
  afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
  it("does not write into the scanned project and never runs its code", () => {
    const dir = mkdtempSync(join(tmpdir(), "wiredmap-"));
    dirs.push(dir);
    const marker = join(dir, "executed");
    writeFileSync(join(dir, "evil.ts"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "x");\nexport const a = 1;\n`);
    const before = readFileSync(join(dir, "evil.ts"), "utf8");
    scanProject(dir);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(join(dir, "evil.ts"), "utf8")).toBe(before);
  });
});
