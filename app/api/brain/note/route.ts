import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { isSafeVaultPath, normalizeVaultPath } from "@/lib/brain/format";
import { updateNoteBody } from "@/lib/brain/notes";
import { getNote } from "@/lib/brain/store";
import { ensureBrainService } from "@/lib/brain/watcher";

export const dynamic = "force-dynamic";

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function safePathFromQuery(req: Request): string | null {
  const raw = new URL(req.url).searchParams.get("path");
  if (!raw || !isSafeVaultPath(raw)) return null;
  return normalizeVaultPath(raw);
}

export async function GET(req: Request) {
  const path = safePathFromQuery(req);
  if (!path) return NextResponse.json({ error: "invalid vault path" }, { status: 400 });
  try {
    const db = getDb();
    ensureBrainService(db);
    const detail = getNote(db, path);
    if (!detail) return NextResponse.json({ error: "note not found" }, { status: 404 });
    return NextResponse.json(detail);
  } catch (err) {
    return NextResponse.json({ error: errText(err) }, { status: 500 });
  }
}

export async function PATCH(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "body must be a JSON object" }, { status: 400 });
  }
  const nextBody = (body as { body?: unknown }).body;
  if (typeof nextBody !== "string") {
    return NextResponse.json({ error: "body must be a string" }, { status: 400 });
  }
  const path = safePathFromQuery(req);
  if (!path) return NextResponse.json({ error: "invalid vault path" }, { status: 400 });

  try {
    const db = getDb();
    const { vaultPath } = ensureBrainService(db);
    const detail = updateNoteBody(db, vaultPath, path, nextBody);
    return NextResponse.json(detail);
  } catch (err) {
    const msg = errText(err);
    if (/not found/i.test(msg)) return NextResponse.json({ error: msg }, { status: 404 });
    if (/invalid vault path|outside vault/i.test(msg)) return NextResponse.json({ error: msg }, { status: 400 });
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
