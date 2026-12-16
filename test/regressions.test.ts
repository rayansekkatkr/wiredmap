import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { packGraph, unpackGraph } from "../src/pack";
import { scanProject } from "../src/scan/index";
import type { Graph } from "../src/types";

/** Patterns found in projects by other authors that an earlier version read wrongly. */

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

describe("a Prisma client that is not a simple constant", () => {
  const next = (files: Record<string, string | string[]>) =>
    scanFiles({
      "package.json": '{"dependencies":{"next":"15","@prisma/client":"6"}}',
      "prisma/schema.prisma": "model Post {\n  id Int @id\n}\n",
      ...files,
    });
  it("is followed when it is assigned inside an if", () => {
    const graph = next({
      "lib/db.ts": ["import { PrismaClient } from '@prisma/client';", "declare global { var cached: PrismaClient }", "let prisma: PrismaClient;", "if (process.env.NODE_ENV === 'production') {", "  prisma = new PrismaClient();", "} else {", "  if (!global.cached) global.cached = new PrismaClient();", "  prisma = global.cached;", "}", "export const db = prisma;"],
      "app/api/posts/route.ts": ["import { db } from '../../../lib/db';", "export async function GET() { return Response.json(await db.post.findMany()); }"],
    });
    expect(flowOf(graph, "GET /api/posts").touches.models).toEqual([{ name: "Post", ops: ["findMany"] }]);
  });
  it("is followed without a declared type, and on the global object", () => {
    const graph = next({
      "lib/db.ts": ["import { PrismaClient } from '@prisma/client';", "let client;", "client = new PrismaClient();", "globalThis.shared = new PrismaClient();", "export const db = client;"],
      "app/api/a/route.ts": ["import { db } from '../../../lib/db';", "export async function GET() { return Response.json(await db.post.count()); }"],
      "app/api/b/route.ts": "export async function GET() { return Response.json(await globalThis.shared.post.count()); }",
    });
    expect(flowOf(graph, "GET /api/a").touches.models).toEqual([{ name: "Post", ops: ["count"] }]);
    expect(flowOf(graph, "GET /api/b").touches.models).toEqual([{ name: "Post", ops: ["count"] }]);
  });
  it("gives a possible link when only the shape of the call says what it is", () => {
    const graph = next({ "app/api/c/route.ts": ["import { context } from 'vendor';", "export async function GET() { const ctx = make(); return Response.json(await ctx.store.post.create({})); }", "function make() { return context.read(); }"] });
    expect(flowOf(graph, "GET /api/c").databaseFreeConfirmed).toBe(false);
    expect(graph.edges.filter((edge) => edge.to === "model:Post").map((edge) => [edge.kind, edge.state])).toEqual([["writes-model", "unknown"]]);
  });
  it("does not loop on a method that returns itself", () => {
    const graph = next({
      "lib/repo.ts": ["export class Repo {", "  again() { return this.again(); }", "  other() { return this.again().other(); }", "}", "export const repo = new Repo();", "export const found = repo.again().other();"],
      "app/api/d/route.ts": ["import { found } from '../../../lib/repo';", "export async function GET() { return Response.json(found); }"],
    });
    expect(addresses(graph)).toEqual(["GET /api/d"]);
  });
});

describe("code registered somewhere else", () => {
  const graph = scanFiles({
    "package.json": '{"dependencies":{"express":"4","passport":"0.7","typedi":"0.10"}}',
    "app.js": [
      "const express = require('express');",
      "const passport = require('passport');",
      "const { Container } = require('typedi');",
      "const app = express();",
      "app.get('/login', passport.authenticate('local'), (req, res) => res.send('ok'));",
      "app.get('/me', async (req, res) => res.json(await Container.get('users').find()));",
      "app.get('/ping', (req, res) => res.send('pong'));",
    ],
  });
  it("is never called free of a database", () => {
    expect(flowOf(graph, "GET /login").databaseFreeConfirmed).toBe(false);
    expect(flowOf(graph, "GET /me").databaseFreeConfirmed).toBe(false);
    expect(flowOf(graph, "GET /ping").databaseFreeConfirmed).toBe(true);
  });
  it("counts when it runs around the route", () => {
    const around = scanFiles({ "package.json": '{"dependencies":{"express":"4","passport":"0.7"}}', "app.js": ["const app = require('express')();", "const passport = require('passport');", "app.use(passport.session());", "app.get('/x', (req, res) => res.send('x'));"] });
    expect(flowOf(around, "GET /x").databaseFreeConfirmed).toBe(false);
  });
});

