import { findAll } from "@acme/db";

export const GET = async () => Response.json(await findAll());
