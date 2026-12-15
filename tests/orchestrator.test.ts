import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../lib/db";
import { getRoomBySlug } from "../lib/rooms";
import { listAgentsByRoom } from "../lib/agents";
import { createProvider } from "../lib/providers/store";
import { setSettings } from "../lib/settings";
import { createTask, claimNextTask, getTask, listEvents, appendEvent, setTaskStatus } from "../lib/tasks/store";
import { runTask, cancelTask, kickRoom } from "../lib/orchestrator";
import type { ProviderAdapter, StreamEvent, Msg } from "../lib/providers/types";

type Script = Array<StreamEvent[] | Error>;

function fakeAdapter(script: Script, opts?: { gateFirstCall?: Promise<void> }) {
  const calls: Msg[][] = [];
  let i = 0;
  const adapter: ProviderAdapter = {
    async *streamChat(_cfg, messages) {
      calls.push(messages.map((m) => ({ ...m })));
      const step = script[Math.min(i, script.length - 1)];
      const first = i === 0;
      i++;
      if (first && opts?.gateFirstCall) await opts.gateFirstCall;
      if (step instanceof Error) throw step;
      for (const e of step) yield e;
    },
    async listModels() { return []; },
  };
  return { adapter, calls, callCount: () => i };
}

async function waitFor(fn: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("waitFor timed out");
}

function setup(withProvider = true) {
  const db = openDb(":memory:");
  const ws = mkdtempSync(join(tmpdir(), "aoff-orch-"));
  setSettings(db, { workspacePath: ws, maxStepsPerTask: 12 });
  const room = getRoomBySlug(db, "coding")!;
  const agent = listAgentsByRoom(db, room.id)[0];
  if (withProvider) {
    createProvider(db, { name: "fake", kind: "anthropic", defaultModel: "m" });
  }
  const newTask = (title: string, agentId?: string) =>
    createTask(db, { roomId: room.id, title, ...(agentId ? { agentId } : {}) });
  return { db, room, agent, newTask };
}

