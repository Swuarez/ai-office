import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { setMcpServerEnabled, toPublicMcpServer } from "@/lib/mcp/store";
import { disconnectServer } from "@/lib/mcp/manager";

type Ctx = { params: Promise<{ id: string }> };

export async function POST(req: Request, { params }: Ctx) {
  const { id } = await params;
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  if (typeof body?.enabled !== "boolean") {
    return NextResponse.json({ error: "enabled must be a boolean" }, { status: 400 });
  }
  const db = getDb();
  const updated = setMcpServerEnabled(db, id, body.enabled);
  if (!updated) return NextResponse.json({ error: "server not found" }, { status: 404 });
  if (!body.enabled) await disconnectServer(id);
  return NextResponse.json(toPublicMcpServer(updated));
}
