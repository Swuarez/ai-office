import { describe, it, expect } from "vitest";
import { openDb } from "../lib/db";
import { getRoomBySlug } from "../lib/rooms";
import { listAgentsByRoom, getAgent } from "../lib/agents";
import { createSkill, listSkills, deleteSkill, setAgentSkills, listSkillsForAgent } from "../lib/skills";
import { createProvider } from "../lib/providers/store";
import { createTask, getTask, listEvents } from "../lib/tasks/store";
import { runTask } from "../lib/orchestrator";
import type { ProviderAdapter, StreamEvent, Msg, ToolSpec } from "../lib/providers/types";

function fakeAdapter(script: StreamEvent[][]) {
  const calls: { messages: Msg[]; tools?: ToolSpec[] }[] = [];
  let i = 0;
  const adapter: ProviderAdapter = {
    async *streamChat(_cfg, messages, opts) {
      calls.push({ messages: messages.map((m) => ({ ...m })), tools: opts?.tools });
      const step = script[Math.min(i, script.length - 1)];
      i++;
      for (const e of step) yield e;
    },
    async listModels() { return []; },
  };
  return { adapter, calls };
}

describe("skills store", () => {
  it("CRUD + unique name + delete cascades assignments", () => {
    const db = openDb(":memory:");
    const agent = listAgentsByRoom(db, getRoomBySlug(db, "coding")!.id)[0];
    const s = createSkill(db, { name: "Deep reader", description: "reads carefully", prompt: "P1", toolAllowlist: ["file_read"] });
    expect(s.toolAllowlist).toEqual(["file_read"]);
    expect(() => createSkill(db, { name: "Deep reader", description: "dup", prompt: "P2" })).toThrow(/already exists/);
    setAgentSkills(db, agent.id, [s.id]);
    expect(listSkillsForAgent(db, agent.id).map((x) => x.id)).toEqual([s.id]);
    deleteSkill(db, s.id);
    expect(listSkills(db)).toHaveLength(0);
    expect(listSkillsForAgent(db, agent.id)).toHaveLength(0);
    db.close();
  });

  it("setAgentSkills rejects unknown ids without partial writes", () => {
    const db = openDb(":memory:");
    const agent = listAgentsByRoom(db, getRoomBySlug(db, "coding")!.id)[0];
    const s = createSkill(db, { name: "Ok", description: "", prompt: "P" });
    setAgentSkills(db, agent.id, [s.id]);
    expect(() => setAgentSkills(db, agent.id, [s.id, "bogus-id"])).toThrow(/unknown skill/);
    expect(listSkillsForAgent(db, agent.id).map((x) => x.id)).toEqual([s.id]); // unchanged
    db.close();
  });
});

describe("skill wiring in orchestrator", () => {
  function setup() {
    const db = openDb(":memory:");
    createProvider(db, { name: "fake", kind: "anthropic", defaultModel: "m" });
    const room = getRoomBySlug(db, "coding")!;
    const agent = listAgentsByRoom(db, room.id)[0];
    return { db, room, agent };
  }

  it("equipped skill prompt is appended to the system prompt", async () => {
    const { db, agent } = setup();
    const s = createSkill(db, { name: "Deep reader", description: "", prompt: "SKILL-PROMPT-X" });
    setAgentSkills(db, agent.id, [s.id]);
    const t = createTask(db, { roomId: agent.roomId, title: "read it", agentId: agent.id });
    const fake = fakeAdapter([[{ type: "text", delta: "done" }]]);
    await runTask(db, t.id, { adapterFor: () => fake.adapter });
    expect(fake.calls[0].messages[0].content).toContain("SKILL-PROMPT-X");
    expect(fake.calls[0].messages[0].content).toContain("## Skill: Deep reader");
    expect(getTask(db, t.id)?.status).toBe("done");
    db.close();
  });

  it("non-empty allowlist filters builtins; filtered-out tool call errors but run continues", async () => {    const { db, agent } = setup();
    const s = createSkill(db, { name: "Reader only", description: "", prompt: "P", toolAllowlist: ["file_read"] });
    setAgentSkills(db, agent.id, [s.id]);
    const t = createTask(db, { roomId: agent.roomId, title: "sneaky fetch", agentId: agent.id });
    const fake = fakeAdapter([
      [{ type: "tool_call", id: "c1", name: "web_fetch", arguments: '{"url":"https://example.com"}' }],
      [{ type: "text", delta: "understood, staying in scope" }],
    ]);
    await runTask(db, t.id, { adapterFor: () => fake.adapter });
    const offered = (fake.calls[0].tools ?? []).map((x) => x.name);
    expect(offered).toEqual(["file_read"]);
    const result = listEvents(db, t.id).find((e) => e.kind === "tool_result")!;
    expect((result.content as any).isError).toBe(true);
    expect((result.content as any).content).toMatch(/not available/);
    expect(getTask(db, t.id)?.status).toBe("done");
    db.close();
  });

  it("skill defaultModel applies when agent has no model override", async () => {
    const { db, agent } = setup();
    const s = createSkill(db, { name: "Fast model", description: "", prompt: "P", defaultModel: "skill-model-1" });
    setAgentSkills(db, agent.id, [s.id]);
    const t = createTask(db, { roomId: agent.roomId, title: "model check", agentId: agent.id });
    let seenModel: string | undefined;
    const adapter: ProviderAdapter = {
      async *streamChat(cfg) {
        seenModel = cfg.model;
        yield { type: "text", delta: "done" };
      },
      async listModels() { return []; },
    };
    await runTask(db, t.id, { adapterFor: () => adapter });
    expect(seenModel).toBe("skill-model-1");
    db.close();
  });
});
