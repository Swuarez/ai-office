import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Db } from "../db";
import type { ToolResult } from "../tools/types";
import type { ToolSpec } from "../providers/types";
import {
  cacheServerTools,
  getAgentMcpTools,
  getMcpServer,
  getMcpServerByName,
  recordServerError,
  type CachedTool,
  type McpServerRow,
} from "./store";

const CONNECT_TIMEOUT_MS = 10_000;

type AnyTransport = Parameters<Client["connect"]>[0];

const clients = new Map<string, Client>();

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms),
    ),
  ]);
}

function buildTransport(server: McpServerRow): AnyTransport {
  if (server.transport === "stdio") {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    Object.assign(env, server.env);
    return new StdioClientTransport({
      command: server.command ?? "",
      args: server.args,
      env,
    }) as AnyTransport;
  }
  return new StreamableHTTPClientTransport(new URL(server.url ?? "")) as AnyTransport;
}

async function getClient(db: Db, server: McpServerRow): Promise<Client> {
  const existing = clients.get(server.id);
  if (existing) return existing;
  const client = new Client({ name: "ai-office", version: "1.0.0" });
  try {
    await withTimeout(client.connect(buildTransport(server)), CONNECT_TIMEOUT_MS, `connect to ${server.name}`);
  } catch (err) {
    clients.delete(server.id);
    throw err;
  }
  clients.set(server.id, client);
  return client;
}

export async function disconnectServer(serverId: string): Promise<void> {
  const client = clients.get(serverId);
  if (!client) return;
  clients.delete(serverId);
  try {
    await client.close();
  } catch {
    // already gone
  }
}

function toSpecs(serverName: string, tools: CachedTool[]): ToolSpec[] {
  return tools.map((t) => ({
    name: `${serverName}.${t.name}`,
    description: t.description ?? "",
    parameters: (t.inputSchema as Record<string, unknown> | undefined) ?? { type: "object", properties: {} },
  }));
}

/**
 * Connect (or reuse the cached client), discover tools, cache them in DB.
 * Returns model-facing namespaced specs. `transportOverride` is for tests
 * (InMemoryTransport pair).
 */
export async function connectAndCache(
  db: Db,
  serverId: string,
  transportOverride?: AnyTransport,
): Promise<ToolSpec[]> {
  const server = getMcpServer(db, serverId);
  if (!server) throw new Error(`unknown mcp server: ${serverId}`);
  try {
    let client = clients.get(serverId);
    if (!client) {
      client = new Client({ name: "ai-office", version: "1.0.0" });
      await withTimeout(client.connect(transportOverride ?? buildTransport(server)), CONNECT_TIMEOUT_MS, `connect to ${server.name}`);
      clients.set(serverId, client);
    }
    const { tools } = await withTimeout(client.listTools(), CONNECT_TIMEOUT_MS, `list tools from ${server.name}`);
    const cached: CachedTool[] = tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema as unknown as Record<string, unknown> | undefined,
    }));
    cacheServerTools(db, serverId, cached);
    return toSpecs(server.name, cached);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    recordServerError(db, serverId, message);
    clients.delete(serverId);
    throw err;
  }
}

export type AgentSpecsResult = { specs: ToolSpec[]; warnings: string[] };

/** Assigned MCP tool specs for an agent, served from DB cache when present. */
export async function getAgentMcpSpecs(db: Db, agentId: string): Promise<AgentSpecsResult> {
  const assignments = getAgentMcpTools(db, agentId);
  const specs: ToolSpec[] = [];
  const warnings: string[] = [];
  const byServer = new Map<string, string[]>();
  for (const a of assignments) {
    const list = byServer.get(a.serverId) ?? [];
    list.push(a.toolName);
    byServer.set(a.serverId, list);
  }
  for (const [serverId, toolNames] of byServer) {
    const server = getMcpServer(db, serverId);
    if (!server) continue;
    if (!server.enabled) {
      warnings.push(`MCP server ${server.name} unavailable: disabled`);
      continue;
    }
    let tools = server.toolsCache;
    if (!tools) {
      try {
        await connectAndCache(db, serverId);
        tools = getMcpServer(db, serverId)?.toolsCache ?? [];
      } catch (err) {
        warnings.push(`MCP server ${server.name} unavailable: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
    }
    const wanted = new Set(toolNames);
    specs.push(...toSpecs(server.name, (tools ?? []).filter((t) => wanted.has(t.name))));
  }
  return { specs, warnings };
}

/** Call an assigned MCP tool by namespaced name (`server.tool`, split on first dot). */
export async function callAssignedTool(
  db: Db,
  agentId: string,
  namespaced: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const dot = namespaced.indexOf(".");
  if (dot <= 0) return { content: `invalid tool name: ${namespaced}`, isError: true };
  const serverName = namespaced.slice(0, dot);
  const toolName = namespaced.slice(dot + 1);
  const assignments = getAgentMcpTools(db, agentId);
  const assignment = assignments.find((a) => a.serverName === serverName && a.toolName === toolName);
  if (!assignment) {
    return { content: `tool not assigned to this agent: ${namespaced}`, isError: true };
  }
  const server = getMcpServerByName(db, serverName);
  if (!server) {
    return { content: `tool not assigned to this agent: ${namespaced}`, isError: true };
  }
  if (!server.enabled) {
    return { content: `mcp server disabled: ${serverName}`, isError: true };
  }
  try {
    const client = await getClient(db, server);
    const call = client.callTool({ name: toolName, arguments: args }, { signal });
    const result = await withTimeout(call, CONNECT_TIMEOUT_MS, `call ${namespaced}`);
    const parts: string[] = [];
    for (const item of result.content ?? []) {
      if (item.type === "text") parts.push(item.text);
      else parts.push(JSON.stringify(item));
    }
    return { content: parts.join("\n"), isError: !!result.isError };
  } catch (err) {
    return {
      content: `mcp tool ${namespaced} failed: ${err instanceof Error ? err.message : String(err)}`,
      isError: true,
    };
  }
}
