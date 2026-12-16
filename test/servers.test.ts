import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compareSpecificity, routeMatcher } from "../src/scan/next";
import { scanProject } from "../src/scan/index";
import type { Graph } from "../src/types";

const scan = (name: string) => scanProject(join(import.meta.dirname, "fixtures", name)).graph;
const reader = (graph: Graph) => (id: string) => {
  const found = graph.flows.find((item) => item.id === id);
  if (!found) throw new Error(`no flow ${id}, only ${graph.flows.map((item) => item.id).join(", ")}`);
  return found;
};

describe("Express", () => {
  const graph = scan("express-app");
  const flow = reader(graph);

  it("builds each address from the routers it is mounted on", () => {
    expect(graph.flows.map((item) => item.id).sort()).toEqual(["GET /account/open", "GET /account/profile", "GET /admin/ping", "GET /health", "GET /lonely", "GET /reports/count", "GET /reports/rows", "GET /reports/whole", "GET /users", "GET /users/:id/label", "POST /users"]);
  });
  it("traces CommonJS modules export by export, through a barrel", () => {
    expect(flow("GET /users").touches.models).toEqual([{ name: "User", ops: ["find"] }]);
    expect(flow("POST /users").touches.models).toEqual([{ name: "User", ops: ["create"] }]);
    expect(flow("GET /users/:id/label").databaseFreeConfirmed).toBe(true);
  });
  it("reads one function of an exported object without the others", () => {
    expect(flow("GET /admin/ping").databaseFreeConfirmed).toBe(true);
  });
  it("counts a middleware only for the routes registered after it", () => {
    expect(flow("GET /account/open").around.map((item) => item.label)).toEqual(["use helmet"]);
    expect(flow("GET /account/profile").around.find((item) => item.label === "use load")?.services).toEqual(["PostgreSQL (pg)"]);
    expect(flow("GET /account/profile").databaseFreeConfirmed).toBe(false);
  });
  it("keeps startup code and error handlers out of every request", () => {
    expect(flow("GET /health").databaseFreeConfirmed).toBe(true);
    expect(flow("GET /health").touches.services).toEqual([]);
  });
  it("says when an address is incomplete or could not be read", () => {
    expect(graph.routes.find((route) => route.url === "/lonely")?.prefixUnknown).toBe(true);
    expect(graph.project.limits.some((limit) => limit.startsWith("1 route(s) with an address computed at runtime"))).toBe(true);
  });
  it("reads one method of a class built in place or in a local variable", () => {
    expect(flow("GET /reports/count").touches.services).toEqual([]);
    expect(flow("GET /reports/count").databaseFreeConfirmed).toBe(true);
    expect(flow("GET /reports/rows").touches.services).toEqual(["PostgreSQL (pg)"]);
    expect(flow("GET /reports/whole").touches.services).toEqual(["PostgreSQL (pg)"]);
  });
  it("does not take app.get(name) for a route", () => {
    expect(graph.routes.some((route) => route.url === "/name")).toBe(false);
  });
  it("does not list every route of a backend as having no caller", () => {
    expect(graph.facts.apiRoutesWithoutCaller).toEqual([]);
  });
});

describe("NestJS", () => {
  const graph = scan("nest-app");
  const flow = reader(graph);

  it("builds each address from the prefix, the version, the controller and the method", () => {
    expect(graph.flows.map((item) => item.id).sort()).toEqual(["GET /api/v2/cats", "GET /api/v2/cats/:id/name", "GET /api/v2/cats/:id/title", "GET /api/v2/cats/time", "GET /health", "POST /api/v2/cats/log"]);
  });
  it("follows an injected service method by method", () => {
    expect(flow("POST /api/v2/cats/log").touches.models).toEqual([{ name: "Log", ops: ["create"] }]);
    expect(flow("GET /api/v2/cats/:id/name").touches.models).toEqual([]);
    expect(flow("GET /api/v2/cats/:id/name").unknowns).toEqual([]);
  });
  it("follows a class that a module provides for an abstract one, down to a TypeORM table", () => {
    expect(flow("GET /api/v2/cats").touches.models).toEqual([{ name: "Cat", ops: ["find"] }]);
    expect(graph.models.find((model) => model.name === "Cat")?.table).toBe("cats");
  });
  it("notes an injected interface that nothing provides", () => {
    expect(flow("GET /api/v2/cats/time").unknowns.map((note) => note.reason)).toEqual(["injected-dependency"]);
  });
  it("shows what guards reach, and runs a middleware only where it is applied", () => {
    expect(flow("GET /api/v2/cats").around.map((item) => item.models)).toEqual([["Log"]]);
    expect(flow("POST /api/v2/cats/log").around).toHaveLength(2);
    expect(flow("GET /health").databaseFreeConfirmed).toBe(true);
  });
  it("lists only the table nothing reaches", () => {
    expect(graph.facts.modelsNotUsedByApp.map((item) => item.model)).toEqual(["Unused"]);
  });
});

it("matches the address styles of every framework", () => {
  for (const url of ["/users/[id]", "/users/:id", "/users/{id}"]) {
    expect(routeMatcher(url).test("/users/7")).toBe(true);
    expect(routeMatcher(url).test("/users/7/posts")).toBe(false);
  }
  expect(routeMatcher("/files/{path:path}").test("/files/a/b")).toBe(true);
  expect(["/a/:id", "/a/*", "/a/new"].sort(compareSpecificity)).toEqual(["/a/new", "/a/:id", "/a/*"]);
});
