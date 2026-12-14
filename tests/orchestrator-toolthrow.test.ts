import { describe, it, expect, vi } from "vitest";

vi.mock("../lib/tools", () => {
  const boom = {
    name: "boom_tool",
    description: "always throws",
    parameters: { type: "object", properties: {} },
    execute: async () => {
      throw new Error("kaboom");
    },
  };
  return {
    M1_TOOLS: [boom],
    getTool: (name: string) => (name === "boom_tool" ? boom : undefined),
  };
});

import { openDb } from "../lib/db";
import { getRoomBySlug } from "../lib/rooms";
import { listAgentsByRoom } from "../lib/agents";
import { createProvider } from "../lib/providers/store";
import { createTask, getTask, listEvents } from "../lib/tasks/store";
import { runTask } from "../lib/orchestrator";
import type { ProviderAdapter, StreamEvent } from "../lib/providers/types";

function fakeAdapter(script: StreamEvent[][]): ProviderAdapter {
  let i = 0;
  return {
    async *streamChat() {
      const step = script[Math.min(i, script.length - 1)];
      i++;
      for (const e of step) yield e;
    },
    async listModels() { return []; },
  };
}

describe("throwing tool does not kill the run", () => {
  it("converts tool exceptions into error results and continues", async () => {
    const db = openDb(":memory:");
    const room = getRoomBySlug(db, "coding")!;
    const agent = listAgentsByRoom(db, room.id)[0];
    createProvider(db, { name: "fake", kind: "anthropic", defaultModel: "m" });
    const t = createTask(db, { roomId: room.id, title: "boom task", agentId: agent.id });
    const adapter = fakeAdapter([
      [{ type: "tool_call", id: "c1", name: "boom_tool", arguments: "{}" }],
      [{ type: "text", delta: "recovered" }],
    ]);
    await runTask(db, t.id, { adapterFor: () => adapter });
    const done = getTask(db, t.id)!;
    expect(done.status).toBe("done");
    expect(done.result).toBe("recovered");
    const result = listEvents(db, t.id).find((e) => e.kind === "tool_result")!;
    expect((result.content as any).isError).toBe(true);
    expect((result.content as any).content).toContain("kaboom");
    db.close();
  });
});
