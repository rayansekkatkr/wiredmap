import { PrismaClient } from "@prisma/client";
const makeClient = () => new PrismaClient();
export const db = globalThis.cached ?? makeClient();
