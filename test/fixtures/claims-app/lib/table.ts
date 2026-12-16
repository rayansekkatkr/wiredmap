import { eq } from "drizzle-orm";
import { pgTable, text } from "drizzle-orm/pg-core";

export const users = pgTable("users", { name: text("name") });
export const isAda = eq(users.name, "Ada");
