import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { listNotes, searchNotes } from "@/lib/brain/store";
import { ensureBrainService } from "@/lib/brain/watcher";

export const dynamic = "force-dynamic";

function parseLimit(raw: string | null, fallback: number, max: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(max, Math.trunc(n)));
}

export async function GET(req: Request) {
  try {
    const db = getDb();
    ensureBrainService(db);
    const sp = new URL(req.url).searchParams;
    const q = sp.get("q")?.trim() ?? "";
    const type = sp.get("type")?.trim() || undefined;
    const room = sp.get("room")?.trim() || undefined;
    const tagRaw = sp.get("tag")?.trim() ?? "";
    const tag = tagRaw ? tagRaw.replace(/^#/, "") : undefined;

    const notes = q
      ? searchNotes(db, q, {
          type,
          roomFilter: room,
          tag,
          limit: parseLimit(sp.get("limit"), 20, 100),
        })
      : listNotes(db, {
          type,
          roomFilter: room,
          tag,
          limit: parseLimit(sp.get("limit"), 50, 200),
        });
    return NextResponse.json({ notes });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
