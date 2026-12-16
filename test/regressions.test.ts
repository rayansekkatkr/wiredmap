import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { scanProject } from "../src/scan/index";
import type { Graph } from "../src/types";

/** Patterns found in projects by other authors that version 0.3.0 read wrongly. */

const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function scanFiles(files: Record<string, string | string[]>): Graph {
  const dir = mkdtempSync(join(tmpdir(), "wiredmap-"));
  dirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), Array.isArray(text) ? text.join("\n") : text);
  }
  return scanProject(dir).graph;
}
const flowOf = (graph: Graph, id: string) => {
  const found = graph.flows.find((item) => item.id === id);
  if (!found) throw new Error(`no flow ${id}, only ${graph.flows.map((item) => item.id).join(", ")}`);
  return found;
};
const addresses = (graph: Graph) => graph.flows.map((item) => item.id).sort();

describe("a database kept on the app or the request", () => {
  const python = scanFiles({
    "main.py": [
      "from fastapi import FastAPI, Request",
      "from pymongo import MongoClient",
      "HELD = {}",
      "app = FastAPI()",
      "@app.on_event('startup')",
      "def start():",
      "    app.client = MongoClient('x')",
      "    app.database = app.client['shop']",
      "    app.state.db = app.client['shop']",
      "    app.state.other = HELD['other']",
      "    app.state.name = 'shop'",
      "@app.get('/attribute')",
      "def attribute(request: Request):",
      "    return request.app.database['books'].find_one({})",
      "@app.get('/state')",
      "def state(request: Request):",
      "    db = request.app.state.db",
      "    return db.books.find_one({})",
      "@app.get('/unsettled')",
      "def unsettled(request: Request):",
      "    return request.app.state.other.load()",
      "@app.get('/plain')",
      "def plain(request: Request):",
      "    return request.app.state.name",
    ],
  });
  it("links FastAPI routes to it", () => {
    expect(flowOf(python, "GET /attribute").touches.services).toEqual(["MongoDB"]);
    expect(flowOf(python, "GET /state").touches.services).toEqual(["MongoDB"]);
  });
  it("claims nothing when what FastAPI holds is not settled", () => {
    expect(flowOf(python, "GET /unsettled").databaseFreeConfirmed).toBe(false);
    expect(flowOf(python, "GET /unsettled").unknowns.map((note) => note.reason)).toEqual(["shared-state"]);
    expect(flowOf(python, "GET /plain").databaseFreeConfirmed).toBe(true);
  });

  const express = scanFiles({
    "package.json": '{"dependencies":{"express":"4","mongodb":"6","pg":"8"}}',
    "app.js": [
      "const express = require('express');",
      "const { MongoClient } = require('mongodb');",
      "const { Pool } = require('pg');",
      "const app = express();",
      "const client = new MongoClient('x');",
      "app.locals.db = client.db('shop');",
      "app.locals.title = 'Shop';",
      "app.set('pool', new Pool());",
      "app.get('/locals', async (req, res) => res.json(await req.app.locals.db.collection('books').findOne({})));",
      "app.get('/pattern', async (req, res) => { const { db } = req.app.locals; res.json(await db.collection('books').findOne({})); });",
      "app.get('/setting', async (req, res) => res.json(await req.app.get('pool').query('select 1')));",
      "app.get('/request', async (req, res) => res.json(await req.db.collection('books').findOne({})));",
      "app.get('/response', async (req, res) => res.json(await res.locals.repo.list()));",
      "app.get('/plain', (req, res) => res.json({ title: req.app.locals.title, id: req.query.id, user: req.user }));",
    ],
  });
  it("links Express routes to it", () => {
    expect(flowOf(express, "GET /locals").touches.services).toEqual(["MongoDB"]);
    expect(flowOf(express, "GET /pattern").touches.services).toEqual(["MongoDB"]);
    expect(flowOf(express, "GET /setting").touches.services).toEqual(["PostgreSQL (pg)"]);
  });
  it("claims nothing when what Express holds is not settled", () => {
    for (const id of ["GET /request", "GET /response"]) {
      expect(flowOf(express, id).databaseFreeConfirmed).toBe(false);
      expect(flowOf(express, id).unknowns.map((note) => note.reason)).toContain("shared-state");
    }
    expect(flowOf(express, "GET /plain").databaseFreeConfirmed).toBe(true);
  });
});

