import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../lib/db";
import { getRoomBySlug } from "../lib/rooms";
import { createAgent, updateAgent, deleteAgent, getAgent } from "../lib/agents";
import { createTask, setTaskStatus } from "../lib/tasks/store";
import { POST as postAgent } from "../app/api/agents/route";
import { GET as getAgentDetail, PATCH as patchAgent, DELETE as deleteAgentRoute } from "../app/api/agents/[id]/route";

afterEach(() => vi.unstubAllEnvs());

function tempDbEnv() {
  const p = join(mkdtempSync(join(tmpdir(), "aoff-agents-")), "db.sqlite");
  vi.stubEnv("AI_OFFICE_DB", p);
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("OPENAI_API_KEY", "");
  return p;
}

describe("agent store CRUD", () => {
  it("creates, updates, reads an agent", () => {
    const db = openDb(":memory:");
    const room = getRoomBySlug(db, "coding")!;
    const a = createAgent(db, { roomId: room.id, name: "  Nova  ", role: "Reviewer", color: "#8CC4F2" });
    expect(a.name).toBe("Nova");
    expect(a.enabled).toBe(true);
    const patched = updateAgent(db, a.id, { model: "claude-x", enabled: false });
    expect(patched?.model).toBe("claude-x");
    expect(patched?.enabled).toBe(false);
    expect(getAgent(db, a.id)?.name).toBe("Nova");
    expect(updateAgent(db, "missing", { name: "x" })).toBeUndefined();
    db.close();
  });

  it("delete refuses while agent has an active task, then succeeds and nulls references", () => {
    const db = openDb(":memory:");
    const room = getRoomBySlug(db, "coding")!;
    const a = createAgent(db, { roomId: room.id, name: "Temp" });
    const done = createTask(db, { roomId: room.id, title: "old", agentId: a.id });
    setTaskStatus(db, done.id, "done");
    const active = createTask(db, { roomId: room.id, title: "live", agentId: a.id });
    expect(deleteAgent(db, a.id)).toBe("busy");
    setTaskStatus(db, active.id, "done");
    expect(deleteAgent(db, a.id)).toBe("deleted");
    expect(getAgent(db, a.id)).toBeUndefined();
    const rows = db.prepare("SELECT assigned_agent_id FROM tasks WHERE id = ?").get(done.id) as any;
    expect(rows.assigned_agent_id).toBeNull();
    expect(deleteAgent(db, a.id)).toBe("notfound");
    db.close();
  });
});

describe("agent API routes", () => {
  it("POST creates (201), validates name/color/room", async () => {
    tempDbEnv();
    const ok = await postAgent(new Request("http://x/api/agents", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ roomSlug: "coding", name: "Nova", color: "#8CC4F2" }),
    }));
    expect(ok.status).toBe(201);
    const created = await ok.json();
    expect(created.name).toBe("Nova");

    const blank = await postAgent(new Request("http://x/api/agents", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ roomSlug: "coding", name: "  " }),
    }));
    expect(blank.status).toBe(400);

    const badColor = await postAgent(new Request("http://x/api/agents", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ roomSlug: "coding", name: "X", color: "blue" }),
    }));
    expect(badColor.status).toBe(400);

    const badRoom = await postAgent(new Request("http://x/api/agents", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ roomSlug: "nope", name: "X" }),
    }));
    expect(badRoom.status).toBe(400);
  });

  it("GET detail, PATCH, DELETE round-trip", async () => {
    tempDbEnv();
    const create = await postAgent(new Request("http://x/api/agents", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ roomSlug: "research", name: "Scout" }),
    }));
    const created = await create.json();

    const detail = await getAgentDetail(new Request("http://x"), { params: Promise.resolve({ id: created.id }) });
    expect(detail.status).toBe(200);
    const dj = await detail.json();
    expect(dj.agent.name).toBe("Scout");
    expect(dj.skillIds).toEqual([]);
    expect(dj.mcpTools).toEqual([]);

    const patched = await patchAgent(new Request("http://x", {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "haiku-x", enabled: false }),
    }), { params: Promise.resolve({ id: created.id }) });
    expect(patched.status).toBe(200);
    const pj = await patched.json();
    expect(pj.model).toBe("haiku-x");

    const missing = await getAgentDetail(new Request("http://x"), { params: Promise.resolve({ id: "nope" }) });
    expect(missing.status).toBe(404);

    const del = await deleteAgentRoute(new Request("http://x", { method: "DELETE" }), { params: Promise.resolve({ id: created.id }) });
    expect(del.status).toBe(200);
  });
});
