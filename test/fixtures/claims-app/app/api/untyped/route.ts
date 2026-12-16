import { prisma } from "@/lib/db";
import { countUsers } from "@/lib/users";

export const GET = async () => Response.json(await countUsers(prisma));
