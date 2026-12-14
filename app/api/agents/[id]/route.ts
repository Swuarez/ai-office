import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { deleteAgent, getAgent, updateAgent, type UpdateAgentPatch } from "@/lib/agents";
import { getProvider } from "@/lib/providers/store";
import { listSkillsForAgent } from "@/lib/skills";
import { getAgentMcpTools } from "@/lib/mcp/store";
import { COLOR_RE } from "@/app/api/agents/route";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, { params }: Ctx) {
  const { id } = await params;
  const db = getDb();
  const agent = getAgent(db, id);
  if (!agent) return NextResponse.json({ error: "agent not found" }, { status: 404 });
  const skillIds = listSkillsForAgent(db, id).map((s) => s.id);
  const mcpTools = getAgentMcpTools(db, id);
  return NextResponse.json({ agent, skillIds, mcpTools });
}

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
  const patch: UpdateAgentPatch = {};
  if (body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim()) {
      return NextResponse.json({ error: "name must not be empty" }, { status: 400 });
    }
    patch.name = body.name.trim();
  }
  if (body.color !== undefined) {
    if (body.color !== null && (typeof body.color !== "string" || !COLOR_RE.test(body.color))) {
      return NextResponse.json({ error: "color must be #rrggbb" }, { status: 400 });
    }
    patch.color = body.color;
  }
  for (const key of ["role", "systemPrompt", "model"] as const) {
    if (body[key] !== undefined) {
      if (body[key] !== null && typeof body[key] !== "string") {
        return NextResponse.json({ error: `${key} must be a string` }, { status: 400 });
      }
      patch[key] = body[key];
    }
  }
  if (body.providerId !== undefined) {
    if (body.providerId !== null && (typeof body.providerId !== "string" || body.providerId.trim() === "")) {
      return NextResponse.json({ error: "providerId must be a non-empty string or null" }, { status: 400 });
    }
    patch.providerId = body.providerId;
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") {
      return NextResponse.json({ error: "enabled must be a boolean" }, { status: 400 });
    }
    patch.enabled = body.enabled;
  }

  const db = getDb();
  if (patch.providerId && !getProvider(db, patch.providerId)) {
    return NextResponse.json({ error: "unknown provider" }, { status: 400 });
  }
  const updated = updateAgent(db, id, patch);
  if (!updated) return NextResponse.json({ error: "agent not found" }, { status: 404 });
  return NextResponse.json(updated);
}

export async function DELETE(_req: Request, { params }: Ctx) {
  const { id } = await params;
  const db = getDb();
  const result = deleteAgent(db, id);
  if (result === "notfound") return NextResponse.json({ error: "agent not found" }, { status: 404 });
  if (result === "busy") return NextResponse.json({ error: "agent has an active task" }, { status: 409 });
  return NextResponse.json({ deleted: true });
}
