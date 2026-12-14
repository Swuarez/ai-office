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
