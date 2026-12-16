import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { scanProject } from "../src/scan/index";
import { pythonServiceFor, serviceFor } from "../src/scan/packages";
import type { Graph } from "../src/types";

/**
 * Patterns found while scanning about a hundred projects by other authors.
 * Most of them hid a database, so the map could say that a request reaches none.
 */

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

const PG = ["import { Pool } from 'pg';", "const pool = new Pool();", "export const rows = () => pool.query('select 1');"];
const express = (files: Record<string, string | string[]>, manifest: object = {}) => scanFiles({ "package.json": JSON.stringify({ dependencies: { express: "4", pg: "8" }, ...manifest }), ...files });
const schema = { "prisma/schema.prisma": "model User {\n  id Int @id\n}\n" };

describe("where an import leads", () => {
  it("follows baseUrl", () => {
    const graph = express({
      "tsconfig.json": '{"compilerOptions":{"baseUrl":"./src"}}',
      "src/data/rows.ts": PG,
      "src/app.ts": ["import express from 'express';", "import { rows } from 'data/rows';", "const app = express();", "app.get('/rows', async (req, res) => res.json(await rows()));"],
    });
    expect(flowOf(graph, "GET /rows").touches.services).toEqual(["PostgreSQL (pg)"]);
  });
  it("follows the aliases of package.json", () => {
    const graph = express(
      {
        "src/data/rows.ts": PG,
        "src/app.ts": ["import express from 'express';", "import { rows } from '~/data/rows';", "import { rows as own } from '#data/rows';", "const app = express();", "app.get('/a', async (req, res) => res.json(await rows()));", "app.get('/b', async (req, res) => res.json(await own()));"],
      },
      { _moduleAliases: { "~": "src" }, imports: { "#data/*": "./src/data/*.ts" } },
    );
    expect(flowOf(graph, "GET /a").touches.services).toEqual(["PostgreSQL (pg)"]);
    expect(flowOf(graph, "GET /b").touches.services).toEqual(["PostgreSQL (pg)"]);
  });
  it("still knows a package when one alias matches everything", () => {
    const graph = express({
      "tsconfig.json": '{"compilerOptions":{"baseUrl":".","paths":{"*":["types/*"]}}}',
      "app.ts": ["import express from 'express';", "import { Pool } from 'pg';", "const pool = new Pool();", "const app = express();", "app.get('/a', async (req, res) => res.json(await pool.query('select 1')));"],
    });
    expect(flowOf(graph, "GET /a").touches.services).toEqual(["PostgreSQL (pg)"]);
  });
  it("follows a require inside a function", () => {
    const graph = express({
      "rows.js": ["const { Pool } = require('pg');", "exports.rows = () => new Pool().query('select 1');"],
      "app.js": ["const app = require('express')();", "app.get('/a', async (req, res) => {", "  const { rows } = require('./rows');", "  res.json(await rows());", "});"],
    });
    expect(flowOf(graph, "GET /a").touches.services).toEqual(["PostgreSQL (pg)"]);
  });
  it("follows names spread into module.exports", () => {
    const graph = express({
      "rows.js": ["const { Pool } = require('pg');", "const rows = () => new Pool().query('select 1');", "module.exports = { rows };"],
      "index.js": ["const data = require('./rows');", "const own = () => 1;", "module.exports = { ...data, own };"],
      "app.js": ["const { rows, own } = require('./index');", "const app = require('express')();", "app.get('/a', async (req, res) => res.json(await rows()));", "app.get('/b', (req, res) => res.json(own()));"],
    });
    expect(flowOf(graph, "GET /a").touches.services).toEqual(["PostgreSQL (pg)"]);
    expect(flowOf(graph, "GET /b").databaseFreeConfirmed).toBe(true);
  });
  it("claims nothing when the file does not show the name", () => {
    const graph = express({
      "index.js": ["const held = {};", "for (const name of ['rows']) held[name] = load(name);", "module.exports = held;"],
      "app.js": ["const { rows } = require('./index');", "const app = require('express')();", "app.get('/a', async (req, res) => res.json(await rows()));"],
    });
    expect(flowOf(graph, "GET /a").databaseFreeConfirmed).toBe(false);
  });
  it("follows names taken from a nested object", () => {
    const graph = express({
      "auth.ts": [...PG, "const build = () => ({ handlers: { GET: () => rows(), POST: () => 1 } });", "export const { handlers: { GET, POST } } = build();"],
      "app.ts": ["import express from 'express';", "import { GET } from './auth';", "const app = express();", "app.get('/a', async (req, res) => res.json(await GET()));"],
    });
    expect(flowOf(graph, "GET /a").databaseFreeConfirmed).toBe(false);
  });
});

