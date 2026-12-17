import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { scanProject } from "../src/scan/index";
import { parsePython, stringValue } from "../src/scan/pythonTree";

const { graph, importGraph } = scanProject(join(import.meta.dirname, "fixtures/fastapi-app"));
const flow = (id: string) => {
  const found = graph.flows.find((item) => item.id === id);
  if (!found) throw new Error(`no flow ${id}, only ${graph.flows.map((item) => item.id).join(", ")}`);
  return found;
};
const tables = (id: string) => flow(id).touches.models;

const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function scanFiles(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "wiredmap-"));
  dirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return scanProject(dir).graph;
}

describe("FastAPI routes", () => {
  it("builds each address through nested routers, loops and settings", () => {
    expect(graph.flows.map((item) => item.id).sort()).toEqual([
      "DELETE /api/v1/extra/added",
      "GET /api/v1/extra/both",
      "GET /api/v1/extra/forecast/{city}",
      "GET /api/v1/items",
      "GET /api/v1/items/label/text",
      "GET /health",
      "GET /lonely",
      "POST /api/v1/extra/both",
      "POST /api/v1/items",
      "PUT /api/v1/items/{item_id}",
    ]);
  });
  it("says what it could not settle about addresses", () => {
    expect(graph.routes.find((route) => route.url === "/lonely")?.prefixUnknown).toBe(true);
    expect(graph.project.limits.some((limit) => limit.includes("Settings.api_prefix"))).toBe(true);
    expect(graph.project.limits.some((limit) => limit.startsWith("1 Python route(s) with an address computed"))).toBe(true);
  });
  it("links a request in TypeScript to a route in Python", () => {
    expect(flow("POST /api/v1/items").callers).toEqual([{ file: "web/api.ts", line: 1 }]);
  });
});

