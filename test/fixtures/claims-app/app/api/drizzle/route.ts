import { db } from "@/lib/drizzle";

export const GET = async () => Response.json(await db.execute("select 1"));