describe("a Prisma client kept by something else", () => {
  it("is followed in an exported object", () => {
    const graph = express({
      ...schema,
      "db.ts": ["import { PrismaClient } from '@prisma/client';", "export const held = { client: new PrismaClient() };"],
      "app.ts": ["import express from 'express';", "import { held } from './db';", "const app = express();", "app.get('/a', async (req, res) => res.json(await held.client.user.findMany()));"],
    });
    expect(flowOf(graph, "GET /a").touches.models).toEqual([{ name: "User", ops: ["findMany"] }]);
  });
  it("is followed through a repository that picks one table", () => {
    const graph = scanFiles({
      "package.json": '{"dependencies":{"@nestjs/common":"11","@prisma/client":"6"}}',
      ...schema,
      "prisma.ts": [
        "import { Injectable } from '@nestjs/common';",
        "import { PrismaClient } from '@prisma/client';",
        "@Injectable()",
        "export class PrismaService extends PrismaClient {}",
        "@Injectable()",
        "export class PrismaRepository<T extends keyof PrismaService> {",
        "  public model: Pick<PrismaService, T>;",
        "  constructor(private _prisma: PrismaService) { this.model = this._prisma; }",
        "}",
      ],
      "users.ts": ["import { Injectable } from '@nestjs/common';", "import { PrismaRepository } from './prisma';", "@Injectable()", "export class Users {", "  constructor(private _user: PrismaRepository<'user'>) {}", "  all() { return this._user.model.user.findMany(); }", "}"],
      "app.ts": ["import { Controller, Get, Module } from '@nestjs/common';", "import { NestFactory } from '@nestjs/core';", "import { PrismaRepository, PrismaService } from './prisma';", "import { Users } from './users';", "@Controller('users')", "class Api { constructor(private users: Users) {} @Get() all() { return this.users.all(); } }", "@Module({ controllers: [Api], providers: [Users, PrismaRepository, PrismaService] })", "class App {}", "NestFactory.create(App);"],
    });
    expect(flowOf(graph, "GET /users").touches.models.map((model) => model.name)).toEqual(["User"]);
  });
});

describe("handlers written in less common ways", () => {
  it("reads a method wrapped by a function", () => {
    const graph = express({
      "users.ts": [...PG, "const wrap = (run) => (req, res, next) => run(req, res).catch(next);", "export class Users {", "  all = wrap(async (req, res) => { res.json(await rows()); });", "}"],
      "app.ts": ["import express from 'express';", "import { Users } from './users';", "const users = new Users();", "const app = express();", "app.get('/users', users.all);"],
    });
    expect(flowOf(graph, "GET /users").touches.services).toEqual(["PostgreSQL (pg)"]);
  });
  it("counts what router.param loads", () => {
    const graph = express({
      "rows.ts": PG,
      "app.ts": ["import express from 'express';", "import { rows } from './rows';", "const app = express();", "app.param('id', async (req, res, next, id) => { req.found = await rows(); next(); });", "app.get('/users/:id', (req, res) => res.json({}));", "app.get('/ping', (req, res) => res.send('pong'));"],
    });
    expect(flowOf(graph, "GET /users/:id").databaseFreeConfirmed).toBe(false);
    expect(flowOf(graph, "GET /ping").databaseFreeConfirmed).toBe(true);
  });
  it("claims nothing about a record saved from the request, or something added to the response", () => {
    const graph = express({
      "app.js": ["const app = require('express')();", "app.put('/me', async (req, res) => { const user = req.user; await user.save(); res.send('ok'); });", "app.get('/in', (req, res) => res.oidc.login());", "app.get('/out', (req, res) => res.status(200).json({ ok: res.headersSent }));"],
    });
    expect(flowOf(graph, "PUT /me").databaseFreeConfirmed).toBe(false);
    expect(flowOf(graph, "GET /in").databaseFreeConfirmed).toBe(false);
    expect(flowOf(graph, "GET /out").databaseFreeConfirmed).toBe(true);
  });
  it("claims nothing about an object the caller chooses", () => {
    const graph = express({
      "app.ts": ["import express, { Router } from 'express';", "interface Store { load(): Promise<unknown>; }", "abstract class Base { abstract load(): Promise<unknown>; }", "const build = (store: Store, base: Base, other) => {", "  const router = Router();", "  router.get('/a', async (req, res) => res.json(await store.load()));", "  router.get('/b', async (req, res) => res.json(await base.load()));", "  router.get('/c', async (req, res) => res.json(await other.load()));", "  return router;", "};", "class Api {", "  constructor(private store: Store) {}", "  read = async (req, res) => res.json(await this.store.load());", "}", "const app = express();", "app.use(build(make('a'), make('b'), make('c')));", "const api = new Api(make('d'));", "app.get('/d', api.read);"],
    });
    for (const id of ["GET /a", "GET /b", "GET /c", "GET /d"]) expect([id, flowOf(graph, id).databaseFreeConfirmed]).toEqual([id, false]);
  });
  it("claims nothing about SQL given to an unknown function", () => {
    const graph = express({
      "app.js": ["const { run } = require('in-house');", "const app = require('express')();", "app.get('/a', async (req, res) => res.json(await run('SELECT id FROM users WHERE id = 1')));", "app.get('/b', async (req, res) => res.json({ text: 'select a plan' }));"],
    });
    expect(flowOf(graph, "GET /a").databaseFreeConfirmed).toBe(false);
    expect(flowOf(graph, "GET /b").databaseFreeConfirmed).toBe(true);
  });
  it("does not take an app/ folder for Next.js in another kind of project", () => {
    const graph = express({ "app/robots.ts": "export default function robots() { return {}; }", "app/server.ts": ["import express from 'express';", "const app = express();", "app.get('/a', (req, res) => res.send('a'));"] });
    expect(graph.routes.map((route) => route.url)).toEqual(["/a"]);
  });
});

