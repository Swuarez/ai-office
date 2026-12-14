import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { createSkill, listSkills } from "@/lib/skills";

export async function GET() {
  const db = getDb();
  return NextResponse.json({ skills: listSkills(db) });
}

export async function POST(req: Request) {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) return NextResponse.json({ error: "name is required" }, { status: 400 });
  if (body.toolAllowlist !== undefined && !Array.isArray(body.toolAllowlist)) {
    return NextResponse.json({ error: "toolAllowlist must be an array" }, { status: 400 });
  }
  const db = getDb();
  try {
    const skill = createSkill(db, {
      name,
      description: typeof body.description === "string" ? body.description : null,
      prompt: typeof body.prompt === "string" ? body.prompt : null,
      toolAllowlist: Array.isArray(body.toolAllowlist) ? body.toolAllowlist.filter((t: unknown) => typeof t === "string") : [],
      defaultModel: typeof body.defaultModel === "string" ? body.defaultModel : null,
    });
    return NextResponse.json(skill, { status: 201 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 409 });
  }
}
