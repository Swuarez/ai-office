import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { getRoomBySlug } from "@/lib/rooms";
import { createAgent, listAgentsByRoom } from "@/lib/agents";
import { getProvider } from "@/lib/providers/store";
import { toPublicAgent } from "@/app/api/rooms/route";

export const COLOR_RE = /^#[0-9a-f]{6}$/i;

export async function GET(req: Request) {
  const slug = new URL(req.url).searchParams.get("room");
  if (!slug) return NextResponse.json({ error: "room query param is required" }, { status: 400 });
  const db = getDb();
  const room = getRoomBySlug(db, slug);
  if (!room) return NextResponse.json({ error: "unknown room" }, { status: 404 });
  return NextResponse.json({ agents: listAgentsByRoom(db, room.id).map((a) => toPublicAgent(db, a)) });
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
  if (body.color !== undefined && body.color !== null && (typeof body.color !== "string" || !COLOR_RE.test(body.color))) {
    return NextResponse.json({ error: "color must be #rrggbb" }, { status: 400 });
  }
  const db = getDb();
  const room = typeof body.roomSlug === "string"
    ? getRoomBySlug(db, body.roomSlug)
    : typeof body.roomId === "string"
      ? db.prepare("SELECT * FROM rooms WHERE id = ?").get(body.roomId) as any
      : undefined;
  if (!room) return NextResponse.json({ error: "unknown room" }, { status: 400 });
  if (body.providerId !== undefined && body.providerId !== null && typeof body.providerId !== "string") {
    return NextResponse.json({ error: "providerId must be a string" }, { status: 400 });
  }
  for (const key of ["role", "systemPrompt", "model"] as const) {
    if (body[key] !== undefined && body[key] !== null && typeof body[key] !== "string") {
      return NextResponse.json({ error: `${key} must be a string` }, { status: 400 });
    }
  }
  if (body.providerId) {
    if (!getProvider(db, body.providerId)) {
      return NextResponse.json({ error: "unknown provider" }, { status: 400 });
    }
  }
  const agent = createAgent(db, {
    roomId: room.id,
    name,
    role: typeof body.role === "string" ? body.role : null,
    color: typeof body.color === "string" ? body.color : null,
    systemPrompt: typeof body.systemPrompt === "string" ? body.systemPrompt : null,
    providerId: typeof body.providerId === "string" ? body.providerId : null,
    model: typeof body.model === "string" ? body.model : null,
  });
  return NextResponse.json(agent, { status: 201 });
}
