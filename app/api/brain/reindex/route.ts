import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { emitOfficeEvent } from "@/lib/events";
import { reindexVault } from "@/lib/brain/store";
import { ensureBrainService } from "@/lib/brain/watcher";

export const dynamic = "force-dynamic";

export async function POST() {
  try {
    const db = getDb();
    const { vaultPath } = ensureBrainService(db);
    const result = reindexVault(db, vaultPath);
    emitOfficeEvent({ type: "brain.reindexed" });
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