describe("a query on something the caller decides", () => {
  it("is noted in Python and in TypeScript", () => {
    const python = scanFiles({ "main.py": ["from fastapi import FastAPI", "from vendor import provide", "app = FastAPI()", "@app.get('/x')", "def x(db=provide()):", "    return db.books.find_one({})"] });
    expect(flowOf(python, "GET /x").databaseFreeConfirmed).toBe(false);
    const typescript = scanFiles({
      "package.json": '{"dependencies":{"express":"4","mongodb":"6"}}',
      "app.ts": [
        "import express from 'express';",
        "import type { Db } from 'mongodb';",
        "const app = express();",
        "const load = (db) => db.collection('books').findOne({});",
        "const typed = (db: Db) => db.collection('books').find({});",
        "app.get('/untyped', (req, res) => res.json(load(globalThis.db)));",
        "app.get('/typed', (req, res) => res.json(typed(globalThis.db)));",
      ],
    });
    expect(flowOf(typescript, "GET /untyped").databaseFreeConfirmed).toBe(false);
    expect(flowOf(typescript, "GET /typed").touches.services).toEqual(["MongoDB"]);
  });
});

describe("a file that is not valid code", () => {
  const graph = scanFiles({
    "package.json": '{"dependencies":{"express":"4"}}',
    "app.js": "const app = require('express')();\napp.get('/ok', (req, res) => res.send('ok'));\n",
    "template/client.ts": "import { {% for name in names %} } from {{ module }};\nexport * from {{ other }};\n",
  });
  it("does not stop the scan, and is noted", () => {
    expect(addresses(graph)).toEqual(["GET /ok"]);
    expect(graph.unknowns.filter((note) => note.reason === "unreadable-code").map((note) => note.file)).toEqual(["template/client.ts"]);
  });
  it("keeps its own routes from being called free of a database", () => {
    const broken = scanFiles({ "main.py": "from fastapi import FastAPI\napp = FastAPI()\n@app.get('/x')\ndef x():\n    return 1\ndef y():\n    return (1\n" });
    expect(flowOf(broken, "GET /x").databaseFreeConfirmed).toBe(false);
  });
});

describe("addresses whose start is unknown", () => {
  const graph = scanFiles({
    "app/__init__.py": "",
    "app/users.py": ["from fastapi import APIRouter", "router = APIRouter()", "@router.get('/{id}')", "def user(id: int):", "    return id"],
    "app/orders.py": ["from fastapi import APIRouter", "router = APIRouter()", "@router.get('/{id}')", "def order(id: int):", "    return id", "@router.delete('/{id}')", "def remove(id: int):", "    return id"],
    "web/call.ts": "export const load = () => fetch('/7');\n",
  });
  it("keeps two routes apart when only what is left of them reads the same", () => {
    expect(graph.routes.map((route) => [route.url, route.file, route.methods])).toEqual([
      ["/{id}", "app/orders.py", ["GET", "DELETE"]],
      ["/{id}", "app/users.py", ["GET"]],
    ]);
    expect(new Set(graph.routes.map((route) => route.id)).size).toBe(2);
    expect(new Set(graph.flows.map((flow) => flow.id)).size).toBe(3);
  });
  it("does not prove that a request reaches one", () => {
    expect(graph.edges.filter((edge) => edge.kind === "fetches-route" && edge.state === "proven")).toEqual([]);
  });
});

