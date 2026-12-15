import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureSeed } from "./seed";

export type Db = DatabaseSync & {
  transaction: <A extends unknown[], T>(fn: (...args: A) => T) => (...args: A) => T;
};

export function dataDir(): string {
  return process.env.AI_OFFICE_DATA_DIR?.trim() || process.cwd();
}

export function dbPath(): string {
  const override = process.env.AI_OFFICE_DB?.trim();
  if (override) return override;
  return process.env.AI_OFFICE_DATA_DIR?.trim()
    ? join(dataDir(), "ai-office.db")
    : join(process.cwd(), "data", "ai-office.db");
}

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS settings (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS providers (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     kind TEXT NOT NULL,
     base_url TEXT,
     api_key TEXT,
     default_model TEXT,
     enabled INTEGER NOT NULL DEFAULT 1,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS rooms (
     id TEXT PRIMARY KEY,
     slug TEXT UNIQUE NOT NULL,
     name TEXT NOT NULL,
     goal TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS agents (
     id TEXT PRIMARY KEY,
     room_id TEXT NOT NULL REFERENCES rooms(id),
     name TEXT NOT NULL,
     role TEXT,
     system_prompt TEXT,
     provider_id TEXT,
     model TEXT,
     color TEXT,
     enabled INTEGER NOT NULL DEFAULT 1,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS tasks (
     id TEXT PRIMARY KEY,
     room_id TEXT NOT NULL REFERENCES rooms(id),
     title TEXT NOT NULL,
     description TEXT,
     status TEXT NOT NULL,
     assigned_agent_id TEXT REFERENCES agents(id),
     result TEXT,
     error TEXT,
     steps_used INTEGER NOT NULL DEFAULT 0,
     input_tokens INTEGER,
     output_tokens INTEGER,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS task_events (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     task_id TEXT NOT NULL REFERENCES tasks(id),
     kind TEXT NOT NULL,
     content TEXT NOT NULL,
     created_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS skills (
     id TEXT PRIMARY KEY,
     name TEXT UNIQUE NOT NULL,
     description TEXT,
     prompt TEXT,
     tool_allowlist TEXT NOT NULL DEFAULT '[]',
     default_model TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS agent_skills (
     agent_id TEXT NOT NULL REFERENCES agents(id),
     skill_id TEXT NOT NULL REFERENCES skills(id),
     PRIMARY KEY (agent_id, skill_id)
   )`,
  `CREATE TABLE IF NOT EXISTS mcp_servers (
     id TEXT PRIMARY KEY,
     name TEXT UNIQUE NOT NULL,
     transport TEXT NOT NULL,
     command TEXT,
     args TEXT NOT NULL DEFAULT '[]',
     url TEXT,
     env TEXT NOT NULL DEFAULT '{}',
     enabled INTEGER NOT NULL DEFAULT 1,
     tools_cache TEXT,
     tools_cached_at TEXT,
     last_error TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS mcp_tool_assignments (
     agent_id TEXT NOT NULL REFERENCES agents(id),
     server_id TEXT NOT NULL REFERENCES mcp_servers(id),
     tool_name TEXT NOT NULL,
     PRIMARY KEY (agent_id, server_id, tool_name)
   )`,
  `CREATE TABLE IF NOT EXISTS brain_notes (
     path TEXT PRIMARY KEY,
     title TEXT NOT NULL,
     type TEXT NOT NULL,
     scope TEXT NOT NULL,
     room TEXT,
     agent TEXT,
     confidence REAL NOT NULL,
     source_task TEXT,
     status TEXT NOT NULL,
     created TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     hash TEXT NOT NULL,
     tags TEXT NOT NULL,
     body TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS brain_links (
     from_path TEXT NOT NULL,
     to_title TEXT NOT NULL,
     to_path TEXT,
     PRIMARY KEY (from_path, to_title)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_brain_links_to ON brain_links(to_path)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS brain_fts USING fts5(
     path UNINDEXED,
     title,
     body,
     tags,
     tokenize='porter unicode61'
   )`,
];

export function openDb(path: string = dbPath()): Db {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path) as Db;
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  // node:sqlite has no .transaction() helper (better-sqlite3 did): shim with
  // explicit BEGIN/COMMIT. Our transactions never nest (single process).
  db.transaction = (fn) => (...args) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn(...args);
      db.exec("COMMIT");
      return result;
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      throw err;
    }
  };
  for (const sql of MIGRATIONS) db.exec(sql);
  ensureSeed(db);
  return db;
}

// Process-level shared connection for route handlers. Fire-and-forget
// orchestrator runs outlive individual requests, so routes must NOT close
// a handle they handed to a running task.
let sharedPath: string | null = null;
let sharedDb: Db | null = null;

export function getDb(): Db {
  const path = dbPath();
  if (sharedDb && sharedPath === path) return sharedDb;
  if (sharedDb) {
    try { sharedDb.close(); } catch { /* already closed */ }
  }
  sharedDb = openDb(path);
  sharedPath = path;
  return sharedDb;
}
