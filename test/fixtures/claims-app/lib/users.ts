import type { Prisma, PrismaClient } from "../generated/prisma/client";

type Client = PrismaClient | Prisma.TransactionClient;

export function listUsers(client: Client) {
  return client.user.findMany();
}

export function countUsers(client: any) {
  return client.user.count();
}
