import { prisma } from "@/lib/db";

export const GET = async () => Response.json(await prisma.user.findMany());
