import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { getAgent } from "@/lib/agents";
import { setAgentMcpTools } from "@/lib/mcp/store";

type Ctx = { params: Promise<{ id: string }> };

export async function PUT(req: Request, { params }: Ctx) {
  const { id } = await params;
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  if (!Array.isArray(body?.tools)) {
    return NextResponse.json({ error: "tools must be an array" }, { status: 400 });
  }
  const malformed = body.tools.some(
    (t: unknown) =>
      !t || typeof t !== "object" ||
      typeof (t as any).serverId !== "string" ||
      typeof (t as any).toolName !== "string" ||
      !(t as any).toolName.trim(),
  );
  if (malformed) {
    return NextResponse.json({ error: "each tool needs serverId and toolName strings" }, { status: 400 });
  }
  const list = body.tools as { serverId: string; toolName: string }[];
  const db = getDb();
  if (!getAgent(db, id)) return NextResponse.json({ error: "agent not found" }, { status: 404 });
  try {
    const mcpTools = setAgentMcpTools(db, id, list);
    return NextResponse.json({ mcpTools });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
  }
}
