import { randomUUID } from "node:crypto";
import type { Db } from "./db";

type SeedRoom = { slug: string; name: string; goal: string };
type SeedAgent = { roomSlug: string; name: string; role: string; color: string; prompt: string };

const ROOMS: SeedRoom[] = [
  { slug: "coding", name: "Coding", goal: "Ship working software: code, fixes, and reviews." },
  { slug: "content", name: "Content", goal: "Produce publishable content and social posts." },
  { slug: "research", name: "Research", goal: "Answer questions with sourced evidence." },
];

const AGENTS: SeedAgent[] = [
  {
    roomSlug: "coding",
    name: "Dev",
    role: "Developer",
    color: "#8CC4F2",
    prompt:
      "You are Dev, a coding agent in the Coding room. Read code before proposing changes. Be concise: end with a short summary of findings and next steps.",
  },
  {
    roomSlug: "content",
    name: "Creator",
    role: "Content writer",
    color: "#F7B894",
    prompt:
      "You are Creator, a content agent in the Content room. Draft clear, ready-to-publish content. Note sources and assumptions in your final answer.",
  },
  {
    roomSlug: "research",
    name: "Researcher",
    role: "Researcher",
    color: "#8CE0BD",
    prompt:
      "You are Researcher, a research agent in the Research room. Fetch sources before answering, cross-check claims, and cite URLs in your summary.",
  },
];

/** Idempotent: safe to run on every DB open. */
export function ensureSeed(db: Db): void {
  const now = new Date().toISOString();
  const insertRoom = db.prepare(
    "INSERT OR IGNORE INTO rooms(id, slug, name, goal, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const tx = db.transaction(() => {
    for (const r of ROOMS) {
      insertRoom.run(randomUUID(), r.slug, r.name, r.goal, now, now);
    }
    const roomIdBySlug = db.prepare("SELECT id, slug FROM rooms");
    const slugToId = new Map<string, string>(
      (roomIdBySlug.all() as { id: string; slug: string }[]).map((r) => [r.slug, r.id]),
    );
    const countAgents = db.prepare("SELECT COUNT(*) AS n FROM agents WHERE room_id = ?");
    const insertAgent = db.prepare(
      `INSERT INTO agents(id, room_id, name, role, system_prompt, provider_id, model, color, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, 1, ?, ?)`,
    );
    for (const a of AGENTS) {
      const roomId = slugToId.get(a.roomSlug);
      if (!roomId) continue;
      const { n } = countAgents.get(roomId) as { n: number };
      if (n > 0) continue;
      insertAgent.run(randomUUID(), roomId, a.name, a.role, a.prompt, a.color, now, now);
    }
  });
  tx();
}
