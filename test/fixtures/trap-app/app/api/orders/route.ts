import { NextResponse } from "next/server";
import { orderSchema } from "@/lib/schema";
import { send } from "@/lib/mail";

export async function POST(request: Request) {
  const parsed = orderSchema.parse(await request.json());
  await send();
  return NextResponse.json(parsed);
}
