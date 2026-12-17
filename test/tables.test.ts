import { describe, expect, it } from "vitest";
import { scanProject } from "../src/scan/index";
import { write } from "./files";

describe("two tables with the same name in a monorepo", () => {
  const app = (name: string) => ({
    [`apps/${name}/package.json`]: `{"name":"${name}","dependencies":{"express":"5","@prisma/client":"6"}}`,
    [`apps/${name}/prisma/schema.prisma`]: `model User {\n  id Int @id\n}`,
    [`apps/${name}/src/db.ts`]: "import { PrismaClient } from '@prisma/client'; export const db = new PrismaClient();",
    [`apps/${name}/src/app.ts`]: `import express from 'express'; import { db } from './db'; const app = express(); app.get('/${name}', async (req, res) => res.json(await db.user.findMany())); app.listen(1);`,
  });
  it("stay apart, and each request shows its own", () => {
    const graph = scanProject(write({ ...app("shop"), ...app("blog") })).graph;
    expect(graph.models.map((model) => [model.id, model.app])).toEqual([["model:User", "apps/blog"], ["model:User (apps/shop)", "apps/shop"]]);
    const table = (label: string) => graph.flows.find((flow) => flow.label === label)?.touches.models.map((model) => model.name);
    expect(table("GET /blog")).toEqual(["User"]);
    expect(table("GET /shop")).toEqual(["User (apps/shop)"]);
  });
  it("are told apart by the package that makes the client, and left open when nothing tells", () => {
    const shared = {
      ...app("shop"),
      "packages/db/package.json": '{"name":"@acme/db","main":"index.ts","dependencies":{"@prisma/client":"6"}}',
      "packages/db/prisma/schema.prisma": "model User {\n  id Int @id\n}",
      "packages/db/index.ts": "import { PrismaClient } from '@prisma/client'; export const db = new PrismaClient();",
      "apps/web/package.json": '{"name":"web","dependencies":{"express":"5","@acme/db":"*"}}',
      "apps/web/src/app.ts": "import express from 'express'; import { db } from '@acme/db'; const app = express(); app.get('/web', async (req, res) => res.json(await db.user.findMany())); app.listen(1);",
      "apps/odd/package.json": '{"name":"odd","dependencies":{"express":"5","@prisma/client":"6"}}',
      "apps/odd/src/app.ts": "import express from 'express'; import { PrismaClient } from '@prisma/client'; const db = new PrismaClient(); const app = express(); app.get('/odd', async (req, res) => res.json(await db.user.findMany())); app.listen(1);",
    };
    const graph = scanProject(write(shared)).graph;
    const flow = (label: string) => graph.flows.find((item) => item.label === label);
    const name = (folder: string) => graph.models.find((model) => model.app === folder)?.name;
    expect(flow("GET /web")?.touches.models[0]?.name).toBe(name("packages/db"));
    expect(flow("GET /shop")?.touches.models[0]?.name).toBe(name("apps/shop"));
    expect(flow("GET /odd")?.touches.models).toEqual([]);
    expect(flow("GET /odd")?.unknowns[0]?.detail).toContain("Several schemas");
  });
  it("are told apart without a package each, by the folder of the schema or the client it generates", () => {
    const app = (name: string, client: string) => ({
      [`apps/${name}/src/db.ts`]: `import { PrismaClient } from '${client}'; export const db = new PrismaClient();`,
      [`apps/${name}/src/app.ts`]: `import express from 'express'; import { db } from './db'; const app = express(); app.get('/${name}', async (req, res) => res.json(await db.user.findMany())); app.listen(1);`,
    });
    const schema = (output = "") => `generator client {\n  provider = "prisma-client-js"\n${output && `  output = "${output}"\n`}}\nmodel User {\n  id Int @id\n}`;
    const graph = scanProject(write({
      "package.json": '{"name":"all","dependencies":{"express":"5","@prisma/client":"6"}}',
      ...app("shop", "@prisma/client"),
      "apps/shop/prisma/schema.prisma": schema(),
      ...app("blog", "@prisma/client"),
      "apps/blog/prisma/schema.prisma": schema(),
      ...app("main", "../generated/client"),
      "libs/data/prisma/schema.prisma": schema("../../../apps/main/generated/client"),
    })).graph;
    const schemaOf = (label: string) => graph.models.find((model) => model.name === graph.flows.find((flow) => flow.label === label)?.touches.models[0]?.name)?.file;
    expect(["shop", "blog", "main"].map((name) => schemaOf(`GET /${name}`))).toEqual(["apps/shop/prisma/schema.prisma", "apps/blog/prisma/schema.prisma", "libs/data/prisma/schema.prisma"]);
  });
  it("still are one collection when Mongoose names it twice in a package", () => {
    const model = "import mongoose from 'mongoose'; export const User = mongoose.model('User', new mongoose.Schema({}));";
    const graph = scanProject(write({ "package.json": '{"dependencies":{"mongoose":"8"}}', "a/user.js": model, "b/user.js": model })).graph;
    expect(graph.models.map((item) => item.id)).toEqual(["model:User"]);
  });
});
