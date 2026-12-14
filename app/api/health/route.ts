import { NextResponse } from "next/server";
import { runningTaskCount } from "@/lib/orchestrator";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({ ok: true, activeTasks: runningTaskCount() });
}
