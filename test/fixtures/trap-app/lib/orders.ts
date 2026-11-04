import { db as database } from "@/lib/db";
import type { Invoice } from "./types-only";

export async function listOrders(): Promise<Invoice[]> {
  return database.order.findMany();
}

export async function unrelatedExport() {
  return database.auditLog.create({ data: {} });
}

export async function recordInTransaction() {
  return database.$transaction(async (tx) => tx.auditLog.update({ where: { id: "1" }, data: {} }));
}

export async function dynamicModel(name: string) {
  return (database as any)[name].findMany();
}

export function shadowed() {
  const database = { order: { findMany: () => [] } };
  return database.order.findMany();
}

export const decoy = "database.neverQueried.findMany() is only text inside a string";
// database.neverQueried.findMany() in a comment must not count.
export const markdown = `Example code in content:
const rows = await database.neverQueried.findMany();`;