describe("FastAPI routes whose session comes from elsewhere", () => {
  const session = ["from sqlalchemy import Column, Integer, create_engine, select", "from sqlalchemy.orm import Session, declarative_base, sessionmaker", "Base = declarative_base()", "class User(Base):", "    __tablename__ = 'user'", "    id = Column(Integer, primary_key=True)", "make = sessionmaker(create_engine('x'))", "def get_session():", "    with make() as session:", "        yield session", "def current(session: Session = Depends(get_session)):", "    return session.scalars(select(User)).first()"];
  it("reads what a class asks for on every request", () => {
    const graph = scanFiles({
      "db.py": ["from fastapi import Depends", ...session],
      "main.py": [
        "from typing import Annotated",
        "from fastapi import APIRouter, Depends, FastAPI",
        "from fastapi_utils.cbv import cbv",
        "from db import current",
        "router = APIRouter()",
        "Current = Annotated[object, Depends(current)]",
        "class Base:",
        "    user = Depends(current)",
        "@cbv(router)",
        "class Own(Base):",
        "    @router.get('/own')",
        "    def own(self):",
        "        return 1",
        "@cbv(router)",
        "class Alias:",
        "    user: Current",
        "    @router.get('/alias')",
        "    def alias(self):",
        "        return 1",
        "@router.get('/plain')",
        "def plain():",
        "    return 1",
        "app = FastAPI()",
        "app.include_router(router)",
      ],
    });
    expect(flowOf(graph, "GET /own").touches.models.map((model) => model.name)).toEqual(["User"]);
    expect(flowOf(graph, "GET /alias").touches.models.map((model) => model.name)).toEqual(["User"]);
    expect(flowOf(graph, "GET /plain").databaseFreeConfirmed).toBe(true);
  });
  it("reads a record that saves itself", () => {
    const graph = scanFiles({
      "main.py": ["from beanie import Document", "from fastapi import FastAPI", "class Student(Document):", "    name: str", "async def add(student: Student):", "    return await student.create()", "app = FastAPI()", "@app.post('/students')", "async def create(student: Student):", "    return await add(student)", "@app.post('/echo')", "async def echo(student: Student):", "    return student.model_dump()"],
    });
    expect(flowOf(graph, "POST /students").touches.services).toEqual(["MongoDB"]);
    expect(flowOf(graph, "POST /echo").touches.services).toEqual([]);
  });
  it("reads Django models", () => {
    const graph = scanFiles({
      "models.py": ["from django.db import models", "class Base(models.Model):", "    class Meta:", "        abstract = True", "class Chat(Base):", "    title = models.CharField()"],
      "main.py": ["from fastapi import FastAPI", "from models import Chat", "app = FastAPI()", "class Store:", "    @staticmethod", "    async def first():", "        return await Chat.objects.filter(title='x').afirst()", "    @staticmethod", "    async def clear(chat: Chat):", "        await chat.adelete()", "@app.get('/chats')", "async def chats():", "    return await Store.first()", "@app.delete('/chats')", "async def clear(chat: Chat):", "    await Store.clear(chat)", "@app.get('/ping')", "async def ping():", "    return 'pong'"],
    });
    expect(flowOf(graph, "GET /chats").touches.services).toEqual(["Django ORM"]);
    expect(flowOf(graph, "DELETE /chats").touches.services).toEqual(["Django ORM"]);
    expect(flowOf(graph, "GET /ping").databaseFreeConfirmed).toBe(true);
  });
  it("claims nothing when the caller decides what is provided", () => {
    const graph = scanFiles({
      "main.py": ["from fastapi import APIRouter, Depends, FastAPI", "def build(get_user):", "    router = APIRouter()", "    @router.get('/me')", "    def me(user = Depends(get_user)):", "        return user", "    return router", "app = FastAPI()", "app.include_router(build(load('users')))"],
    });
    expect(addresses(graph)).toEqual(["GET /me"]);
    expect(flowOf(graph, "GET /me").databaseFreeConfirmed).toBe(false);
  });
  it("claims nothing about a method a protocol only describes", () => {
    const graph = scanFiles({
      "main.py": ["from typing import Protocol", "from fastapi import APIRouter, FastAPI", "class Host(Protocol):", "    async def stop(self, id: str) -> int: ...", "def build(host: Host):", "    router = APIRouter()", "    @router.post('/stop')", "    async def stop(id: str):", "        return await host.stop(id)", "    return router", "app = FastAPI()", "app.include_router(build(load()))"],
    });
    expect(flowOf(graph, "POST /stop").databaseFreeConfirmed).toBe(false);
  });
  it("claims nothing about a method left to a subclass", () => {
    const graph = scanFiles({
      "main.py": ["from abc import ABC, abstractmethod", "from fastapi import Depends, FastAPI", "class Store(ABC):", "    @abstractmethod", "    def load(self):", "        ...", "def get_store() -> Store:", "    return make()", "app = FastAPI()", "@app.get('/a')", "def a(store: Store = Depends(get_store)):", "    return store.load()"],
    });
    expect(flowOf(graph, "GET /a").databaseFreeConfirmed).toBe(false);
  });
});

