import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { getTask } from "@/lib/tasks/store";
import { cancelTask } from "@/lib/orchestrator";

type Ctx = { params: Promise<{ id: string }> };

export async function POST(_req: Request, { params }: Ctx) {
  const { id } = await params;
  const db = getDb();
  if (!getTask(db, id)) return NextResponse.json({ error: "task not found" }, { status: 404 });
  cancelTask(db, id);
  return NextResponse.json(getTask(db, id));
}
