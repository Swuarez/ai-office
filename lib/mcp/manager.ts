import { existsSync } from "node:fs";
import { join } from "node:path";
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

const DEFAULT_TIMEOUT_MS = 10_000;

type AnyTransport = Parameters<Client["connect"]>[0];

const clients = new Map<string, Client>();
const connecting = new Map<string, Promise<Client>>();

async function raceTimeout<T>(p: Promise<T>, ms: number, label: string, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject((signal as AbortSignal | undefined)?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); resolve(v); },
      (e) => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); reject(e); },
    );
  });
}

/**
 * On clean machines there is no system npx/npm. When the desktop shell
 * provides a bundled Node (AI_OFFICE_NODE_DIR), rewrite bare `npx`/`npm`
 * commands to `<nodeDir>/node.exe <nodeDir>/lib/node_modules/npm/bin/<cli>.js`
 * so stdio spawns work without a system Node install.
 */
export function resolveStdioCommand(
  command: string,
  args: string[],
  nodeDir?: string,
): { command: string; args: string[] } {
  const base = (command.split(/[\\/]/).pop() ?? "").toLowerCase().replace(/\.(cmd|exe|ps1)$/, "");
  if ((base === "npx" || base === "npm") && nodeDir) {
    const cli = join(nodeDir, "lib", "node_modules", "npm", "bin", base === "npx" ? "npx-cli.js" : "npm-cli.js");
    if (existsSync(cli)) {
      return { command: join(nodeDir, "node.exe"), args: [cli, ...args] };
    }
  }
  return { command, args };
}

function buildTransport(server: McpServerRow): AnyTransport {
  if (server.transport === "stdio") {
    // Only the server's configured env; the SDK merges its safe-default
    // whitelist (PATH etc.) — never hand subprocesses our full env (API keys!).
    const { command, args } = resolveStdioCommand(
      server.command ?? "",
      server.args,
      process.env.AI_OFFICE_NODE_DIR?.trim() || undefined,
    );
    return new StdioClientTransport({
      command,
      args,
      env: server.env,
    }) as AnyTransport;
  }
  return new StreamableHTTPClientTransport(new URL(server.url ?? "")) as AnyTransport;
}

