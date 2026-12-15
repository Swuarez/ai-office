import { describe, it, expect } from "vitest";
import { join } from "node:path";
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
import { connectAndCache, callAssignedTool, getAgentMcpSpecs, resolveStdioCommand } from "../lib/mcp/manager";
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

describe("resolveStdioCommand", () => {
  it("rewrites bare npx/npm to bundled node + cli.js when present", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "aoff-node-"));
    const cliDir = join(dir, "lib", "node_modules", "npm", "bin");
    mkdirSync(cliDir, { recursive: true });
    writeFileSync(join(cliDir, "npx-cli.js"), "");
    const r = resolveStdioCommand("npx", ["-y", "some-pkg"], dir);
    expect(r.command).toBe(join(dir, "node.exe"));
    expect(r.args[0]).toContain("npx-cli.js");
    expect(r.args.slice(1)).toEqual(["-y", "some-pkg"]);
    // non-npm commands pass through untouched
    expect(resolveStdioCommand("python", ["s.py"], dir)).toEqual({ command: "python", args: ["s.py"] });
    // no bundled layout -> unchanged
    expect(resolveStdioCommand("npx", [], join(tmpdir(), "aoff-nonexistent-xyz"))).toEqual({ command: "npx", args: [] });
  });
});

describe("orchestrator MCP routing", () => {  it("offers assigned MCP tools and routes calls to deps.mcpCall", async () => {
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
      [{ type: "tool_call", id: "c1", name: "echo-srv_echo", arguments: '{"text":"hello"}' }],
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
    // Provider-facing spec name is encoded (no dot — providers reject dots)
    expect(fake.calls[0].tools?.map((s) => s.name)).toContain("echo-srv_echo");
    expect(fake.calls[0].tools?.every((s) => !s.name.includes("."))).toBe(true);
    // Routing decodes back to the namespaced name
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

describe("mcp manager robustness", () => {
  it("hung stdio server: connect times out quickly, error recorded, no hang", async () => {
    const { writeFileSync } = await import("node:fs");
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const script = join(mkdtempSync(join(tmpdir(), "aoff-hung-")), "hung.mjs");
    writeFileSync(script, "process.stdin.resume(); setInterval(() => {}, 1000);\n");
    const db = openDb(":memory:");
    const srv = createMcpServer(db, { name: "hung-srv", transport: "stdio", command: process.execPath, args: [script] });
    const start = Date.now();
    await expect(connectAndCache(db, srv.id, undefined, { timeoutMs: 900 })).rejects.toThrow(/timed out/);
    expect(Date.now() - start).toBeLessThan(5000);
    expect(getMcpServer(db, srv.id)?.lastError).toMatch(/timed out/);
    db.close();
  }, 20000);

  it("concurrent connectAndCache calls share one connection", async () => {
    const db = openDb(":memory:");
    const srv = createMcpServer(db, { name: "echo-srv2", transport: "http", url: "http://localhost:9/mcp" });
    const mcpServer = echoServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.server.connect(serverTransport);
    const [a, b] = await Promise.all([
      connectAndCache(db, srv.id, clientTransport),
      connectAndCache(db, srv.id, clientTransport),
    ]);
    expect(a.map((s) => s.name)).toEqual(["echo-srv2.echo"]);
    expect(b.map((s) => s.name)).toEqual(["echo-srv2.echo"]);
    db.close();
  });

  it("connectAndCache rejects disabled servers", async () => {
    const { setMcpServerEnabled } = await import("../lib/mcp/store");
    const db = openDb(":memory:");
    const srv = createMcpServer(db, { name: "off-srv", transport: "http", url: "http://localhost:9/mcp" });
    setMcpServerEnabled(db, srv.id, false);
    await expect(connectAndCache(db, srv.id)).rejects.toThrow(/disabled/);
    db.close();
  });

  it("structuredContent is surfaced to the model", async () => {
    const db = openDb(":memory:");
    const srv = createMcpServer(db, { name: "struct-srv", transport: "http", url: "http://localhost:9/mcp" });
    const agent = listAgentsByRoom(db, getRoomBySlug(db, "coding")!.id)[0];
    setAgentMcpTools(db, agent.id, [{ serverId: srv.id, toolName: "calc" }]);
    const mcpServer = new McpServer({ name: "struct-test", version: "1.0.0" });
    mcpServer.registerTool(
      "calc",
      { description: "calc", inputSchema: z.object({ n: z.number() }) },
      async () => ({
        content: [{ type: "text", text: "done" }],
        structuredContent: { answer: 42 },
      }),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.server.connect(serverTransport);
    await connectAndCache(db, srv.id, clientTransport);
    const res = await callAssignedTool(db, agent.id, "struct-srv.calc", { n: 7 });
    expect(res.content).toContain("42");
    db.close();
  });
});