describe("a request that goes through hundreds of functions", () => {
  it("shows the shortest way to what it reaches, and how many there are", () => {
    const count = 400;
    const graph = express({
      "rows.ts": PG,
      "steps.ts": ["import { rows } from './rows';", ...Array.from({ length: count }, (_, index) => `export const step${index} = () => ${index === count - 1 ? "rows()" : `step${index + 1}()`};`), `export const all = () => [${Array.from({ length: count }, (_, index) => `step${index}()`).join(", ")}];`],
      "app.ts": ["import express from 'express';", "import { all } from './steps';", "const app = express();", "app.get('/long', (req, res) => res.json(all()));"],
    });
    const flow = flowOf(graph, "GET /long");
    expect(flow.touches.services).toEqual(["PostgreSQL (pg)"]);
    expect(flow.allSteps).toBeGreaterThan(count);
    expect(flow.steps.length).toBeLessThan(20);
  });
});

describe("a method that calls another one of its own", () => {
  const PG_JS = "const { Pool } = require('pg'); const pool = new Pool(); const app = require('express')();";
  it("is followed in an object, a class and a parent", () => {
    const graph = express({
      "app.js": [
        PG_JS,
        "const Settings = { get: async function () { return pool.query('select 1'); }, isOn: async function () { try { return await this.get(); } catch { return null; } }, run, go() { return this.run(); }, name() { return 'x'; }, title() { return this.name(); } };",
        "function run() { return pool.query('select 2'); }",
        "class Base { load() { return pool.query('select 3'); } }",
        "class Child extends Base { load() { return super.load(); } later() { const self = this; return self.load(); } }",
        "const child = new Child();",
        "app.get('/object', async (req, res) => res.json(await Settings.isOn()));",
        "app.get('/shorthand', async (req, res) => res.json(await Settings.go()));",
        "app.get('/plain', (req, res) => res.json(Settings.title()));",
        "app.get('/parent', async (req, res) => res.json(await child.load()));",
        "app.get('/alias', async (req, res) => res.json(await child.later()));",
      ],
    });
    for (const id of ["GET /object", "GET /shorthand", "GET /parent", "GET /alias"]) expect([id, flowOf(graph, id).touches.services]).toEqual([id, ["PostgreSQL (pg)"]]);
    expect(flowOf(graph, "GET /plain").databaseFreeConfirmed).toBe(true);
  });
  it("is noted when it is written nowhere in the project", () => {
    const graph = express({
      "app.js": [
        "const app = require('express')();",
        "const held = { all() { return this.made(); } };",
        "class Store { go() { return this.mystery(); } }",
        "class Given { constructor(repo) { this.repo = repo; } list() { return this.repo.list(); } }",
        "const schema = make(); schema.methods.keep = function () { return this.store(); };",
        "const store = new Store(), given = new Given(make());",
        "app.get('/object', (req, res) => res.json(held.all()));",
        "app.get('/class', (req, res) => res.json(store.go()));",
        "app.get('/given', (req, res) => res.json(given.list()));",
      ],
    });
    for (const id of ["GET /object", "GET /class", "GET /given"]) expect([id, flowOf(graph, id).databaseFreeConfirmed]).toEqual([id, false]);
  });
  it("is followed in Python, through self and super()", () => {
    const graph = scanFiles({
      "main.py": ["import asyncpg", "from fastapi import FastAPI", "app = FastAPI()", "class Base:", "    async def load(self):", "        conn = await asyncpg.connect('x')", "        return await conn.fetch('q')", "class Child(Base):", "    async def load(self):", "        return await super().load()", "    async def me(self):", "        return await self.load()", "    async def go(self):", "        return await self.mystery()", "    def name(self):", "        return 'x'", "child = Child()", "@app.get('/super')", "async def a():", "    return await child.load()", "@app.get('/self')", "async def b():", "    return await child.me()", "@app.get('/lost')", "async def c():", "    return await child.go()", "@app.get('/plain')", "async def d():", "    return child.name()"],
    });
    expect(flowOf(graph, "GET /super").touches.services).toEqual(["PostgreSQL"]);
    expect(flowOf(graph, "GET /self").touches.services).toEqual(["PostgreSQL"]);
    expect(flowOf(graph, "GET /lost").databaseFreeConfirmed).toBe(false);
    expect(flowOf(graph, "GET /plain").databaseFreeConfirmed).toBe(true);
  });
});

