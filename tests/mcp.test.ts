import { describe, it, expect } from "vitest";
import { McpServer } from "@modelcontextprotocol/server";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import * as z from "zod/v4";
import { openDb } from "../lib/db";
import { getRoomBySlug } from "../lib/rooms";
import { listAgentsByRoom } from "../lib/agents";
import { createProvider } from "../lib/providers/store";
import { createTask, getTask, listEvents } from "../lib/tasks/store";
import { runTask } from "../lib/orchestrator";
import {
  createMcpServer,
  listMcpServers,
  deleteMcpServer,
  setAgentMcpTools,
  getAgentMcpTools,
  cacheServerTools,
  getMcpServer,
} from "../lib/mcp/store";
import { connectAndCache, callAssignedTool, getAgentMcpSpecs } from "../lib/mcp/manager";
import type { ProviderAdapter, StreamEvent, Msg, ToolSpec } from "../lib/providers/types";
import type { ToolResult } from "../lib/tools/types";

function echoServer() {
  const server = new McpServer({ name: "echo-test", version: "1.0.0" });
  server.registerTool(
    "echo",
    {
      description: "Echo back text",
      inputSchema: z.object({ text: z.string() }),
    },
    async ({ text }) => ({ content: [{ type: "text", text: `echo:${text}` }] }),
  );
  return server;
}

describe("mcp store", () => {
  it("validates server names, CRUDs, cascades assignments on delete", () => {
    const db = openDb(":memory:");
    expect(() =>
      createMcpServer(db, { name: "Bad Name!", transport: "http", url: "http://x" }),
    ).toThrow(/name/);
    const srv = createMcpServer(db, { name: "echo-srv", transport: "http", url: "http://localhost:9/mcp" });
    expect(listMcpServers(db)).toHaveLength(1);
    const agent = listAgentsByRoom(db, getRoomBySlug(db, "coding")!.id)[0];
    setAgentMcpTools(db, agent.id, [{ serverId: srv.id, toolName: "echo" }]);
    expect(getAgentMcpTools(db, agent.id)).toEqual([
      { serverId: srv.id, serverName: "echo-srv", toolName: "echo" },
    ]);
    deleteMcpServer(db, srv.id);
    expect(getAgentMcpTools(db, agent.id)).toEqual([]);
    expect(getMcpServer(db, srv.id)).toBeUndefined();
    db.close();
  });
});

describe("mcp manager (in-memory transport)", () => {
  it("connectAndCache discovers tools; callAssignedTool invokes assigned tools only", async () => {
    const db = openDb(":memory:");
    const srv = createMcpServer(db, { name: "echo-srv", transport: "http", url: "http://localhost:9/mcp" });
    const agent = listAgentsByRoom(db, getRoomBySlug(db, "coding")!.id)[0];
    setAgentMcpTools(db, agent.id, [{ serverId: srv.id, toolName: "echo" }]);

    const mcpServer = echoServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.server.connect(serverTransport);

    const specs = await connectAndCache(db, srv.id, clientTransport);
    expect(specs.map((s) => s.name)).toEqual(["echo-srv.echo"]);
    expect(getMcpServer(db, srv.id)?.toolsCache?.[0]?.name).toBe("echo");

    const ok = await callAssignedTool(db, agent.id, "echo-srv.echo", { text: "hi" });
    expect(ok.isError).toBeFalsy();
    expect(ok.content).toContain("echo:hi");

    const denied = await callAssignedTool(db, agent.id, "echo-srv.nope", {});
    expect(denied.isError).toBe(true);
    expect(denied.content).toMatch(/not assigned/);

    db.close();
  });

  it("getAgentMcpSpecs serves cached specs without connecting", async () => {
    const db = openDb(":memory:");
    const srv = createMcpServer(db, { name: "cached-srv", transport: "http", url: "http://localhost:9/mcp" });
    cacheServerTools(db, srv.id, [
      { name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } },
    ]);
    const agent = listAgentsByRoom(db, getRoomBySlug(db, "research")!.id)[0];
    setAgentMcpTools(db, agent.id, [{ serverId: srv.id, toolName: "ping" }]);
    const { specs, warnings } = await getAgentMcpSpecs(db, agent.id);
    expect(warnings).toEqual([]);
    expect(specs.map((s) => s.name)).toEqual(["cached-srv.ping"]);
    db.close();
  });
});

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

describe("orchestrator MCP routing", () => {
  it("offers assigned MCP tools and routes calls to deps.mcpCall", async () => {
    const db = openDb(":memory:");
    createProvider(db, { name: "fake", kind: "anthropic", defaultModel: "m" });
    const room = getRoomBySlug(db, "coding")!;
    const agent = listAgentsByRoom(db, room.id)[0];
    const srv = createMcpServer(db, { name: "echo-srv", transport: "http", url: "http://localhost:9/mcp" });
    cacheServerTools(db, srv.id, [
      { name: "echo", description: "Echo", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
    ]);
    setAgentMcpTools(db, agent.id, [{ serverId: srv.id, toolName: "echo" }]);

    const t = createTask(db, { roomId: room.id, title: "echo please", agentId: agent.id });
    const fake = fakeAdapter([
      [{ type: "tool_call", id: "c1", name: "echo-srv.echo", arguments: '{"text":"hello"}' }],
      [{ type: "text", delta: "done" }],
    ]);
    const mcpCalls: string[] = [];
    await runTask(db, t.id, {
      adapterFor: () => fake.adapter,
      mcpCall: async (_db, agentId, name, args): Promise<ToolResult> => {
        mcpCalls.push(`${agentId}:${name}:${JSON.stringify(args)}`);
        return { content: "echo:hello" };
      },
    });
    expect(fake.calls[0].tools?.map((s) => s.name)).toContain("echo-srv.echo");
    expect(mcpCalls).toHaveLength(1);
    expect(mcpCalls[0]).toContain("echo-srv.echo");
    expect(getTask(db, t.id)?.status).toBe("done");
    db.close();
  });

  it("unavailable assigned server produces a warning note event and run continues", async () => {
    const db = openDb(":memory:");
    createProvider(db, { name: "fake", kind: "anthropic", defaultModel: "m" });
    const room = getRoomBySlug(db, "coding")!;
    const agent = listAgentsByRoom(db, room.id)[0];
    const srv = createMcpServer(db, {
      name: "broken-srv",
      transport: "stdio",
      command: "definitely-not-a-real-command-xyz-123",
    });
    setAgentMcpTools(db, agent.id, [{ serverId: srv.id, toolName: "whatever" }]);
    const t = createTask(db, { roomId: room.id, title: "needs broken srv", agentId: agent.id });
    const fake = fakeAdapter([[{ type: "text", delta: "no tools needed" }]]);
    await runTask(db, t.id, { adapterFor: () => fake.adapter });
    expect(getTask(db, t.id)?.status).toBe("done");
    const notes = listEvents(db, t.id).filter((e) => e.kind === "note");
    expect(notes.some((n) => String((n.content as any).text).includes("broken-srv"))).toBe(true);
    db.close();
  });
});
