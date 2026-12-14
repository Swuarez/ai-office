import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { getMcpServer } from "@/lib/mcp/store";
import { connectAndCache } from "@/lib/mcp/manager";

type Ctx = { params: Promise<{ id: string }> };

export async function POST(_req: Request, { params }: Ctx) {
  const { id } = await params;
  const db = getDb();
  if (!getMcpServer(db, id)) return NextResponse.json({ error: "server not found" }, { status: 404 });
  try {
    const tools = await connectAndCache(db, id);
    return NextResponse.json({ tools });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status = /disabled/.test(message) ? 409 : 502;
    return NextResponse.json({ error: message }, { status });
  }
}
