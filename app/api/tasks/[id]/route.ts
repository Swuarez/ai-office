import { NextResponse } from "next/server";
import { openDb } from "@/lib/db";
import { getTask, listEvents } from "@/lib/tasks/store";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, { params }: Ctx) {
  const { id } = await params;
  const db = openDb();
  try {
    const task = getTask(db, id);
    if (!task) return NextResponse.json({ error: "task not found" }, { status: 404 });
    return NextResponse.json({ task, events: listEvents(db, id) });
  } finally {
    db.close();
  }
}
