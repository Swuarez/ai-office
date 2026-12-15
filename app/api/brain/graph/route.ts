import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { getGraph } from "@/lib/brain/store";
import { ensureBrainService } from "@/lib/brain/watcher";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const db = getDb();
    const { vaultPath } = ensureBrainService(db);
    return NextResponse.json({ vaultPath, ...getGraph(db) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
