import { NextResponse } from "next/server";
import { openDb } from "@/lib/db";
import { getRoomBySlug } from "@/lib/rooms";
import { listAgentsByRoom } from "@/lib/agents";
import { toPublicAgent } from "@/app/api/rooms/route";

export async function GET(req: Request) {
  const slug = new URL(req.url).searchParams.get("room");
  if (!slug) return NextResponse.json({ error: "room query param is required" }, { status: 400 });
  const db = openDb();
  try {
    const room = getRoomBySlug(db, slug);
    if (!room) return NextResponse.json({ error: "unknown room" }, { status: 404 });
    return NextResponse.json({ agents: listAgentsByRoom(db, room.id).map((a) => toPublicAgent(db, a)) });
  } finally {
    db.close();
  }
}