describe("Python links", () => {
  it("follows Depends, aliases and an untyped session down to the table", () => {
    expect(tables("GET /api/v1/items")).toEqual([{ name: "Item", ops: ["select"] }]);
    expect(tables("POST /api/v1/items")).toEqual([{ name: "Item", ops: ["add"] }]);
    expect(flow("POST /api/v1/items").unknowns).toEqual([]);
  });
  it("notes a commit whose table it cannot name", () => {
    expect(tables("PUT /api/v1/items/{item_id}")).toEqual([{ name: "Item", ops: ["get"] }]);
    expect(flow("PUT /api/v1/items/{item_id}").unknowns.map((note) => note.reason)).toEqual(["dynamic-model-access"]);
  });
  it("shows what router dependencies reach, apart from the handler", () => {
    const added = flow("DELETE /api/v1/extra/added");
    expect(added.touches.models).toEqual([]);
    expect(added.around.find((item) => item.label.startsWith("router dependencies"))?.models).toEqual(["Owner"]);
    expect(added.databaseFreeConfirmed).toBe(false);
  });
  it("is not fooled by a string, a set or a module named like the standard library", () => {
    expect(flow("GET /api/v1/items/label/text").databaseFreeConfirmed).toBe(true);
    expect(importGraph.get("backend/app/logging.py")?.size).toBe(0);
  });
  it("keeps the code that builds the app out of every request", () => {
    expect(flow("GET /health").databaseFreeConfirmed).toBe(true);
    expect(flow("GET /health").envVars).toEqual([]);
  });
  it("keeps the host of an outside request and the names of settings, never values", () => {
    const forecast = flow("GET /api/v1/extra/forecast/{city}");
    expect(forecast.touches.externalHosts).toEqual(["api.weather.example.com"]);
    expect(forecast.envVars).toEqual(["MAIL_KEY"]);
    expect(JSON.stringify(graph)).not.toContain("do-not-read-me");
    expect(JSON.stringify(graph)).not.toContain("key=secret");
  });
  it("lists the table nothing reaches, and ignores the copy in a migration", () => {
    expect(graph.facts.modelsNotUsedByApp.map((item) => item.model)).toEqual(["Unused"]);
    expect(graph.models.map((model) => model.name)).toEqual(["Item", "Owner", "Unused"]);
  });
  it("follows SQLModel and an injected service class", () => {
    const found = scanFiles({
      "main.py": [
        "from typing import Annotated",
        "from fastapi import Depends, FastAPI",
        "from sqlmodel import Field, Session, SQLModel, create_engine, select",
        "engine = create_engine('sqlite://')",
        "class UserBase(SQLModel):",
        "    name: str",
        "class User(UserBase, table=True):",
        "    id: int = Field(primary_key=True)",
        "def get_session():",
        "    with Session(engine) as session:",
        "        yield session",
        "class Users:",
        "    def __init__(self, session: Annotated[Session, Depends(get_session)]):",
        "        self.session = session",
        "    def first(self):",
        "        return self.session.exec(select(User)).first()",
        "    def remove(self):",
        "        self.session.delete(self.first())",
        "    @staticmethod",
        "    def ping():",
        "        return 'pong'",
        "app = FastAPI()",
        "@app.get('/first')",
        "def first(users: Annotated[Users, Depends()]):",
        "    return users.first()",
        "@app.delete('/first')",
        "def remove(users: Users = Depends(Users)):",
        "    users.remove()",
        "@app.get('/ping')",
        "def ping():",
        "    return Users.ping()",
      ].join("\n"),
    });
    const ops = (id: string) => found.flows.find((item) => item.id === id)?.touches.models;
    expect(ops("GET /first")).toEqual([{ name: "User", ops: ["select"] }]);
    expect(ops("DELETE /first")).toEqual([{ name: "User", ops: ["delete", "select"] }]);
    expect(found.flows.find((item) => item.id === "GET /ping")?.databaseFreeConfirmed).toBe(true);
  });
  it("does not take a method of a shared object for all of them, and still follows what built it", () => {
    const found = scanFiles({
      "requirements.txt": "fastapi\nsqlmodel\nstripe\n",
      "models.py": "from sqlmodel import Field, SQLModel\nclass User(SQLModel, table=True):\n    id: int = Field(primary_key=True)\n",
      "crud.py": [
        "import stripe",
        "from sqlmodel import Session, select",
        "from models import User",
        "class Users:",
        "    def __init__(self, model, client):",
        "        self.client = client",
        "    def first(self, db: Session):",
        "        return db.exec(select(User)).first()",
        "    def create(self, db: Session):",
        "        db.add(User())",
        "users = Users(User, stripe.StripeClient('x'))",
      ].join("\n"),
      "main.py": [
        "from fastapi import FastAPI",
        "from crud import users",
        "app = FastAPI()",
        "@app.get('/first')",
        "def first(db):",
        "    return users.first(db)",
        "@app.post('/any')",
        "def any(run):",
        "    return run(users)",
      ].join("\n"),
    });
    const touches = (id: string) => found.flows.find((item) => item.id === id)?.touches;
    expect(touches("GET /first")?.models).toEqual([{ name: "User", ops: ["select"] }]);
    expect(touches("GET /first")?.services).toContain("Stripe");
    // Handed over as a whole, the object can have any of its methods called.
    expect(touches("POST /any")?.models).toEqual([{ name: "User", ops: ["add", "select"] }]);
  });
  it("reads new syntax, and says so when it cannot read a file", () => {
    expect(parsePython("try:\n    pass\nexcept A, B:\n    pass\ntype X = int\ndef f[T](a: T) -> T: ...\n").hasErrors).toBe(false);
    const broken = scanFiles({ "main.py": "from fastapi import FastAPI\napp = FastAPI()\n@app.get('/x')\ndef x():\n    return (1\n" });
    expect(broken.unknowns.some((note) => note.reason === "unreadable-code")).toBe(true);
  });
  it("reads a string split over several literals, and never an f-string", () => {
    const value = (text: string) => stringValue(parsePython(text).top.firstChild?.firstChild as never, text);
    expect(value('"/a" "/b"')).toBe("/a/b");
    expect(value('f"/{x}"')).toBeNull();
  });
});
