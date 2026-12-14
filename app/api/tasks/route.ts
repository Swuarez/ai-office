import { NextResponse } from "next/server";
import { openDb } from "@/lib/db";
import { getRoomBySlug, getRoom } from "@/lib/rooms";
import { getAgent } from "@/lib/agents";
import { createTask, listTasksByRoom } from "@/lib/tasks/store";
import { kickRoom } from "@/lib/orchestrator";

export async function POST(req: Request) {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  const title = typeof body?.title === "string" ? body.title.trim() : "";
  if (!title) return NextResponse.json({ error: "title is required" }, { status: 400 });

  const db = openDb();
  try {
    const room = typeof body.roomSlug === "string"
      ? getRoomBySlug(db, body.roomSlug)
      : typeof body.roomId === "string"
        ? getRoom(db, body.roomId)
        : undefined;
    if (!room) return NextResponse.json({ error: "unknown room" }, { status: 400 });

    const agentId = typeof body.agentId === "string" && body.agentId ? body.agentId : null;
    if (agentId) {
      const agent = getAgent(db, agentId);
      if (!agent || agent.roomId !== room.id) {
        return NextResponse.json({ error: "agent does not belong to this room" }, { status: 400 });
      }
    }

    const task = createTask(db, {
      roomId: room.id,
      title,
      description: typeof body.description === "string" && body.description.trim() ? body.description : null,
      agentId,
    });
    kickRoom(db, room.id);
    return NextResponse.json(task, { status: 201 });
  } finally {
    db.close();
  }
}

export async function GET(req: Request) {
  const slug = new URL(req.url).searchParams.get("room");
  if (!slug) return NextResponse.json({ error: "room query param is required" }, { status: 400 });
  const db = openDb();
  try {
    const room = getRoomBySlug(db, slug);
    if (!room) return NextResponse.json({ error: "unknown room" }, { status: 404 });
    return NextResponse.json({ tasks: listTasksByRoom(db, room.id) });
  } finally {
    db.close();
  }
}
