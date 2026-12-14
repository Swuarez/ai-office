import { NextResponse } from "next/server";
import { openDb } from "@/lib/db";
import { listRooms } from "@/lib/rooms";
import { listAgentsByRoom, type AgentRow } from "@/lib/agents";
import { countActiveByRoom } from "@/lib/tasks/store";

export function agentPublicStatus(db: ReturnType<typeof openDb>, agent: AgentRow): "working" | "idle" {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM tasks WHERE assigned_agent_id = ? AND status = 'working'")
    .get(agent.id) as { n: number };
  return row.n > 0 ? "working" : "idle";
}

export function toPublicAgent(db: ReturnType<typeof openDb>, a: AgentRow) {
  return {
    id: a.id,
    name: a.name,
    role: a.role,
    color: a.color,
    status: agentPublicStatus(db, a),
  };
}

export async function GET() {
  const db = openDb();
  try {
    const rooms = listRooms(db).map((r) => {
      const counts = countActiveByRoom(db, r.id);
      return {
        id: r.id,
        slug: r.slug,
        name: r.name,
        goal: r.goal,
        agents: listAgentsByRoom(db, r.id).map((a) => toPublicAgent(db, a)),
        openTaskCount: counts.open,
        activeTaskCount: counts.active,
      };
    });
    return NextResponse.json({ rooms });
  } finally {
    db.close();
  }
}
