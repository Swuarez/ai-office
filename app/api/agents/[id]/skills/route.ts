import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { getAgent } from "@/lib/agents";
import { setAgentSkills } from "@/lib/skills";

type Ctx = { params: Promise<{ id: string }> };

export async function PUT(req: Request, { params }: Ctx) {
  const { id } = await params;
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  if (!Array.isArray(body?.skillIds) || body.skillIds.some((s: unknown) => typeof s !== "string")) {
    return NextResponse.json({ error: "skillIds must be an array of strings" }, { status: 400 });
  }
  const db = getDb();
  if (!getAgent(db, id)) return NextResponse.json({ error: "agent not found" }, { status: 404 });
  try {
    const skillIds = setAgentSkills(db, id, body.skillIds);
    return NextResponse.json({ skillIds });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
  }
}
