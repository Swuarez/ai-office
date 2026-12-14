import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../lib/db";
import { getRoomBySlug } from "../lib/rooms";
import { listAgentsByRoom } from "../lib/agents";
import { createTask, getTask, setTaskStatus } from "../lib/tasks/store";
import { GET as getRooms } from "../app/api/rooms/route";
import { POST as postTask, GET as getTasks } from "../app/api/tasks/route";
import { GET as getTaskDetail } from "../app/api/tasks/[id]/route";
import { POST as postFollowup } from "../app/api/tasks/[id]/followup/route";
import { POST as postCancel } from "../app/api/tasks/[id]/cancel/route";
import { GET as getEvents } from "../app/api/events/route";
import { emitOfficeEvent } from "../lib/events";

afterEach(() => vi.unstubAllEnvs());

function tempDbEnv() {
  const p = join(mkdtempSync(join(tmpdir(), "aoff-m1api-")), "db.sqlite");
  vi.stubEnv("AI_OFFICE_DB", p);
  // deterministic: no env keys in route tests
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("OPENAI_API_KEY", "");
  return p;
}

async function waitForStatus(id: string, status: string, timeoutMs = 4000): Promise<any> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await getTaskDetail(new Request("http://x"), { params: Promise.resolve({ id }) });
    const json = await res.json();
    if (json.task?.status === status) return json;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`task ${id} never reached ${status}`);
}

describe("M1 API routes", () => {
  beforeEach(() => tempDbEnv());

  it("GET /api/rooms returns seeded rooms with agents", async () => {
    const res = await getRooms();
    const json = await res.json();
    expect(json.rooms.map((r: any) => r.slug)).toEqual(["coding", "content", "research"]);
    expect(json.rooms[0].agents).toHaveLength(1);
    expect(json.rooms[0].agents[0].status).toBe("idle");
    expect(json.rooms[0].agents[0].apiKey).toBeUndefined();
    expect(json.rooms[0].agents[0].systemPrompt).toBeUndefined();
  });

  it("POST /api/tasks creates and 201s; with no provider it fails with a clear error", async () => {
    const res = await postTask(new Request("http://x/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ roomSlug: "coding", title: "do a thing" }),
    }));
    expect(res.status).toBe(201);
    const created = await res.json();
    expect(created.title).toBe("do a thing");

    const detail = await waitForStatus(created.id, "failed");
    expect(detail.task.error).toMatch(/No provider configured/);
    expect(Array.isArray(detail.events)).toBe(true);
  });

  it("POST /api/tasks validates title and room", async () => {
    const blank = await postTask(new Request("http://x/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ roomSlug: "coding", title: "   " }),
    }));
    expect(blank.status).toBe(400);

    const badRoom = await postTask(new Request("http://x/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ roomSlug: "nope", title: "x" }),
    }));
    expect(badRoom.status).toBe(400);
  });

  it("GET /api/tasks?room=coding lists tasks for the room", async () => {
    const db = openDb();
    const room = getRoomBySlug(db, "coding")!;
    createTask(db, { roomId: room.id, title: "listed" });
    db.close();
    const res = await getTasks(new Request("http://x/api/tasks?room=coding"));
    const json = await res.json();
    expect(json.tasks.some((t: any) => t.title === "listed")).toBe(true);
    expect(json.tasks[0].events).toBeUndefined();
  });

  it("followup on a working task is 409; on a failed task requeues", async () => {
    const db = openDb();
    const room = getRoomBySlug(db, "coding")!;
    const agent = listAgentsByRoom(db, room.id)[0];
    const working = createTask(db, { roomId: room.id, title: "w", agentId: agent.id });
    setTaskStatus(db, working.id, "working");
    const failed = createTask(db, { roomId: room.id, title: "f" });
    setTaskStatus(db, failed.id, "failed", { error: "boom" });
    db.close();

    const conflict = await postFollowup(
      new Request("http://x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "more" }) }),
      { params: Promise.resolve({ id: working.id }) },
    );
    expect(conflict.status).toBe(409);

    const ok = await postFollowup(
      new Request("http://x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "more" }) }),
      { params: Promise.resolve({ id: failed.id }) },
    );
    expect(ok.status).toBe(200);
    const json = await ok.json();
    expect(["queued", "assigned", "working", "failed"]).toContain(json.status); // rerun may fail fast (no provider)
  });

  it("cancel on a queued task finalizes cancelled", async () => {    const db = openDb();
    const room = getRoomBySlug(db, "coding")!;
    const t = createTask(db, { roomId: room.id, title: "cancel-queued" });
    db.close();
    const res = await postCancel(new Request("http://x", { method: "POST" }), { params: Promise.resolve({ id: t.id }) });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.status).toBe("cancelled");
    const db2 = openDb();
    expect(getTask(db2, t.id)?.status).toBe("cancelled");
    db2.close();
  });

  it("SSE endpoint sends named office events clients listen for", async () => {
    const res = await getEvents(new Request("http://x/api/events"));
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    const first = dec.decode((await reader.read()).value);
    expect(first).toContain(": connected");
    emitOfficeEvent({ type: "task.updated", taskId: "abc", roomId: "r1" });
    const second = dec.decode((await reader.read()).value);
    expect(second).toContain("event: office");
    expect(second).toContain('"taskId":"abc"');
    await reader.cancel();
  });
});