describe("a Next.js project with a folder called test", () => {
  it("keeps the routes inside it", () => {
    const graph = scanFiles({ "package.json": '{"dependencies":{"next":"15"}}', "app/api/test/route.ts": "export function GET() { return Response.json(1); }", "app/test/page.tsx": "export default function Page() { return null; }", "test/app/page.tsx": "export default function Page() { return null; }", "app/api/test/route.test.ts": "export function GET() {}" });
    expect(addresses(graph)).toEqual(["/test", "GET /api/test"]);
  });
  it("is named first when the root of the repository was scanned", () => {
    const graph = scanFiles({ "package.json": '{"workspaces":["apps/*"]}', "apps/web/app/page.tsx": "export default function Page() { return null; }", "apps/old/pages/_app.tsx": "export default function App() { return null; }", "docs/a.vue": "<template></template>" });
    expect(graph.project.limits[0]).toContain("apps/old, apps/web");
  });
});

describe("the list of known databases", () => {
  it("holds the common libraries", () => {
    const js = "pg mysql2 mariadb better-sqlite3 libsql mongodb mongoose ioredis @upstash/redis knex kysely typeorm sequelize sequelize-typescript drizzle-orm/node-postgres @mikro-orm/core objection @supabase/supabase-js firebase-admin @google-cloud/firestore @aws-sdk/client-dynamodb cassandra-driver neo4j-driver @neondatabase/serverless @elastic/elasticsearch @pinecone-database/pinecone @clickhouse/client duckdb payload rxdb".split(" ");
    const python = "asyncpg psycopg psycopg2 psycopg_pool pymysql aiosqlite pymongo motor beanie mongoengine redis tortoise peewee prisma django.db supabase firebase_admin google.cloud.firestore pynamodb cassandra neo4j elasticsearch clickhouse_driver duckdb flask_sqlalchemy piccolo pinecone qdrant_client chromadb".split(" ");
    expect(js.filter((name) => serviceFor(name)?.category !== "database")).toEqual([]);
    expect(python.filter((name) => pythonServiceFor(name)?.category !== "database")).toEqual([]);
  });
  it("leaves a doubt when one library serves files and tables", () => {
    const graph = scanFiles({ "main.py": ["import boto3", "from fastapi import FastAPI", "app = FastAPI()", "table = boto3.resource('dynamodb').Table('users')", "@app.get('/users')", "def users():", "    return table.scan()"] });
    expect(flowOf(graph, "GET /users").databaseFreeConfirmed).toBe(false);
  });
});
