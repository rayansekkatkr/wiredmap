import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { scanProject } from "../src/scan/index";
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
