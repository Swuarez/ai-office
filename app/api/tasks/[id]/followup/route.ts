import { NextResponse } from "next/server";
import { openDb } from "@/lib/db";
import { appendEvent, getTask, setTaskStatus } from "@/lib/tasks/store";
import { kickRoom } from "@/lib/orchestrator";

type Ctx = { params: Promise<{ id: string }> };

const TERMINAL = new Set(["done", "failed", "cancelled"]);

export async function POST(req: Request, { params }: Ctx) {
  const { id } = await params;
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!text) return NextResponse.json({ error: "text is required" }, { status: 400 });

  const db = openDb();
  try {
    const task = getTask(db, id);
    if (!task) return NextResponse.json({ error: "task not found" }, { status: 404 });
    if (!TERMINAL.has(task.status)) {
      return NextResponse.json({ error: `cannot follow up a task in status ${task.status}` }, { status: 409 });
    }
    appendEvent(db, id, "followup", { text });
    setTaskStatus(db, id, "queued", { error: null });
    kickRoom(db, task.roomId);
    return NextResponse.json(getTask(db, id));
  } finally {
    db.close();
  }
}
