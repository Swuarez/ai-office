import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { deleteSkill, updateSkill, type UpdateSkillPatch } from "@/lib/skills";

type Ctx = { params: Promise<{ id: string }> };

export async function PATCH(req: Request, { params }: Ctx) {
  const { id } = await params;
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "body must be a JSON object" }, { status: 400 });
  }
  const patch: UpdateSkillPatch = {};
  if (body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim()) {
      return NextResponse.json({ error: "name must not be empty" }, { status: 400 });
    }
    patch.name = body.name.trim();
  }
  for (const key of ["description", "prompt", "defaultModel"] as const) {
    if (body[key] !== undefined) {
      if (body[key] !== null && typeof body[key] !== "string") {
        return NextResponse.json({ error: `${key} must be a string` }, { status: 400 });
      }
      patch[key] = body[key];
    }
  }
  if (body.toolAllowlist !== undefined) {
    if (!Array.isArray(body.toolAllowlist)) {
      return NextResponse.json({ error: "toolAllowlist must be an array" }, { status: 400 });
    }
    patch.toolAllowlist = body.toolAllowlist.filter((t: unknown) => typeof t === "string");
  }
  const db = getDb();
  try {
    const updated = updateSkill(db, id, patch);
    if (!updated) return NextResponse.json({ error: "skill not found" }, { status: 404 });
    return NextResponse.json(updated);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 409 });
  }
}

export async function DELETE(_req: Request, { params }: Ctx) {
  const { id } = await params;
  const db = getDb();
  const result = deleteSkill(db, id);
  if (result === "notfound") return NextResponse.json({ error: "skill not found" }, { status: 404 });
  return NextResponse.json({ deleted: true });
}
