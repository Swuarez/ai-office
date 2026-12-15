use rusqlite::{params, Connection};
use uuid::Uuid;

use crate::error::{AppError, AppResult};
use crate::events::now_iso;

const MIGRATIONS: &[&str] = &[
    r#"CREATE TABLE IF NOT EXISTS settings (
       key TEXT PRIMARY KEY,
       value TEXT NOT NULL
     )"#,
    r#"CREATE TABLE IF NOT EXISTS providers (
       id TEXT PRIMARY KEY,
       name TEXT NOT NULL,
       kind TEXT NOT NULL,
       base_url TEXT,
       api_key TEXT,
       default_model TEXT,
       enabled INTEGER NOT NULL DEFAULT 1,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL
     )"#,
    r#"CREATE TABLE IF NOT EXISTS rooms (
       id TEXT PRIMARY KEY,
       slug TEXT UNIQUE NOT NULL,
       name TEXT NOT NULL,
       goal TEXT,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL
     )"#,
    r#"CREATE TABLE IF NOT EXISTS agents (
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
     )"#,
    r#"CREATE TABLE IF NOT EXISTS tasks (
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
     )"#,
    r#"CREATE TABLE IF NOT EXISTS task_events (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       task_id TEXT NOT NULL REFERENCES tasks(id),
       kind TEXT NOT NULL,
       content TEXT NOT NULL,
       created_at TEXT NOT NULL
     )"#,
    r#"CREATE TABLE IF NOT EXISTS skills (
       id TEXT PRIMARY KEY,
       name TEXT UNIQUE NOT NULL,
       description TEXT,
       prompt TEXT,
       tool_allowlist TEXT NOT NULL DEFAULT '[]',
       default_model TEXT,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL
     )"#,
    r#"CREATE TABLE IF NOT EXISTS agent_skills (
       agent_id TEXT NOT NULL REFERENCES agents(id),
       skill_id TEXT NOT NULL REFERENCES skills(id),
       PRIMARY KEY (agent_id, skill_id)
     )"#,
    r#"CREATE TABLE IF NOT EXISTS mcp_servers (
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
     )"#,
    r#"CREATE TABLE IF NOT EXISTS mcp_tool_assignments (
       agent_id TEXT NOT NULL REFERENCES agents(id),
       server_id TEXT NOT NULL REFERENCES mcp_servers(id),
       tool_name TEXT NOT NULL,
       PRIMARY KEY (agent_id, server_id, tool_name)
     )"#,
    r#"CREATE TABLE IF NOT EXISTS brain_notes (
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
     )"#,
    r#"CREATE TABLE IF NOT EXISTS brain_links (
       from_path TEXT NOT NULL,
       to_title TEXT NOT NULL,
       to_path TEXT,
       PRIMARY KEY (from_path, to_title)
     )"#,
    r#"CREATE INDEX IF NOT EXISTS idx_brain_links_to ON brain_links(to_path)"#,
    r#"CREATE VIRTUAL TABLE IF NOT EXISTS brain_fts USING fts5(
       path UNINDEXED,
       title,
       body,
       tags,
       tokenize='porter unicode61'
     )"#,
    // M4: approvals + remembered rules
    r#"CREATE TABLE IF NOT EXISTS approvals (
       id TEXT PRIMARY KEY,
       task_id TEXT NOT NULL,
       room_id TEXT NOT NULL,
       agent_id TEXT,
       tool_call_id TEXT,
       tool_name TEXT NOT NULL,
       arguments TEXT NOT NULL,
       risk TEXT NOT NULL,
       status TEXT NOT NULL DEFAULT 'pending',
       remember INTEGER NOT NULL DEFAULT 0,
       created_at TEXT NOT NULL,
       resolved_at TEXT
     )"#,
    r#"CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, created_at)"#,
    r#"CREATE TABLE IF NOT EXISTS approval_rules (
       room_id TEXT NOT NULL,
       tool_name TEXT NOT NULL,
       created_at TEXT NOT NULL,
       PRIMARY KEY (room_id, tool_name)
     )"#,
    // M5: curator runs + reversible snapshots
    r#"CREATE TABLE IF NOT EXISTS brain_curator_runs (
       id TEXT PRIMARY KEY,
       trigger TEXT NOT NULL,
       status TEXT NOT NULL,
       summary TEXT,
       provider_id TEXT,
       model TEXT,
       changes TEXT NOT NULL DEFAULT '[]',
       created_at TEXT NOT NULL,
       finished_at TEXT,
       undone_at TEXT
     )"#,
];

pub fn open_db(path: &std::path::Path) -> AppResult<Connection> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    let path_str = path.to_string_lossy().to_string();
    let conn = if path_str == ":memory:" {
        Connection::open_in_memory().map_err(AppError::from)?
    } else {
        Connection::open(path).map_err(AppError::from)?
    };
    conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;")
        .map_err(AppError::from)?;
    for sql in MIGRATIONS {
        conn.execute_batch(sql).map_err(AppError::from)?;
    }
    ensure_seed(&conn)?;
    Ok(conn)
}

pub fn ensure_seed(conn: &Connection) -> AppResult<()> {
    let now = now_iso();
    let tx = conn.unchecked_transaction()?;
    let rooms = [
        ("coding", "Coding", "Ship working software: code, fixes, and reviews."),
        ("content", "Content", "Produce publishable content and social posts."),
        ("research", "Research", "Answer questions with sourced evidence."),
    ];
    for (slug, name, goal) in rooms {
        tx.execute(
            "INSERT OR IGNORE INTO rooms(id, slug, name, goal, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            params![Uuid::new_v4().to_string(), slug, name, goal, now, now],
        )?;
    }
    let agents = [
        (
            "coding",
            "Dev",
            "Developer",
            "#8CC4F2",
            "You are Dev, a coding agent in the Coding room. Read code before proposing changes. Be concise: end with a short summary of findings and next steps.",
        ),
        (
            "content",
            "Creator",
            "Content writer",
            "#F7B894",
            "You are Creator, a content agent in the Content room. Draft clear, ready-to-publish content. Note sources and assumptions in your final answer.",
        ),
        (
            "research",
            "Researcher",
            "Researcher",
            "#8CE0BD",
            "You are Researcher, a research agent in the Research room. Fetch sources before answering, cross-check claims, and cite URLs in your summary.",
        ),
    ];
    for (room_slug, name, role, color, prompt) in agents {
        let room_id: Option<String> = tx
            .query_row("SELECT id FROM rooms WHERE slug = ?", params![room_slug], |r| r.get(0))
            .ok();
        let Some(room_id) = room_id else { continue };
        let count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM agents WHERE room_id = ?",
            params![room_id],
            |r| r.get(0),
        )?;
        if count > 0 {
            continue;
        }
        tx.execute(
            r#"INSERT INTO agents(id, room_id, name, role, system_prompt, provider_id, model, color, enabled, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, 1, ?, ?)"#,
            params![Uuid::new_v4().to_string(), room_id, name, role, prompt, color, now, now],
        )?;
    }
    tx.commit()?;
    Ok(())
}
