import { randomUUID } from "node:crypto";
import type { Db } from "../db";
import { agentIsIdle, getAgent } from "../agents";

export type TaskStatus =
  | "queued"
  | "assigned"
  | "working"
  | "waiting_approval"
  | "waiting_input"
  | "done"
  | "failed"
  | "cancelled";

export type TaskRow = {
  id: string;
  roomId: string;
  title: string;
  description: string | null;
  status: TaskStatus;
  assignedAgentId: string | null;
  result: string | null;
  error: string | null;
  stepsUsed: number;
  inputTokens: number | null;
  outputTokens: number | null;
  createdAt: string;
  updatedAt: string;
};

export type TaskEventRow = {
  id: number;
  taskId: string;
  kind: string;
  content: unknown;
  createdAt: string;
};

type DbTask = {
  id: string;
  room_id: string;
  title: string;
  description: string | null;
  status: string;
  assigned_agent_id: string | null;
  result: string | null;
  error: string | null;
  steps_used: number;
  input_tokens: number | null;
  output_tokens: number | null;
  created_at: string;
  updated_at: string;
};

type DbEvent = { id: number; task_id: string; kind: string; content: string; created_at: string };

function toTask(r: DbTask): TaskRow {
  return {
    id: r.id,
    roomId: r.room_id,
    title: r.title,
    description: r.description,
    status: r.status as TaskStatus,
    assignedAgentId: r.assigned_agent_id,
    result: r.result,
    error: r.error,
    stepsUsed: r.steps_used,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function getTask(db: Db, id: string): TaskRow | undefined {
  const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as DbTask | undefined;
  return row ? toTask(row) : undefined;
}

export type CreateTaskInput = {
  roomId: string;
  title: string;
  description?: string | null;
  agentId?: string | null;
};

export function createTask(db: Db, input: CreateTaskInput): TaskRow {
  const now = new Date().toISOString();
  const id = randomUUID();
  const agentId = input.agentId ?? null;
  // Always start queued; claimNextTask (via kickRoom) performs assignment.
  // An "assigned" insert here would be invisible to claimNextTask and wedge the agent.
  db.prepare(
    `INSERT INTO tasks(id, room_id, title, description, status, assigned_agent_id, result, error, steps_used, input_tokens, output_tokens, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'queued', ?, NULL, NULL, 0, NULL, NULL, ?, ?)`,
  ).run(
    id,
    input.roomId,
    input.title,
    input.description ?? null,
    agentId,
    now,
    now,
  );
  return getTask(db, id)!;
}

export function claimNextTask(db: Db, agentId: string): TaskRow | undefined {
  const agent = getAgent(db, agentId);
  if (!agent || !agent.enabled) return undefined;
  if (!agentIsIdle(db, agentId)) return undefined;
  const row = db
    .prepare(
      `SELECT * FROM tasks
       WHERE room_id = ? AND status = 'queued' AND (assigned_agent_id IS NULL OR assigned_agent_id = ?)
       ORDER BY created_at, rowid LIMIT 1`,
    )
    .get(agent.roomId, agentId) as DbTask | undefined;
  if (!row) return undefined;
  const now = new Date().toISOString();
  db.prepare("UPDATE tasks SET status = 'assigned', assigned_agent_id = ?, updated_at = ? WHERE id = ?")
    .run(agentId, now, row.id);
  return getTask(db, row.id);
}

export function setTaskStatus(
  db: Db,
  id: string,
  status: TaskStatus,
  patch?: { result?: string | null; error?: string | null; stepsUsed?: number; inputTokens?: number | null; outputTokens?: number | null },
): void {
  const now = new Date().toISOString();
  const sets = ["status = ?", "updated_at = ?"];
  const values: Array<string | number | null> = [status, now];
  if (patch?.result !== undefined) { sets.push("result = ?"); values.push(patch.result); }
  if (patch?.error !== undefined) { sets.push("error = ?"); values.push(patch.error); }
  if (patch?.stepsUsed !== undefined) { sets.push("steps_used = ?"); values.push(patch.stepsUsed); }
  if (patch?.inputTokens !== undefined) { sets.push("input_tokens = ?"); values.push(patch.inputTokens); }
  if (patch?.outputTokens !== undefined) { sets.push("output_tokens = ?"); values.push(patch.outputTokens); }
  values.push(id);
  db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).run(...values);
}

export function appendEvent(db: Db, taskId: string, kind: string, payload: unknown): TaskEventRow {
  const now = new Date().toISOString();
  const info = db
    .prepare("INSERT INTO task_events(task_id, kind, content, created_at) VALUES (?, ?, ?, ?)")
    .run(taskId, kind, JSON.stringify(payload), now);
  return {
    id: Number(info.lastInsertRowid),
    taskId,
    kind,
    content: payload,
    createdAt: now,
  };
}

export function listEvents(db: Db, taskId: string, afterId?: number): TaskEventRow[] {
  const rows = (
    afterId === undefined
      ? db.prepare("SELECT * FROM task_events WHERE task_id = ? ORDER BY id").all(taskId)
      : db.prepare("SELECT * FROM task_events WHERE task_id = ? AND id > ? ORDER BY id").all(taskId, afterId)
  ) as DbEvent[];
  return rows.map((r) => ({
    id: r.id,
    taskId: r.task_id,
    kind: r.kind,
    content: JSON.parse(r.content),
    createdAt: r.created_at,
  }));
}

export function listTasksByRoom(db: Db, roomId: string): TaskRow[] {
  const rows = db.prepare("SELECT * FROM tasks WHERE room_id = ? ORDER BY created_at DESC, rowid DESC").all(roomId) as DbTask[];
  return rows.map(toTask);
}

export function countActiveByRoom(db: Db, roomId: string): { open: number; active: number } {
  const open = db
    .prepare("SELECT COUNT(*) AS n FROM tasks WHERE room_id = ? AND status IN ('queued','assigned','working','waiting_approval','waiting_input')")
    .get(roomId) as { n: number };
  const active = db
    .prepare("SELECT COUNT(*) AS n FROM tasks WHERE room_id = ? AND status IN ('assigned','working')")
    .get(roomId) as { n: number };
  return { open: open.n, active: active.n };
}

/**
 * Requeue working/assigned tasks in a room that have no live run
 * (crash/restart leftovers). Live task ids are excluded.
 */
export function requeueStaleTasks(db: Db, roomId: string, liveTaskIds: string[]): TaskRow[] {
  const rows = db
    .prepare("SELECT * FROM tasks WHERE room_id = ? AND status IN ('working', 'assigned') ORDER BY created_at, rowid")
    .all(roomId) as DbTask[];
  const live = new Set(liveTaskIds);
  const stale = rows.filter((r) => !live.has(r.id));
  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    for (const r of stale) {
      db.prepare("UPDATE tasks SET status = 'queued', updated_at = ? WHERE id = ?").run(now, r.id);
    }
  });
  tx();
  return stale.map((r) => getTask(db, r.id)!);
}
