import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { deleteMcpServer } from "@/lib/mcp/store";
import { disconnectServer } from "@/lib/mcp/manager";

type Ctx = { params: Promise<{ id: string }> };

export async function DELETE(_req: Request, { params }: Ctx) {
  const { id } = await params;
  const db = getDb();
  await disconnectServer(id);
  const result = deleteMcpServer(db, id);
  if (result === "notfound") return NextResponse.json({ error: "server not found" }, { status: 404 });
  return NextResponse.json({ deleted: true });
}
