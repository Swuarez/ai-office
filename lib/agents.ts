import { randomUUID } from "node:crypto";
import type { Db } from "./db";

export type AgentRow = {
  id: string;
  roomId: string;
  name: string;
  role: string | null;
  systemPrompt: string | null;
  providerId: string | null;
  model: string | null;
  color: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

type DbAgent = {
  id: string;
  room_id: string;
  name: string;
  role: string | null;
  system_prompt: string | null;
  provider_id: string | null;
  model: string | null;
  color: string | null;
  enabled: number;
  created_at: string;
  updated_at: string;
};

function toAgent(r: DbAgent): AgentRow {
  return {
    id: r.id,
    roomId: r.room_id,
    name: r.name,
    role: r.role,
    systemPrompt: r.system_prompt,
    providerId: r.provider_id,
    model: r.model,
    color: r.color,
    enabled: r.enabled === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function listAgentsByRoom(db: Db, roomId: string): AgentRow[] {
  const rows = db.prepare("SELECT * FROM agents WHERE room_id = ? ORDER BY created_at, name").all(roomId) as DbAgent[];
  return rows.map(toAgent);
}

export function getAgent(db: Db, id: string): AgentRow | undefined {
  const row = db.prepare("SELECT * FROM agents WHERE id = ?").get(id) as DbAgent | undefined;
  return row ? toAgent(row) : undefined;
}

/** True when the agent has no assigned/working task. */
export function agentIsIdle(db: Db, agentId: string): boolean {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM tasks WHERE assigned_agent_id = ? AND status IN ('assigned', 'working')")
    .get(agentId) as { n: number };
  return row.n === 0;
}

export type CreateAgentInput = {
  roomId: string;
  name: string;
  role?: string | null;
  color?: string | null;
  systemPrompt?: string | null;
  providerId?: string | null;
  model?: string | null;
};

export function createAgent(db: Db, input: CreateAgentInput): AgentRow {
  const now = new Date().toISOString();
  const id = randomUUID();
  db.prepare(
    `INSERT INTO agents(id, room_id, name, role, system_prompt, provider_id, model, color, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  ).run(
    id,
    input.roomId,
    input.name.trim(),
    input.role ?? null,
    input.systemPrompt ?? null,
    input.providerId ?? null,
    input.model ?? null,
    input.color ?? null,
    now,
    now,
  );
  return getAgent(db, id)!;
}

export type UpdateAgentPatch = {
  name?: string;
  role?: string | null;
  color?: string | null;
  systemPrompt?: string | null;
  providerId?: string | null;
  model?: string | null;
  enabled?: boolean;
};

export function updateAgent(db: Db, id: string, patch: UpdateAgentPatch): AgentRow | undefined {
  if (!getAgent(db, id)) return undefined;
  const sets: string[] = ["updated_at = ?"];
  const values: Array<string | number | null> = [new Date().toISOString()];
  const col = (key: keyof UpdateAgentPatch, column: string) => {
    const v = patch[key];
    if (v !== undefined) {
      sets.push(`${column} = ?`);
      values.push(typeof v === "boolean" ? (v ? 1 : 0) : v);
    }
  };
  col("name", "name");
  col("role", "role");
  col("color", "color");
  col("systemPrompt", "system_prompt");
  col("providerId", "provider_id");
  col("model", "model");
  col("enabled", "enabled");
  values.push(id);
  db.prepare(`UPDATE agents SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  return getAgent(db, id);
}

export function deleteAgent(db: Db, id: string): "deleted" | "notfound" | "busy" {
  if (!getAgent(db, id)) return "notfound";
  const active = db
    .prepare(
      "SELECT COUNT(*) AS n FROM tasks WHERE assigned_agent_id = ? AND status IN ('queued','assigned','working','waiting_approval','waiting_input')",
    )
    .get(id) as { n: number };
  if (active.n > 0) return "busy";
  const tx = db.transaction(() => {
    db.prepare("UPDATE tasks SET assigned_agent_id = NULL WHERE assigned_agent_id = ?").run(id);
    db.prepare("DELETE FROM agent_skills WHERE agent_id = ?").run(id);
    db.prepare("DELETE FROM mcp_tool_assignments WHERE agent_id = ?").run(id);
    db.prepare("DELETE FROM agents WHERE id = ?").run(id);
  });
  tx();
  return "deleted";
}