describe("orchestrator runTask", () => {
  it("happy path: tool call then final text -> done with result + events", async () => {
    const { db, agent, newTask } = setup();
    const t = newTask("list files", agent.id);
    const fake = fakeAdapter([
      [{ type: "tool_call", id: "c1", name: "file_list", arguments: "{}" }],
      [{ type: "text", delta: "All done." }, { type: "done", usage: { inputTokens: 5, outputTokens: 2 } }],
    ]);
    await runTask(db, t.id, { adapterFor: () => fake.adapter });
    const done = getTask(db, t.id)!;
    expect(done.status).toBe("done");
    expect(done.result).toBe("All done.");
    expect(done.stepsUsed).toBe(2);
    expect(done.inputTokens).toBe(5);
    const kinds = listEvents(db, t.id).map((e) => e.kind);
    expect(kinds).toContain("tool_call");
    expect(kinds).toContain("tool_result");
    db.close();
  });

  it("step cap: always-tool model fails at the cap", async () => {
    const { db, agent, newTask } = setup();
    setSettings(db, { maxStepsPerTask: 3 });
    const t = newTask("loop forever", agent.id);
    const fake = fakeAdapter([
      [{ type: "tool_call", id: "c1", name: "task_note", arguments: '{"text":"x"}' }],
    ]);
    await runTask(db, t.id, { adapterFor: () => fake.adapter });
    const failed = getTask(db, t.id)!;
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/step limit/);
    expect(fake.callCount()).toBe(3);
    db.close();
  });

  it("provider error mid-loop fails the task and the agent claims the next queued task", async () => {
    const { db, agent, newTask } = setup();
    const t1 = newTask("first", agent.id);
    const t2 = newTask("second"); // queued, unassigned
    const fake = fakeAdapter([
      [{ type: "tool_call", id: "c1", name: "task_note", arguments: '{"text":"working"}' }],
      new Error("provider exploded"),
      [{ type: "text", delta: "second done" }],
    ]);
    await runTask(db, t1.id, { adapterFor: () => fake.adapter });
    expect(getTask(db, t1.id)?.status).toBe("failed");
    await waitFor(() => getTask(db, t2.id)?.status === "done");
    expect(getTask(db, t2.id)?.result).toBe("second done");
    db.close();
  });

  it("no provider configured -> failed with clear error, adapter never called", async () => {
    const { db, agent, newTask } = setup(false);
    const t = newTask("no provider", agent.id);
    const fake = fakeAdapter([[{ type: "text", delta: "never" }]]);
    await runTask(db, t.id, { adapterFor: () => fake.adapter });
    const failed = getTask(db, t.id)!;
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/No provider configured/);
    expect(fake.callCount()).toBe(0);
    db.close();
  });

  it("concurrent runTask calls run the task only once", async () => {
    const { db, agent, newTask } = setup();
    const t = newTask("once", agent.id);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const fake = fakeAdapter(
      [
        [{ type: "text", delta: "done text" }],
      ],
      { gateFirstCall: gate },
    );
    const p1 = runTask(db, t.id, { adapterFor: () => fake.adapter });
    const p2 = runTask(db, t.id, { adapterFor: () => fake.adapter });
    release();
    await Promise.all([p1, p2]);
    expect(fake.callCount()).toBe(1);
    expect(getTask(db, t.id)?.status).toBe("done");
    db.close();
  });

  it("cancel while working finalizes as cancelled", async () => {
    const { db, agent, newTask } = setup();
    const t = newTask("cancel me", agent.id);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const fake = fakeAdapter([[{ type: "text", delta: "late" }]], { gateFirstCall: gate });
    const p = runTask(db, t.id, { adapterFor: () => fake.adapter });
    await waitFor(() => getTask(db, t.id)?.status === "working");
    cancelTask(db, t.id);
    release();
    await p;
    expect(getTask(db, t.id)?.status).toBe("cancelled");
    db.close();
  });

  it("follow-up run receives prior transcript digest", async () => {
    const { db, agent, newTask } = setup();
    const t = newTask("first task", agent.id);
    const fake1 = fakeAdapter([[{ type: "text", delta: "FIRST-RESULT" }]]);
    await runTask(db, t.id, { adapterFor: () => fake1.adapter });
    expect(getTask(db, t.id)?.status).toBe("done");

    appendEvent(db, t.id, "followup", { text: "again please" });
    setTaskStatus(db, t.id, "queued", { error: null });
    const claimed = claimNextTask(db, agent.id);
    expect(claimed?.id).toBe(t.id);

    const fake2 = fakeAdapter([[{ type: "text", delta: "SECOND" }]]);
    await runTask(db, t.id, { adapterFor: () => fake2.adapter });
    const seen = JSON.stringify(fake2.calls[0]);
    expect(seen).toContain("FIRST-RESULT");
    expect(seen).toContain("again please");
    expect(getTask(db, t.id)?.result).toBe("SECOND");
    db.close();
  });

  it("kickRoom claims queued tasks for idle agents", async () => {
    const { db, room, newTask } = setup();
    const t = newTask("via kick");
    const fake = fakeAdapter([[{ type: "text", delta: "kicked done" }]]);
    kickRoom(db, room.id, { adapterFor: () => fake.adapter });
    await waitFor(() => getTask(db, t.id)?.status === "done");
    expect(getTask(db, t.id)?.result).toBe("kicked done");
    db.close();
  });

  it("kickRoom requeues stale working tasks with no live run, then runs them", async () => {
    const { db, room, agent, newTask } = setup();
    const t = newTask("stale", agent.id);
    claimNextTask(db, agent.id);
    setTaskStatus(db, t.id, "working"); // simulate crash leftover: working, no controller
    const fake = fakeAdapter([[{ type: "text", delta: "recovered" }]]);
    kickRoom(db, room.id, { adapterFor: () => fake.adapter });
    await waitFor(() => getTask(db, t.id)?.status === "done");
    expect(getTask(db, t.id)?.result).toBe("recovered");
    db.close();
  });

  it("cancel on a controller-less working task finalizes cancelled immediately", async () => {
    const { db, agent, newTask } = setup();
    const t = newTask("orphan working", agent.id);
    setTaskStatus(db, t.id, "working");
    const ok = cancelTask(db, t.id);
    expect(ok).toBe(true);
    expect(getTask(db, t.id)?.status).toBe("cancelled");
    db.close();
  });

  it("explicit-agent task starts via kickRoom (assigned-creation regression)", async () => {    const { db, room, agent, newTask } = setup();
    const t = newTask("preset agent", agent.id);
    expect(t.status).toBe("queued");
    const fake = fakeAdapter([[{ type: "text", delta: "preset done" }]]);
    kickRoom(db, room.id, { adapterFor: () => fake.adapter });
    await waitFor(() => getTask(db, t.id)?.status === "done");
    expect(getTask(db, t.id)?.result).toBe("preset done");
    db.close();
  });

  it("token budget breach fails the run before executing tools", async () => {
    const { db, agent, newTask } = setup();
    setSettings(db, { maxTokensPerTask: 10 });
    const t = newTask("expensive", agent.id);
    const fake = fakeAdapter([
      [
        { type: "tool_call", id: "c1", name: "task_note", arguments: '{"text":"hi"}' },
        { type: "done", usage: { inputTokens: 8, outputTokens: 5 } },
      ],
    ]);
    await runTask(db, t.id, { adapterFor: () => fake.adapter });
    const failed = getTask(db, t.id)!;
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/token budget/);
    expect(listEvents(db, t.id).some((e) => e.kind === "tool_result")).toBe(false);
    db.close();
  });

  it("truncates oversized tool results fed to the model", async () => {
    const { db, agent, newTask } = setup();
    const ws = getSettingsWs(db);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(ws, "big.txt"), Array.from({ length: 3000 }, (_, i) => `line ${i} ${"x".repeat(20)}`).join("\n"));
    const t = newTask("read big", agent.id);
    const fake = fakeAdapter([
      [{ type: "tool_call", id: "c1", name: "file_read", arguments: '{"path":"big.txt"}' }],
      [{ type: "text", delta: "done" }],
    ]);
    await runTask(db, t.id, { adapterFor: () => fake.adapter });
    expect(getTask(db, t.id)?.status).toBe("done");
    const toolMsg = fake.calls[1].find((m) => m.role === "tool")!;
    expect(toolMsg.content.length).toBeLessThan(40000);
    expect(toolMsg.content).toContain("[truncated");
    db.close();
  });

  it("more than 8 tool calls in one step: excess get error results, run continues", async () => {
    const { db, agent, newTask } = setup();
    const t = newTask("many calls", agent.id);
    const nine = Array.from({ length: 9 }, (_, i) => ({
      type: "tool_call" as const,
      id: `c${i}`,
      name: "task_note",
      arguments: '{"text":"n"}',
    }));
    const fake = fakeAdapter([nine, [{ type: "text", delta: "ok" }]]);
    await runTask(db, t.id, { adapterFor: () => fake.adapter });
    expect(getTask(db, t.id)?.status).toBe("done");
    const results = listEvents(db, t.id).filter((e) => e.kind === "tool_result");
    expect(results).toHaveLength(9);
    expect((results[8].content as any).isError).toBe(true);
    expect((results[8].content as any).content).toMatch(/too many/);
    db.close();
  });

  it("kickAllRooms resumes stale working tasks across rooms (startup recovery)", async () => {
    const { db, room, agent, newTask } = setup();
    const research = getRoomBySlug(db, "research")!;
    const researchAgent = listAgentsByRoom(db, research.id)[0];
    const t1 = newTask("stale coding", agent.id);
    claimNextTask(db, agent.id);
    setTaskStatus(db, t1.id, "working");
    const t2 = createTask(db, { roomId: research.id, title: "stale research", agentId: researchAgent.id });
    claimNextTask(db, researchAgent.id);
    setTaskStatus(db, t2.id, "working");

    const fake = fakeAdapter([
      [{ type: "text", delta: "recovered coding" }],
      [{ type: "text", delta: "recovered research" }],
    ]);
    const { kickAllRooms } = await import("../lib/orchestrator");
    kickAllRooms(db, { adapterFor: () => fake.adapter });
    await waitFor(() => getTask(db, t1.id)?.status === "done" && getTask(db, t2.id)?.status === "done");
    const results = [getTask(db, t1.id)?.result, getTask(db, t2.id)?.result].sort();
    expect(results).toEqual(["recovered coding", "recovered research"]);
    db.close();
  });
});

function getSettingsWs(db: ReturnType<typeof setup>["db"]): string {
  // setup() sets workspacePath via setSettings; read it back through a fresh query
  const row = db.prepare("SELECT value FROM settings WHERE key = 'workspacePath'").get() as { value: string };
  return row.value;
}
