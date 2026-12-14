import { randomUUID } from "node:crypto";
import type { Db } from "../db";
import { getAgent } from "../agents";

export type McpTransport = "stdio" | "http";

export type CachedTool = {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
};

export type McpServerRow = {
  id: string;
  name: string;
  transport: McpTransport;
  command: string | null;
  args: string[];
  url: string | null;
  env: Record<string, string>;
  enabled: boolean;
  toolsCache: CachedTool[] | null;
  toolsCachedAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
};

type DbServer = {
  id: string;
  name: string;
  transport: string;
  command: string | null;
  args: string;
  url: string | null;
  env: string;
  enabled: number;
  tools_cache: string | null;
  tools_cached_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

function toServer(r: DbServer): McpServerRow {
  return {
    id: r.id,
    name: r.name,
    transport: r.transport as McpTransport,
    command: r.command,
    args: JSON.parse(r.args || "[]") as string[],
    url: r.url,
    env: JSON.parse(r.env || "{}") as Record<string, string>,
    enabled: r.enabled === 1,
    toolsCache: r.tools_cache ? (JSON.parse(r.tools_cache) as CachedTool[]) : null,
    toolsCachedAt: r.tools_cached_at,
    lastError: r.last_error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export const MCP_NAME_RE = /^[a-z0-9-]+$/;

export type CreateMcpServerInput = {
  name: string;
  transport: McpTransport;
  command?: string | null;
  args?: string[];
  url?: string | null;
  env?: Record<string, string>;
};

export function createMcpServer(db: Db, input: CreateMcpServerInput): McpServerRow {
  const name = input.name.trim();
  if (!MCP_NAME_RE.test(name)) {
    throw new Error("invalid server name: use lowercase letters, digits, and hyphens");
  }
  if (db.prepare("SELECT id FROM mcp_servers WHERE name = ?").get(name)) {
    throw new Error(`mcp server already exists: ${name}`);
  }
  if (input.transport === "stdio" && !input.command?.trim()) {
    throw new Error("stdio transport requires a command");
  }
  if (input.transport === "http") {
    if (!input.url?.trim()) {
      throw new Error("http transport requires a url");
    }
    try {
      new URL(input.url);
    } catch {
      throw new Error(`invalid url: ${input.url}`);
    }
  }
  const now = new Date().toISOString();
  const id = randomUUID();
  db.prepare(
    `INSERT INTO mcp_servers(id, name, transport, command, args, url, env, enabled, tools_cache, tools_cached_at, last_error, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, NULL, NULL, NULL, ?, ?)`,
  ).run(
    id,
    name,
    input.transport,
    input.command ?? null,
    JSON.stringify(input.args ?? []),
    input.url ?? null,
    JSON.stringify(input.env ?? {}),
    now,
    now,
  );
  return getMcpServer(db, id)!;
}

export function getMcpServer(db: Db, id: string): McpServerRow | undefined {
  const row = db.prepare("SELECT * FROM mcp_servers WHERE id = ?").get(id) as DbServer | undefined;
  return row ? toServer(row) : undefined;
}

export function getMcpServerByName(db: Db, name: string): McpServerRow | undefined {
  const row = db.prepare("SELECT * FROM mcp_servers WHERE name = ?").get(name) as DbServer | undefined;
  return row ? toServer(row) : undefined;
}

export function listMcpServers(db: Db): McpServerRow[] {
  return (db.prepare("SELECT * FROM mcp_servers ORDER BY name").all() as DbServer[]).map(toServer);
}

export function setMcpServerEnabled(db: Db, id: string, enabled: boolean): McpServerRow | undefined {
  if (!getMcpServer(db, id)) return undefined;
  db.prepare("UPDATE mcp_servers SET enabled = ?, updated_at = ? WHERE id = ?")
    .run(enabled ? 1 : 0, new Date().toISOString(), id);
  return getMcpServer(db, id);
}

export function deleteMcpServer(db: Db, id: string): "deleted" | "notfound" {
  if (!getMcpServer(db, id)) return "notfound";
  const tx = db.transaction(() => {
    db.prepare("DELETE FROM mcp_tool_assignments WHERE server_id = ?").run(id);
    db.prepare("DELETE FROM mcp_servers WHERE id = ?").run(id);
  });
  tx();
  return "deleted";
}

export function cacheServerTools(db: Db, id: string, tools: CachedTool[]): void {
  db.prepare("UPDATE mcp_servers SET tools_cache = ?, tools_cached_at = ?, last_error = NULL, updated_at = ? WHERE id = ?")
    .run(JSON.stringify(tools), new Date().toISOString(), new Date().toISOString(), id);
}

export function recordServerError(db: Db, id: string, message: string): void {
  db.prepare("UPDATE mcp_servers SET last_error = ?, updated_at = ? WHERE id = ?")
    .run(message, new Date().toISOString(), id);
}

export type McpAssignment = { serverId: string; serverName: string; toolName: string };

export function setAgentMcpTools(db: Db, agentId: string, list: { serverId: string; toolName: string }[]): McpAssignment[] {
  if (!getAgent(db, agentId)) throw new Error(`unknown agent: ${agentId}`);
  for (const a of list) {
    if (!a.toolName?.trim()) throw new Error("toolName must not be empty");
    const server = getMcpServer(db, a.serverId);
    if (!server) throw new Error(`unknown mcp server: ${a.serverId}`);
    if (server.toolsCache && !server.toolsCache.some((t) => t.name === a.toolName)) {
      throw new Error(`unknown tool ${a.toolName} for server ${server.name} (connect first)`);
    }
  }
  const seen = new Set<string>();
  const unique = list.filter((a) => {
    const k = `${a.serverId}\0${a.toolName}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const tx = db.transaction(() => {
    db.prepare("DELETE FROM mcp_tool_assignments WHERE agent_id = ?").run(agentId);
    const insert = db.prepare("INSERT INTO mcp_tool_assignments(agent_id, server_id, tool_name) VALUES (?, ?, ?)");
    for (const a of unique) insert.run(agentId, a.serverId, a.toolName);
  });
  tx();
  return getAgentMcpTools(db, agentId);
}

export function getAgentMcpTools(db: Db, agentId: string): McpAssignment[] {
  const rows = db
    .prepare(
      `SELECT a.server_id, s.name AS server_name, a.tool_name
       FROM mcp_tool_assignments a JOIN mcp_servers s ON s.id = a.server_id
       WHERE a.agent_id = ? ORDER BY s.name, a.tool_name`,
    )
    .all(agentId) as { server_id: string; server_name: string; tool_name: string }[];
  return rows.map((r) => ({ serverId: r.server_id, serverName: r.server_name, toolName: r.tool_name }));
}

/** Public shape: env values never leave the server, only key names. */
export function toPublicMcpServer(row: McpServerRow) {
  return {
    id: row.id,
    name: row.name,
    transport: row.transport,
    command: row.command,
    args: row.args,
    url: row.url,
    envKeys: Object.keys(row.env),
    enabled: row.enabled,
    tools: row.toolsCache,
    toolsCachedAt: row.toolsCachedAt,
    lastError: row.lastError,
  };
}