describe("a connection opened after it is declared", () => {
  it("is linked in JavaScript", () => {
    const graph = scanFiles({
      "package.json": '{"dependencies":{"express":"4","mongodb":"6"}}',
      "db.js": ["const { MongoClient } = require('mongodb');", "let db;", "const state = {};", "async function connect() { const client = new MongoClient('x'); db = client.db('shop'); state.db = client.db('shop'); }", "const read = () => db;", "module.exports = { connect, read, state };"],
      "app.js": ["const { read, state } = require('./db');", "const app = require('express')();", "app.get('/read', async (req, res) => res.json(await read().collection('a').find().toArray()));", "app.get('/state', async (req, res) => res.json(await state.db.collection('a').find().toArray()));"],
    });
    expect(flowOf(graph, "GET /read").touches.services).toEqual(["MongoDB"]);
    expect(flowOf(graph, "GET /state").touches.services).toEqual(["MongoDB"]);
  });
  it("is linked in Python", () => {
    const graph = scanFiles({
      "db.py": ["from motor.motor_asyncio import AsyncIOMotorClient", "class Holder:", "    client = None", "holder = Holder()", "plain = None", "def connect():", "    global plain", "    holder.client = AsyncIOMotorClient('x')", "    Holder.other = AsyncIOMotorClient('x')", "    plain = AsyncIOMotorClient('x')", "def get_client():", "    return holder.client"],
      "main.py": ["from fastapi import FastAPI, Depends", "import db", "from db import holder, Holder, get_client", "app = FastAPI()", "@app.get('/holder')", "async def a():", "    return await holder.client.shop.books.find_one({})", "@app.get('/class')", "async def b():", "    return await Holder.other.shop.books.find_one({})", "@app.get('/global')", "async def c():", "    return await db.plain.shop.books.find_one({})", "@app.get('/depends')", "async def d(client=Depends(get_client)):", "    return await client.shop.books.find_one({})"],
    });
    for (const id of ["GET /holder", "GET /class", "GET /global", "GET /depends"]) expect([id, flowOf(graph, id).touches.services]).toEqual([id, ["MongoDB"]]);
  });
});

describe("Python functions that return each other's results", () => {
  it("are read once each", () => {
    const names = Array.from({ length: 40 }, (_, index) => index);
    const graph = scanFiles({
      "main.py": ["from fastapi import FastAPI", "app = FastAPI()", ...names.flatMap((index) => [`def f${index}():`, ...names.slice(0, 8).map((offset) => `    if x: return f${(index + offset + 1) % 40}()`)]), "@app.get('/x')", "def x():", "    return f0().name()"],
    });
    expect(addresses(graph)).toEqual(["GET /x"]);
    expect(graph.stats.scanMs).toBeLessThan(5000);
  });
});

describe("imports in a monorepo", () => {
  it("follow aliases inherited from a config in another folder", () => {
    const graph = scanFiles({
      "tsconfig.base.json": '{"compilerOptions":{"paths":{"@acme/data/*":["./libs/data/src/*"]}}}',
      "apps/api/tsconfig.json": '{"extends":"../../tsconfig.base.json"}',
      "apps/api/src/main.ts": ["import express from 'express';", "import { rows } from '@acme/data/rows';", "const app = express();", "app.get('/rows', async (req, res) => res.json(await rows()));"],
      "libs/data/src/rows.ts": ["import { Pool } from 'pg';", "const pool = new Pool();", "export const rows = () => pool.query('select 1');"],
      "package.json": '{"dependencies":{"express":"4","pg":"8"}}',
    });
    expect(flowOf(graph, "GET /rows").touches.services).toEqual(["PostgreSQL (pg)"]);
  });
  it("follow the project's own packages to their source", () => {
    const graph = scanFiles({
      "package.json": '{"workspaces":["apps/*","packages/*"]}',
      "packages/db/package.json": '{"name":"@acme/db","main":"dist/index.js","exports":{".":"./dist/index.js","./rows":"./dist/rows.js"}}',
      "packages/db/src/index.ts": "export { rows } from './rows';",
      "packages/db/src/rows.ts": ["import { Pool } from 'pg';", "export const rows = () => new Pool().query('select 1');"],
      "packages/lost/package.json": '{"name":"@acme/lost","main":"dist/index.js"}',
      "apps/api/main.ts": ["import express from 'express';", "import { rows } from '@acme/db';", "import { rows as direct } from '@acme/db/rows';", "import { gone } from '@acme/lost';", "const app = express();", "app.get('/rows', async (req, res) => res.json(await rows()));", "app.get('/direct', async (req, res) => res.json(await direct()));", "app.get('/lost', async (req, res) => res.json(await gone()));"],
    });
    expect(flowOf(graph, "GET /rows").touches.services).toEqual(["PostgreSQL (pg)"]);
    expect(flowOf(graph, "GET /direct").touches.services).toEqual(["PostgreSQL (pg)"]);
    expect(flowOf(graph, "GET /lost").databaseFreeConfirmed).toBe(false);
  });
});

