import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { createMcpServer, listMcpServers, toPublicMcpServer, type McpTransport } from "@/lib/mcp/store";

export async function GET() {
  const db = getDb();
  return NextResponse.json({ servers: listMcpServers(db).map(toPublicMcpServer) });
}

export async function POST(req: Request) {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) return NextResponse.json({ error: "name is required" }, { status: 400 });
  if (body.transport !== "stdio" && body.transport !== "http") {
    return NextResponse.json({ error: "transport must be stdio or http" }, { status: 400 });
  }
  const envArg = body.env && typeof body.env === "object" && !Array.isArray(body.env) ? body.env : {};
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(envArg)) {
    if (typeof v === "string") env[k] = v;
  }
  const db = getDb();
  try {
    const row = createMcpServer(db, {
      name,
      transport: body.transport as McpTransport,
      command: typeof body.command === "string" ? body.command : null,
      args: Array.isArray(body.args) ? body.args.filter((a: unknown) => typeof a === "string") : [],
      url: typeof body.url === "string" ? body.url : null,
      env,
    });
    return NextResponse.json(toPublicMcpServer(row), { status: 201 });
  } catch (err) {
    const status = err instanceof Error && /already exists/.test(err.message) ? 409 : 400;
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status });
  }
}