describe("routers FastAPI projects build themselves", () => {
  it("recognises a class made by a function, a subclass and another name", () => {
    const graph = scanFiles({
      "routing.py": [
        "from fastapi import APIRouter as Base",
        "def make(route_class):",
        "    class Custom(Base):",
        "        def __init__(self, **kwargs):",
        "            super().__init__(route_class=route_class, **kwargs)",
        "    return Custom",
        "Made = make(object)",
        "class Own(Made):",
        "    pass",
        "Other = Own",
      ],
      "main.py": ["from fastapi import FastAPI", "from routing import Made, Other", "app = FastAPI()", "a = Made(prefix='/a')", "b = Other(prefix='/b')", "@a.get('/x')", "def ax():", "    return 1", "@b.get('/x')", "def bx():", "    return 1", "app.include_router(a)", "app.include_router(b)"],
    });
    expect(addresses(graph)).toEqual(["GET /a/x", "GET /b/x"]);
    expect(graph.routes.some((route) => route.prefixUnknown)).toBe(false);
  });
  it("says so when it cannot tell what a route is registered on", () => {
    const graph = scanFiles({ "main.py": ["import fastapi", "from vendor import router", "@router.get('/x')", "def x():", "    return 1"] });
    expect(graph.routes).toEqual([]);
    expect(graph.project.limits.some((limit) => limit.startsWith("1 Python function(s) look like routes"))).toBe(true);
  });
  it("reads routers and prefixes from a list of objects or pairs", () => {
    const graph = scanFiles({
      "settings.py": ["from pydantic import Field", "from pydantic_settings import BaseSettings", "from decouple import config", "class Settings(BaseSettings):", "    PREFIX: str = Field(default=config('API_PREFIX', default='/api'))", "settings = Settings()"],
      "main.py": [
        "from dataclasses import dataclass",
        "from fastapi import APIRouter, FastAPI",
        "from settings import settings",
        "@dataclass",
        "class Mount:",
        "    router: APIRouter",
        "    prefix: str = '/default'",
        "a, b, c = APIRouter(), APIRouter(), APIRouter()",
        "users = APIRouter()",
        "orders = APIRouter()",
        "pairs = APIRouter()",
        "@users.get('/me')",
        "def me():",
        "    return 1",
        "@orders.get('/all')",
        "def all_orders():",
        "    return 1",
        "@pairs.get('/one')",
        "def one():",
        "    return 1",
        "MOUNTS = (Mount(users, '/users'), Mount(router=orders))",
        "app = FastAPI()",
        "for mount in MOUNTS:",
        "    app.include_router(mount.router, prefix=mount.prefix)",
        "for router, prefix in [(pairs, '/pairs')]:",
        "    app.include_router(router, prefix=settings.PREFIX + prefix)",
      ],
    });
    expect(addresses(graph)).toEqual(["GET /api/pairs/one", "GET /default/all", "GET /users/me"]);
    expect(graph.project.limits.some((limit) => limit.includes("API_PREFIX"))).toBe(true);
  });
  it("reads routes declared inside an app factory, each on its own", () => {
    const graph = scanFiles({
      "main.py": ["import asyncpg", "from fastapi import FastAPI", "def create_app():", "    app = FastAPI()", "    @app.get('/health')", "    def health():", "        return 1", "    @app.get('/rows')", "    async def rows():", "        return await asyncpg.connect('x')", "    return app", "app = create_app()", "@app.get('/late')", "def late():", "    return 1"],
    });
    expect(addresses(graph)).toEqual(["GET /health", "GET /late", "GET /rows"]);
    expect(flowOf(graph, "GET /health").databaseFreeConfirmed).toBe(true);
    expect(flowOf(graph, "GET /rows").touches.services).toEqual(["PostgreSQL"]);
  });
  it("leaves out the apps that tests build", () => {
    const graph = scanFiles({
      "main.py": ["from fastapi import FastAPI", "app = FastAPI()", "@app.get('/real')", "def real():", "    return 1"],
      "tests/test_main.py": ["from fastapi import FastAPI", "app = FastAPI()", "@app.get('/fake')", "def fake():", "    return 1"],
      "package.json": '{"dependencies":{"express":"4"}}',
      "web/app.test.js": "const app = require('express')();\napp.get('/fake-too', (req, res) => res.send('x'));\n",
    });
    expect(addresses(graph)).toEqual(["GET /real"]);
  });
});

describe("tables", () => {
  const model = ["from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, Session", "from typing import NewType", "class Base(DeclarativeBase):", "    pass", "class Item(Base):", "    __tablename__ = 'items'", "    id: Mapped[int] = mapped_column(primary_key=True)", "Reader = NewType('Reader', Session)", "class Writer(Session):", "    pass"];
  it("are not reported as unreached when no route was found at all", () => {
    expect(scanFiles({ "models.py": model }).facts.modelsNotUsedByApp).toEqual([]);
  });
  it("are followed through a project's own names for a session", () => {
    const graph = scanFiles({
      "models.py": model,
      "main.py": ["from fastapi import FastAPI, Depends", "from models import Item, Reader, Writer", "app = FastAPI()", "class Items:", "    def __init__(self, session: Reader | Writer):", "        self.session = session", "    def save(self):", "        self.session.add(Item())", "def items() -> Items:", "    return Items(None)", "@app.post('/items')", "def create(store: Items = Depends(items)):", "    store.save()"],
    });
    expect(flowOf(graph, "POST /items").touches.models).toEqual([{ name: "Item", ops: ["add"] }]);
  });
});
