import { posix } from "node:path";
import type { ModelNode } from "../types.js";

/** Reads model blocks without Prisma tooling, so scanning needs no install. */
export function parsePrismaSchema(file: string, source: string): Omit<ModelNode, "app">[] {
  const models: Omit<ModelNode, "app">[] = [];
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const open = lines[index]?.match(/^\s*model\s+(\w+)\s*\{/);
    if (!open?.[1]) continue;
    const name = open[1];
    let table = name;
    let fieldCount = 0;
    for (let cursor = index + 1; cursor < lines.length; cursor++) {
      const line = (lines[cursor] ?? "").trim();
      if (line.startsWith("}")) break;
      const map = line.match(/^@@map\(\s*"([^"]+)"\s*\)/);
      if (map?.[1]) table = map[1];
      else if (line && !line.startsWith("//") && !line.startsWith("@@")) fieldCount++;
    }
    models.push({ id: `model:${name}`, name, table, fieldCount, file, line: index + 1 });
  }
  return models;
}

/**
 * Folders the schema generates its client into. Prisma 7 no longer generates into
 * node_modules, so apps import the client from their own folder instead of `@prisma/client`.
 */
export function generatedClientDirs(file: string, source: string): string[] {
  const dirs: string[] = [];
  for (const block of source.matchAll(/^\s*generator\s+\w+\s*\{([^}]*)\}/gm)) {
    const body = block[1] ?? "";
    const output = body.match(/^\s*output\s*=\s*"([^"]+)"/m)?.[1];
    if (!output || posix.isAbsolute(output) || !/^\s*provider\s*=\s*"prisma-client(-js)?"/m.test(body)) continue;
    const dir = posix.join(posix.dirname(file), output.replace(/\\/g, "/")).replace(/\/$/, "");
    if (dir !== "." && !dir.startsWith("..")) dirs.push(dir);
  }
  return dirs;
}

export const isInside = (path: string, dirs: string[]) => dirs.some((dir) => path === dir || path.startsWith(`${dir}/`));

/** The client property Prisma generates for a model: `BlogPost` -> `blogPost`. */
export function delegateName(modelName: string): string {
  return modelName.charAt(0).toLowerCase() + modelName.slice(1);
}

const READ_OPERATIONS = new Set(["findMany", "findFirst", "findFirstOrThrow", "findUnique", "findUniqueOrThrow", "count", "aggregate", "groupBy"]);
const WRITE_OPERATIONS = new Set(["create", "createMany", "createManyAndReturn", "update", "updateMany", "upsert", "delete", "deleteMany"]);

export function operationKind(operation: string): "read" | "write" | null {
  if (READ_OPERATIONS.has(operation)) return "read";
  if (WRITE_OPERATIONS.has(operation)) return "write";
  return null;
}