async function ensureClient(
  server: McpServerRow,
  transportOverride?: AnyTransport,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Client> {
  const existing = clients.get(server.id);
  if (existing) return existing;
  const inFlight = connecting.get(server.id);
  if (inFlight) return inFlight;
  let promise: Promise<Client> | undefined;
  const run = async (): Promise<Client> => {
    const client = new Client({ name: "ai-office", version: "1.0.0" });
    try {
      await raceTimeout(
        client.connect(transportOverride ?? buildTransport(server)),
        timeoutMs,
        `connect to ${server.name}`,
        signal,
      );
    } catch (err) {
      await client.close().catch(() => {});
      throw err;
    }
    // Respect a disconnect that happened while connecting.
    if (connecting.get(server.id) === promise) {
      clients.set(server.id, client);
    } else {
      await client.close().catch(() => {});
    }
    return client;
  };
  promise = run();
  connecting.set(server.id, promise);
  try {
    return await promise;
  } finally {
    if (connecting.get(server.id) === promise) connecting.delete(server.id);
  }
}

export async function disconnectServer(serverId: string): Promise<void> {
  connecting.delete(serverId);
  const client = clients.get(serverId);
  clients.delete(serverId);
  if (client) {
    try {
      await client.close();
    } catch {
      // already gone
    }
  }
}

/**
 * Encode a namespaced tool name (`server.tool`) for providers that only
 * allow [A-Za-z0-9_-] in tool names (Anthropic/OpenAI). Reversible via a
 * per-run map in the orchestrator: `_`→`__`, `.`→`_d`, other→`_x`, joined by `_`.
 */
export function encodeToolName(namespaced: string): string {
  const enc = (s: string) =>
    s.replace(/_/g, "__").replace(/\./g, "_d").replace(/[^A-Za-z0-9_-]/g, "_x");
  const dot = namespaced.indexOf(".");
  if (dot < 0) return enc(namespaced);
  return `${enc(namespaced.slice(0, dot))}_${enc(namespaced.slice(dot + 1))}`;
}

function toSpecs(serverName: string, tools: CachedTool[]): ToolSpec[] {  return tools.map((t) => ({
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
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<ToolSpec[]> {
  const server = getMcpServer(db, serverId);
  if (!server) throw new Error(`unknown mcp server: ${serverId}`);
  if (!server.enabled) throw new Error(`mcp server disabled: ${server.name}`);
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    const client = await ensureClient(server, transportOverride, opts?.signal, timeoutMs);
    const { tools } = await raceTimeout(client.listTools(), timeoutMs, `list tools from ${server.name}`, opts?.signal);
    const cached: CachedTool[] = tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema as unknown as Record<string, unknown> | undefined,
    }));
    cacheServerTools(db, serverId, cached);
    return toSpecs(server.name, cached);
  } catch (err) {
    recordServerError(db, serverId, err instanceof Error ? err.message : String(err));
    await disconnectServer(serverId);
    throw err;
  }
}

export type AgentSpecsResult = { specs: ToolSpec[]; warnings: string[] };

/** Assigned MCP tool specs for an agent, served from DB cache when present. */
export async function getAgentMcpSpecs(
  db: Db,
  agentId: string,
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<AgentSpecsResult> {
  const assignments = getAgentMcpTools(db, agentId);
  const warnings: string[] = [];
  const byServer = new Map<string, string[]>();
  for (const a of assignments) {
    const list = byServer.get(a.serverId) ?? [];
    list.push(a.toolName);
    byServer.set(a.serverId, list);
  }
  const perServer = await Promise.all(
    [...byServer.entries()].map(async ([serverId, toolNames]): Promise<ToolSpec[]> => {
      const server = getMcpServer(db, serverId);
      if (!server) return [];
      if (!server.enabled) {
        warnings.push(`MCP server ${server.name} unavailable: disabled`);
        return [];
      }
      let tools = server.toolsCache;
      if (!tools) {
        try {
          await connectAndCache(db, serverId, undefined, opts);
          tools = getMcpServer(db, serverId)?.toolsCache ?? [];
        } catch (err) {
          warnings.push(`MCP server ${server.name} unavailable: ${err instanceof Error ? err.message : String(err)}`);
          return [];
        }
      }
      const wanted = new Set(toolNames);
      return toSpecs(server.name, (tools ?? []).filter((t) => wanted.has(t.name)));
    }),
  );
  return { specs: perServer.flat(), warnings };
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
    const client = await ensureClient(server, undefined, signal);
    const result = await raceTimeout(
      client.callTool({ name: toolName, arguments: args }),
      DEFAULT_TIMEOUT_MS,
      `call ${namespaced}`,
      signal,
    );
    const parts: string[] = [];
    for (const item of result.content ?? []) {
      if (item.type === "text") parts.push(item.text);
      else if (item.type === "image") parts.push("[image content omitted]");
      else if (item.type === "resource") parts.push(`[resource: ${(item as { resource?: { name?: string } }).resource?.name ?? "unnamed"}]`);
      else parts.push(JSON.stringify(item));
    }
    const structured = (result as { structuredContent?: unknown }).structuredContent;
    if (structured !== undefined) parts.push(JSON.stringify(structured));
    return { content: parts.join("\n"), isError: !!result.isError };
  } catch (err) {
    // Evict the (possibly dead/hung) client so the next call reconnects,
    // and make sure its transport/process is actually closed.
    await disconnectServer(server.id);
    return {
      content: `mcp tool ${namespaced} failed: ${err instanceof Error ? err.message : String(err)}`,
      isError: true,
    };
  }
}
