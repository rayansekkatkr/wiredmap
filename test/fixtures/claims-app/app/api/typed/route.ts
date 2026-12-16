import { prisma } from "@/lib/db";
import { listUsers } from "@/lib/users";

export const GET = async () => Response.json(await listUsers(prisma));
