import { randomUUID } from "node:crypto";
import type { Db } from "./db";
import { getAgent } from "./agents";

export type SkillRow = {
  id: string;
  name: string;
  description: string | null;
  prompt: string | null;
  toolAllowlist: string[];
  defaultModel: string | null;
  createdAt: string;
  updatedAt: string;
};

type DbSkill = {
  id: string;
  name: string;
  description: string | null;
  prompt: string | null;
  tool_allowlist: string;
  default_model: string | null;
  created_at: string;
  updated_at: string;
};

function toSkill(r: DbSkill): SkillRow {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    prompt: r.prompt,
    toolAllowlist: JSON.parse(r.tool_allowlist || "[]") as string[],
    defaultModel: r.default_model,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export type CreateSkillInput = {
  name: string;
  description?: string | null;
  prompt?: string | null;
  toolAllowlist?: string[];
  defaultModel?: string | null;
};

export function createSkill(db: Db, input: CreateSkillInput): SkillRow {
  const name = input.name.trim();
  const existing = db.prepare("SELECT id FROM skills WHERE name = ?").get(name);
  if (existing) throw new Error(`skill already exists: ${name}`);
  const now = new Date().toISOString();
  const id = randomUUID();
  db.prepare(
    `INSERT INTO skills(id, name, description, prompt, tool_allowlist, default_model, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, name, input.description ?? null, input.prompt ?? null, JSON.stringify(input.toolAllowlist ?? []), input.defaultModel ?? null, now, now);
  return getSkill(db, id)!;
}

export function getSkill(db: Db, id: string): SkillRow | undefined {
  const row = db.prepare("SELECT * FROM skills WHERE id = ?").get(id) as DbSkill | undefined;
  return row ? toSkill(row) : undefined;
}

export function listSkills(db: Db): SkillRow[] {
  return (db.prepare("SELECT * FROM skills ORDER BY name").all() as DbSkill[]).map(toSkill);
}

export type UpdateSkillPatch = {
  name?: string;
  description?: string | null;
  prompt?: string | null;
  toolAllowlist?: string[];
  defaultModel?: string | null;
};

export function updateSkill(db: Db, id: string, patch: UpdateSkillPatch): SkillRow | undefined {
  if (!getSkill(db, id)) return undefined;
  if (patch.name !== undefined) {
    const name = patch.name.trim();
    const clash = db.prepare("SELECT id FROM skills WHERE name = ? AND id != ?").get(name, id);
    if (clash) throw new Error(`skill already exists: ${name}`);
  }
  const sets: string[] = ["updated_at = ?"];
  const values: Array<string | number | null> = [new Date().toISOString()];
  const col = (key: keyof UpdateSkillPatch, column: string) => {
    const v = patch[key];
    if (v !== undefined) {
      sets.push(`${column} = ?`);
      values.push(Array.isArray(v) ? JSON.stringify(v) : v);
    }
  };
  col("name", "name");
  col("description", "description");
  col("prompt", "prompt");
  col("toolAllowlist", "tool_allowlist");
  col("defaultModel", "default_model");
  values.push(id);
  db.prepare(`UPDATE skills SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  return getSkill(db, id);
}

export function deleteSkill(db: Db, id: string): "deleted" | "notfound" {
  if (!getSkill(db, id)) return "notfound";
  const tx = db.transaction(() => {
    db.prepare("DELETE FROM agent_skills WHERE skill_id = ?").run(id);
    db.prepare("DELETE FROM skills WHERE id = ?").run(id);
  });
  tx();
  return "deleted";
}

export function setAgentSkills(db: Db, agentId: string, skillIds: string[]): string[] {
  if (!getAgent(db, agentId)) throw new Error(`unknown agent: ${agentId}`);
  const unique = [...new Set(skillIds)];
  for (const sid of unique) {
    if (!getSkill(db, sid)) throw new Error(`unknown skill: ${sid}`);
  }
  const tx = db.transaction(() => {
    db.prepare("DELETE FROM agent_skills WHERE agent_id = ?").run(agentId);
    const insert = db.prepare("INSERT INTO agent_skills(agent_id, skill_id) VALUES (?, ?)");
    for (const sid of unique) insert.run(agentId, sid);
  });
  tx();
  return unique;
}

export function listSkillsForAgent(db: Db, agentId: string): SkillRow[] {
  const rows = db
    .prepare(
      `SELECT s.* FROM skills s JOIN agent_skills a ON a.skill_id = s.id
       WHERE a.agent_id = ? ORDER BY s.name`,
    )
    .all(agentId) as DbSkill[];
  return rows.map(toSkill);
}
