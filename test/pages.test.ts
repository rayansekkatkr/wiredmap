import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scanProject } from "../src/scan/index";

const { graph } = scanProject(join(import.meta.dirname, "fixtures/pages-app"));
const flow = (id: string) => {
  const found = graph.flows.find((item) => item.id === id);
  if (!found) throw new Error(`no flow ${id}, only ${graph.flows.map((item) => item.id).join(", ")}`);
  return found;
};

describe("Pages Router", () => {
  it("turns files into addresses and leaves helpers out", () => {
    expect(graph.project.frameworks).toEqual(["next-pages-router"]);
    expect(graph.routes.map((route) => route.url).sort()).toEqual(["/", "/api/posts", "/api/posts/[id]", "/blog/[slug]"]);
  });
  it("traces what runs on the server before a page is shown", () => {
    expect(flow("/blog/[slug]").touches.services).toEqual(["PostgreSQL (pg)"]);
  });
  it("uses the method a handler checks, or says it answers several", () => {
    expect(flow("POST /api/posts").callers).toHaveLength(1);
    expect(graph.routes.find((route) => route.url === "/api/posts/[id]")?.methods).toEqual(["GET", "DELETE"]);
    expect(flow("ANY /api/posts/[id]").databaseFreeConfirmed).toBe(true);
  });
  it("counts _app as running around every page", () => {
    expect(flow("/").around.map((item) => item.file)).toEqual(["pages/_app.tsx"]);
  });
  it("links to a page", () => {
    expect(graph.edges.some((edge) => edge.to === "route:/blog/[slug]" && edge.state === "proven")).toBe(true);
  });
  it("does not read a pages folder as routes outside Next.js", () => {
    const dir = mkdtempSync(join(tmpdir(), "wiredmap-"));
    mkdirSync(join(dir, "src/pages"), { recursive: true });
    writeFileSync(join(dir, "src/pages/Home.tsx"), "export default function Home() { return null; }\n");
    expect(scanProject(dir).graph.routes).toEqual([]);
    rmSync(dir, { recursive: true });
  });
});