describe("more ways to write routes", () => {
  it("reads an Express app passed in an object and routers returned by functions", () => {
    const graph = scanFiles({
      "package.json": '{"dependencies":{"express":"4"}}',
      "config.ts": "export default { api: { prefix: '/api' } };",
      "users.ts": ["import { Router } from 'express';", "const route = Router();", "export default (app: Router) => {", "  app.use('/users', route);", "  route.get('/me', (req, res) => res.send('me'));", "};"],
      "routes.ts": ["import { Router } from 'express';", "import users from './users';", "export default () => {", "  const app = Router();", "  users(app);", "  return app;", "};"],
      "load.ts": ["import express from 'express';", "import config from './config';", "import routes from './routes';", "export default ({ app }: { app: express.Application }) => {", "  app.get('/status', (req, res) => res.send('ok'));", "  app.use(config.api.prefix, routes());", "};"],
    });
    expect(addresses(graph)).toEqual(["GET /api/users/me", "GET /status"]);
    expect(graph.routes.some((route) => route.prefixUnknown)).toBe(false);
  });
  it("reads a FastAPI router with two names", () => {
    const graph = scanFiles({ "main.py": ["from fastapi import FastAPI, APIRouter", "app = FastAPI()", "users = r = APIRouter()", "@r.get('/users')", "def all_users():", "    return 1", "app.include_router(users, prefix='/api')"] });
    expect(addresses(graph)).toEqual(["GET /api/users"]);
    expect(graph.routes[0]?.prefixUnknown).toBeUndefined();
  });
  it("reads wildcards in the middleware of a Nest module", () => {
    const graph = scanFiles({
      "package.json": '{"dependencies":{"@nestjs/common":"11"}}',
      "app.ts": [
        "import { Controller, Get, Injectable, MiddlewareConsumer, Module } from '@nestjs/common';",
        "import { NestFactory } from '@nestjs/core';",
        "@Injectable()",
        "class Log { use(req, res, next) { next(); } }",
        "@Controller('cats')",
        "class Cats { @Get('one') one() { return 1; } }",
        "@Controller('dogs')",
        "class Dogs { @Get() all() { return 1; } }",
        "@Module({ controllers: [Cats, Dogs] })",
        "class App { configure(consumer: MiddlewareConsumer) { consumer.apply(Log).forRoutes('cats/(.*)'); consumer.apply(Log).forRoutes('cats/*splat'); consumer.apply(Log).forRoutes('cats/{*splat}'); } }",
        "NestFactory.create(App);",
      ],
    });
    expect(flowOf(graph, "GET /cats/one").around).toHaveLength(3);
    expect(flowOf(graph, "GET /dogs").around).toHaveLength(0);
  });
  it("finds tables declared with as_declarative", () => {
    const graph = scanFiles({ "models.py": ["from sqlalchemy import Column, Integer", "from sqlalchemy.ext.declarative import as_declarative", "@as_declarative()", "class Base:", "    id = Column(Integer)", "class User(Base):", "    id = Column(Integer, primary_key=True)"] });
    expect(graph.models.map((model) => model.name)).toEqual(["User"]);
  });
});

describe("the graph on disk", () => {
  it("shares what requests have in common, and gives the same graph back", () => {
    const { graph } = scanProject(join(import.meta.dirname, "fixtures/express-app"));
    const packed = packGraph(graph);
    expect(packed.flowItems.steps.length).toBeLessThan(graph.flows.reduce((sum, flow) => sum + flow.steps.length, 0));
    expect(unpackGraph(JSON.parse(JSON.stringify(packed)))).toEqual(JSON.parse(JSON.stringify(graph)));
  });
});
