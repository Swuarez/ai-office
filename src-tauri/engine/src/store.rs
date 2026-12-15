use std::collections::HashSet;

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::error::{AppError, AppResult};
use crate::events::now_iso;
use crate::providers::ProviderConfig;
use crate::settings::env_api_key;

fn parse_json_or(raw: &str, fallback: Value) -> Value {
    serde_json::from_str(raw).unwrap_or(fallback)
}

// ---------------------------------------------------------------------------
// Rooms
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomRow {
    pub id: String,
    pub slug: String,
    pub name: String,
    pub goal: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

fn room_from_row(r: &Row<'_>) -> rusqlite::Result<RoomRow> {
    Ok(RoomRow {
        id: r.get("id")?,
        slug: r.get("slug")?,
        name: r.get("name")?,
        goal: r.get("goal")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

pub fn list_rooms(conn: &Connection) -> AppResult<Vec<RoomRow>> {
    let mut stmt = conn.prepare("SELECT * FROM rooms ORDER BY slug")?;
    let rows = stmt.query_map([], room_from_row)?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn get_room_by_slug(conn: &Connection, slug: &str) -> AppResult<Option<RoomRow>> {
    Ok(conn
        .query_row("SELECT * FROM rooms WHERE slug = ?", params![slug], room_from_row)
        .optional()?)
}

pub fn get_room(conn: &Connection, id: &str) -> AppResult<Option<RoomRow>> {
    Ok(conn
        .query_row("SELECT * FROM rooms WHERE id = ?", params![id], room_from_row)
        .optional()?)
}

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRow {
    pub id: String,
    pub room_id: String,
    pub name: String,
    pub role: Option<String>,
    pub system_prompt: Option<String>,
    pub provider_id: Option<String>,
    pub model: Option<String>,
    pub color: Option<String>,
    pub enabled: bool,
    pub created_at: String,
    pub updated_at: String,
}

fn agent_from_row(r: &Row<'_>) -> rusqlite::Result<AgentRow> {
    let enabled: i64 = r.get("enabled")?;
    Ok(AgentRow {
        id: r.get("id")?,
        room_id: r.get("room_id")?,
        name: r.get("name")?,
        role: r.get("role")?,
        system_prompt: r.get("system_prompt")?,
        provider_id: r.get("provider_id")?,
        model: r.get("model")?,
        color: r.get("color")?,
        enabled: enabled == 1,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

pub fn list_agents_by_room(conn: &Connection, room_id: &str) -> AppResult<Vec<AgentRow>> {
    let mut stmt = conn.prepare("SELECT * FROM agents WHERE room_id = ? ORDER BY created_at, name")?;
    let rows = stmt
        .query_map(params![room_id], agent_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn get_agent(conn: &Connection, id: &str) -> AppResult<Option<AgentRow>> {
    Ok(conn
        .query_row("SELECT * FROM agents WHERE id = ?", params![id], agent_from_row)
        .optional()?)
}

pub fn agent_is_idle(conn: &Connection, agent_id: &str) -> AppResult<bool> {
    // Waiting tasks (approval/input) keep their agent blocked: the agent owns
    // the pause and must resume it rather than picking up another task.
    let n: i64 = conn.query_row(
        "SELECT COUNT(*) FROM tasks WHERE assigned_agent_id = ? AND status IN ('assigned', 'working', 'waiting_approval', 'waiting_input')",
        params![agent_id],
        |r| r.get(0),
    )?;
    Ok(n == 0)
}

pub fn agent_public_status(conn: &Connection, agent_id: &str) -> AppResult<&'static str> {
    let n: i64 = conn.query_row(
        "SELECT COUNT(*) FROM tasks WHERE assigned_agent_id = ? AND status = 'working'",
        params![agent_id],
        |r| r.get(0),
    )?;
    Ok(if n > 0 { "working" } else { "idle" })
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicAgent {
    pub id: String,
    pub name: String,
    pub role: Option<String>,
    pub color: Option<String>,
    pub status: String,
}

pub fn to_public_agent(conn: &Connection, a: &AgentRow) -> AppResult<PublicAgent> {
    Ok(PublicAgent {
        id: a.id.clone(),
        name: a.name.clone(),
        role: a.role.clone(),
        color: a.color.clone(),
        status: agent_public_status(conn, &a.id)?.to_string(),
    })
}

pub struct CreateAgentInput {
    pub room_id: String,
    pub name: String,
    pub role: Option<String>,
    pub color: Option<String>,
    pub system_prompt: Option<String>,
    pub provider_id: Option<String>,
    pub model: Option<String>,
}

pub fn create_agent(conn: &Connection, input: CreateAgentInput) -> AppResult<AgentRow> {
    let now = now_iso();
    let id = Uuid::new_v4().to_string();
    conn.execute(
        r#"INSERT INTO agents(id, room_id, name, role, system_prompt, provider_id, model, color, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)"#,
        params![
            id,
            input.room_id,
            input.name.trim(),
            input.role,
            input.system_prompt,
            input.provider_id,
            input.model,
            input.color,
            now,
            now
        ],
    )?;
    Ok(get_agent(conn, &id)?.expect("inserted agent"))
}

#[derive(Default)]
pub struct AgentPatch {
    pub name: Option<String>,
    pub role: Option<Option<String>>,
    pub color: Option<Option<String>>,
    pub system_prompt: Option<Option<String>>,
    pub provider_id: Option<Option<String>>,
    pub model: Option<Option<String>>,
    pub enabled: Option<bool>,
}

pub fn update_agent(conn: &Connection, id: &str, patch: AgentPatch) -> AppResult<Option<AgentRow>> {
    let Some(mut a) = get_agent(conn, id)? else {
        return Ok(None);
    };
    if let Some(v) = patch.name {
        a.name = v;
    }
    if let Some(v) = patch.role {
        a.role = v;
    }
    if let Some(v) = patch.color {
        a.color = v;
    }
    if let Some(v) = patch.system_prompt {
        a.system_prompt = v;
    }
    if let Some(v) = patch.provider_id {
        a.provider_id = v;
    }
    if let Some(v) = patch.model {
        a.model = v;
    }
    if let Some(v) = patch.enabled {
        a.enabled = v;
    }
    a.updated_at = now_iso();
    conn.execute(
        r#"UPDATE agents SET name = ?, role = ?, color = ?, system_prompt = ?, provider_id = ?, model = ?, enabled = ?, updated_at = ? WHERE id = ?"#,
        params![
            a.name,
            a.role,
            a.color,
            a.system_prompt,
            a.provider_id,
            a.model,
            if a.enabled { 1 } else { 0 },
            a.updated_at,
            id
        ],
    )?;
    get_agent(conn, id)
}

pub fn delete_agent(conn: &Connection, id: &str) -> AppResult<&'static str> {
    if get_agent(conn, id)?.is_none() {
        return Ok("notfound");
    }
    let active: i64 = conn.query_row(
        "SELECT COUNT(*) FROM tasks WHERE assigned_agent_id = ? AND status IN ('queued','assigned','working','waiting_approval','waiting_input')",
        params![id],
        |r| r.get(0),
    )?;
    if active > 0 {
        return Ok("busy");
    }
    let tx = conn.unchecked_transaction()?;
    tx.execute("UPDATE tasks SET assigned_agent_id = NULL WHERE assigned_agent_id = ?", params![id])?;
    tx.execute("DELETE FROM agent_skills WHERE agent_id = ?", params![id])?;
    tx.execute("DELETE FROM mcp_tool_assignments WHERE agent_id = ?", params![id])?;
    tx.execute("DELETE FROM agents WHERE id = ?", params![id])?;
    tx.commit()?;
    Ok("deleted")
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillRow {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub prompt: Option<String>,
    pub tool_allowlist: Vec<String>,
    pub default_model: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

fn skill_from_row(r: &Row<'_>) -> rusqlite::Result<SkillRow> {
    let raw: String = r.get("tool_allowlist")?;
    let tool_allowlist = serde_json::from_str::<Vec<String>>(&raw).unwrap_or_default();
    Ok(SkillRow {
        id: r.get("id")?,
        name: r.get("name")?,
        description: r.get("description")?,
        prompt: r.get("prompt")?,
        tool_allowlist,
        default_model: r.get("default_model")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

pub fn get_skill(conn: &Connection, id: &str) -> AppResult<Option<SkillRow>> {
    Ok(conn
        .query_row("SELECT * FROM skills WHERE id = ?", params![id], skill_from_row)
        .optional()?)
}

pub fn list_skills(conn: &Connection) -> AppResult<Vec<SkillRow>> {
    let mut stmt = conn.prepare("SELECT * FROM skills ORDER BY name")?;
    let rows = stmt
        .query_map([], skill_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub struct CreateSkillInput {
    pub name: String,
    pub description: Option<String>,
    pub prompt: Option<String>,
    pub tool_allowlist: Vec<String>,
    pub default_model: Option<String>,
}

pub fn create_skill(conn: &Connection, input: CreateSkillInput) -> AppResult<SkillRow> {
    let name = input.name.trim().to_string();
    let exists: Option<String> = conn
        .query_row("SELECT id FROM skills WHERE name = ?", params![name], |r| r.get(0))
        .optional()?;
    if exists.is_some() {
        return Err(AppError::conflict(format!("skill already exists: {name}")));
    }
    let now = now_iso();
    let id = Uuid::new_v4().to_string();
    conn.execute(
        r#"INSERT INTO skills(id, name, description, prompt, tool_allowlist, default_model, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)"#,
        params![
            id,
            name,
            input.description,
            input.prompt,
            serde_json::to_string(&input.tool_allowlist)?,
            input.default_model,
            now,
            now
        ],
    )?;
    Ok(get_skill(conn, &id)?.expect("inserted skill"))
}

#[derive(Default)]
pub struct SkillPatch {
    pub name: Option<String>,
    pub description: Option<Option<String>>,
    pub prompt: Option<Option<String>>,
    pub tool_allowlist: Option<Vec<String>>,
    pub default_model: Option<Option<String>>,
}

pub fn update_skill(conn: &Connection, id: &str, patch: SkillPatch) -> AppResult<Option<SkillRow>> {
    let Some(mut s) = get_skill(conn, id)? else {
        return Ok(None);
    };
    if let Some(name) = patch.name {
        let name = name.trim().to_string();
        let clash: Option<String> = conn
            .query_row(
                "SELECT id FROM skills WHERE name = ? AND id != ?",
                params![name, id],
                |r| r.get(0),
            )
            .optional()?;
        if clash.is_some() {
            return Err(AppError::conflict(format!("skill already exists: {name}")));
        }
        s.name = name;
    }
    if let Some(v) = patch.description {
        s.description = v;
    }
    if let Some(v) = patch.prompt {
        s.prompt = v;
    }
    if let Some(v) = patch.tool_allowlist {
        s.tool_allowlist = v;
    }
    if let Some(v) = patch.default_model {
        s.default_model = v;
    }
    s.updated_at = now_iso();
    conn.execute(
        r#"UPDATE skills SET name = ?, description = ?, prompt = ?, tool_allowlist = ?, default_model = ?, updated_at = ? WHERE id = ?"#,
        params![
            s.name,
            s.description,
            s.prompt,
            serde_json::to_string(&s.tool_allowlist)?,
            s.default_model,
            s.updated_at,
            id
        ],
    )?;
    get_skill(conn, id)
}

pub fn delete_skill(conn: &Connection, id: &str) -> AppResult<bool> {
    if get_skill(conn, id)?.is_none() {
        return Ok(false);
    }
    let tx = conn.unchecked_transaction()?;
    tx.execute("DELETE FROM agent_skills WHERE skill_id = ?", params![id])?;
    tx.execute("DELETE FROM skills WHERE id = ?", params![id])?;
    tx.commit()?;
    Ok(true)
}

pub fn set_agent_skills(conn: &Connection, agent_id: &str, skill_ids: &[String]) -> AppResult<Vec<String>> {
    if get_agent(conn, agent_id)?.is_none() {
        return Err(AppError::bad_request(format!("unknown agent: {agent_id}")));
    }
    let mut unique = Vec::new();
    let mut seen = HashSet::new();
    for sid in skill_ids {
        if !seen.insert(sid.clone()) {
            continue;
        }
        if get_skill(conn, sid)?.is_none() {
            return Err(AppError::bad_request(format!("unknown skill: {sid}")));
        }
        unique.push(sid.clone());
    }
    let tx = conn.unchecked_transaction()?;
    tx.execute("DELETE FROM agent_skills WHERE agent_id = ?", params![agent_id])?;
    for sid in &unique {
        tx.execute(
            "INSERT INTO agent_skills(agent_id, skill_id) VALUES (?, ?)",
            params![agent_id, sid],
        )?;
    }
    tx.commit()?;
    Ok(unique)
}

pub fn list_skills_for_agent(conn: &Connection, agent_id: &str) -> AppResult<Vec<SkillRow>> {
    let mut stmt = conn.prepare(
        r#"SELECT s.* FROM skills s JOIN agent_skills a ON a.skill_id = s.id
         WHERE a.agent_id = ? ORDER BY s.name"#,
    )?;
    let rows = stmt
        .query_map(params![agent_id], skill_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct ProviderRow {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub default_model: Option<String>,
    pub enabled: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicProvider {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub base_url: Option<String>,
    pub default_model: Option<String>,
    pub enabled: bool,
    pub has_key: bool,
}

fn provider_from_row(r: &Row<'_>) -> rusqlite::Result<ProviderRow> {
    let enabled: i64 = r.get("enabled")?;
    Ok(ProviderRow {
        id: r.get("id")?,
        name: r.get("name")?,
        kind: r.get("kind")?,
        base_url: r.get("base_url")?,
        api_key: r.get("api_key")?,
        default_model: r.get("default_model")?,
        enabled: enabled == 1,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

pub fn create_provider(
    conn: &Connection,
    name: &str,
    kind: &str,
    base_url: Option<String>,
    api_key: Option<String>,
    default_model: Option<String>,
) -> AppResult<ProviderRow> {
    let id = Uuid::new_v4().to_string();
    let now = now_iso();
    conn.execute(
        r#"INSERT INTO providers(id, name, kind, base_url, api_key, default_model, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)"#,
        params![id, name, kind, base_url, api_key, default_model, now, now],
    )?;
    Ok(get_provider(conn, &id)?.expect("inserted provider"))
}

pub fn list_providers(conn: &Connection) -> AppResult<Vec<ProviderRow>> {
    let mut stmt = conn.prepare("SELECT * FROM providers ORDER BY created_at, name")?;
    let rows = stmt
        .query_map([], provider_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn get_provider(conn: &Connection, id: &str) -> AppResult<Option<ProviderRow>> {
    Ok(conn
        .query_row("SELECT * FROM providers WHERE id = ?", params![id], provider_from_row)
        .optional()?)
}

pub fn resolve_provider_config(row: &ProviderRow) -> ProviderConfig {
    ProviderConfig {
        kind: row.kind.clone(),
        base_url: row.base_url.clone(),
        api_key: env_api_key(&row.kind).or_else(|| row.api_key.clone()),
        model: row.default_model.clone().unwrap_or_default(),
    }
}

pub fn to_public_provider(row: &ProviderRow) -> PublicProvider {
    PublicProvider {
        id: row.id.clone(),
        name: row.name.clone(),
        kind: row.kind.clone(),
        base_url: row.base_url.clone(),
        default_model: row.default_model.clone(),
        enabled: row.enabled,
        has_key: env_api_key(&row.kind).or_else(|| row.api_key.clone()).is_some(),
    }
}

// ---------------------------------------------------------------------------
// Tasks + events
// ---------------------------------------------------------------------------

pub const OPEN_STATUSES: [&str; 5] = ["queued", "assigned", "working", "waiting_approval", "waiting_input"];
pub const TERMINAL_STATUSES: [&str; 3] = ["done", "failed", "cancelled"];

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRow {
    pub id: String,
    pub room_id: String,
    pub title: String,
    pub description: Option<String>,
    pub status: String,
    pub assigned_agent_id: Option<String>,
    pub result: Option<String>,
    pub error: Option<String>,
    pub steps_used: i64,
    pub input_tokens: Option<i64>,
    pub output_tokens: Option<i64>,
    pub created_at: String,
    pub updated_at: String,
}

fn task_from_row(r: &Row<'_>) -> rusqlite::Result<TaskRow> {
    Ok(TaskRow {
        id: r.get("id")?,
        room_id: r.get("room_id")?,
        title: r.get("title")?,
        description: r.get("description")?,
        status: r.get("status")?,
        assigned_agent_id: r.get("assigned_agent_id")?,
        result: r.get("result")?,
        error: r.get("error")?,
        steps_used: r.get("steps_used")?,
        input_tokens: r.get("input_tokens")?,
        output_tokens: r.get("output_tokens")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskEventRow {
    pub id: i64,
    pub task_id: String,
    pub kind: String,
    pub content: Value,
    pub created_at: String,
}

pub fn get_task(conn: &Connection, id: &str) -> AppResult<Option<TaskRow>> {
    Ok(conn
        .query_row("SELECT * FROM tasks WHERE id = ?", params![id], task_from_row)
        .optional()?)
}

pub fn create_task(
    conn: &Connection,
    room_id: &str,
    title: &str,
    description: Option<String>,
    agent_id: Option<String>,
) -> AppResult<TaskRow> {
    let now = now_iso();
    let id = Uuid::new_v4().to_string();
    conn.execute(
        r#"INSERT INTO tasks(id, room_id, title, description, status, assigned_agent_id, result, error, steps_used, input_tokens, output_tokens, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'queued', ?, NULL, NULL, 0, NULL, NULL, ?, ?)"#,
        params![id, room_id, title, description, agent_id, now, now],
    )?;
    Ok(get_task(conn, &id)?.expect("inserted task"))
}

pub fn claim_next_task(conn: &Connection, agent_id: &str) -> AppResult<Option<TaskRow>> {
    let Some(agent) = get_agent(conn, agent_id)? else {
        return Ok(None);
    };
    if !agent.enabled || !agent_is_idle(conn, agent_id)? {
        return Ok(None);
    }
    let row = conn
        .query_row(
            r#"SELECT * FROM tasks
             WHERE room_id = ? AND status = 'queued' AND (assigned_agent_id IS NULL OR assigned_agent_id = ?)
             ORDER BY created_at, rowid LIMIT 1"#,
            params![agent.room_id, agent_id],
            task_from_row,
        )
        .optional()?;
    let Some(row) = row else { return Ok(None) };
    let now = now_iso();
    conn.execute(
        "UPDATE tasks SET status = 'assigned', assigned_agent_id = ?, updated_at = ? WHERE id = ?",
        params![agent_id, now, row.id],
    )?;
    get_task(conn, &row.id)
}

#[derive(Default, Clone)]
pub struct TaskPatch {
    /// Some(None) clears the column; Some(Some(v)) sets it; None leaves unchanged.
    pub result: Option<Option<String>>,
    pub error: Option<Option<String>>,
    pub steps_used: Option<i64>,
    pub input_tokens: Option<Option<i64>>,
    pub output_tokens: Option<Option<i64>>,
}

pub fn set_task_status(
    conn: &Connection,
    id: &str,
    status: &str,
    patch: TaskPatch,
) -> AppResult<Option<TaskRow>> {
    let Some(mut t) = get_task(conn, id)? else {
        return Ok(None);
    };
    t.status = status.to_string();
    if let Some(v) = patch.result {
        t.result = v;
    }
    if let Some(v) = patch.error {
        t.error = v;
    }
    if let Some(v) = patch.steps_used {
        t.steps_used = v;
    }
    if let Some(v) = patch.input_tokens {
        t.input_tokens = v;
    }
    if let Some(v) = patch.output_tokens {
        t.output_tokens = v;
    }
    t.updated_at = now_iso();
    conn.execute(
        r#"UPDATE tasks SET status = ?, result = ?, error = ?, steps_used = ?, input_tokens = ?, output_tokens = ?, updated_at = ? WHERE id = ?"#,
        params![
            t.status,
            t.result,
            t.error,
            t.steps_used,
            t.input_tokens,
            t.output_tokens,
            t.updated_at,
            id
        ],
    )?;
    get_task(conn, id)
}

pub fn append_event(conn: &Connection, task_id: &str, kind: &str, payload: &Value) -> AppResult<TaskEventRow> {
    let now = now_iso();
    let content = serde_json::to_string(payload)?;
    conn.execute(
        "INSERT INTO task_events(task_id, kind, content, created_at) VALUES (?, ?, ?, ?)",
        params![task_id, kind, content, now],
    )?;
    let id = conn.last_insert_rowid();
    Ok(TaskEventRow {
        id,
        task_id: task_id.to_string(),
        kind: kind.to_string(),
        content: payload.clone(),
        created_at: now,
    })
}

pub fn list_events(conn: &Connection, task_id: &str, after_id: Option<i64>) -> AppResult<Vec<TaskEventRow>> {
    let map = |r: &Row<'_>| -> rusqlite::Result<TaskEventRow> {
        let raw: String = r.get("content")?;
        Ok(TaskEventRow {
            id: r.get("id")?,
            task_id: r.get("task_id")?,
            kind: r.get("kind")?,
            content: parse_json_or(&raw, Value::Null),
            created_at: r.get("created_at")?,
        })
    };
    let rows = match after_id {
        Some(after) => {
            let mut stmt = conn.prepare("SELECT * FROM task_events WHERE task_id = ? AND id > ? ORDER BY id")?;
            let collected = stmt
                .query_map(params![task_id, after], map)?
                .collect::<Result<Vec<_>, _>>()?;
            collected
        }
        None => {
            let mut stmt = conn.prepare("SELECT * FROM task_events WHERE task_id = ? ORDER BY id")?;
            let collected = stmt
                .query_map(params![task_id], map)?
                .collect::<Result<Vec<_>, _>>()?;
            collected
        }
    };
    Ok(rows)
}

pub fn list_tasks_by_room(conn: &Connection, room_id: &str) -> AppResult<Vec<TaskRow>> {
    let mut stmt = conn.prepare("SELECT * FROM tasks WHERE room_id = ? ORDER BY created_at DESC, rowid DESC")?;
    let rows = stmt
        .query_map(params![room_id], task_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn count_active_by_room(conn: &Connection, room_id: &str) -> AppResult<(i64, i64)> {
    let open: i64 = conn.query_row(
        "SELECT COUNT(*) FROM tasks WHERE room_id = ? AND status IN ('queued','assigned','working','waiting_approval','waiting_input')",
        params![room_id],
        |r| r.get(0),
    )?;
    let active: i64 = conn.query_row(
        "SELECT COUNT(*) FROM tasks WHERE room_id = ? AND status IN ('assigned','working')",
        params![room_id],
        |r| r.get(0),
    )?;
    Ok((open, active))
}

pub fn requeue_stale_tasks(conn: &Connection, room_id: &str, live: &HashSet<String>) -> AppResult<Vec<TaskRow>> {
    let mut stmt = conn.prepare(
        "SELECT * FROM tasks WHERE room_id = ? AND status IN ('working', 'assigned') ORDER BY created_at, rowid",
    )?;
    let rows = stmt
        .query_map(params![room_id], task_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    let now = now_iso();
    let mut out = Vec::new();
    for r in rows {
        if live.contains(&r.id) {
            continue;
        }
        conn.execute(
            "UPDATE tasks SET status = 'queued', updated_at = ? WHERE id = ?",
            params![now, r.id],
        )?;
        out.push(r);
    }
    let mut updated = Vec::new();
    for r in out {
        if let Some(t) = get_task(conn, &r.id)? {
            updated.push(t);
        }
    }
    Ok(updated)
}

// ---------------------------------------------------------------------------
// Approvals + remembered rules
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRow {
    pub id: String,
    pub task_id: String,
    pub room_id: String,
    pub agent_id: Option<String>,
    pub tool_call_id: Option<String>,
    pub tool_name: String,
    pub arguments: Value,
    pub risk: String,
    pub status: String,
    pub remember: bool,
    pub created_at: String,
    pub resolved_at: Option<String>,
    // Joined display context
    pub task_title: Option<String>,
    pub room_name: Option<String>,
    pub room_slug: Option<String>,
    pub agent_name: Option<String>,
}

fn approval_from_row(r: &Row<'_>) -> rusqlite::Result<ApprovalRow> {
    let raw_args: String = r.get("arguments")?;
    let remember: i64 = r.get("remember")?;
    Ok(ApprovalRow {
        id: r.get("id")?,
        task_id: r.get("task_id")?,
        room_id: r.get("room_id")?,
        agent_id: r.get("agent_id")?,
        tool_call_id: r.get("tool_call_id")?,
        tool_name: r.get("tool_name")?,
        arguments: parse_json_or(&raw_args, json!({})),
        risk: r.get("risk")?,
        status: r.get("status")?,
        remember: remember == 1,
        created_at: r.get("created_at")?,
        resolved_at: r.get("resolved_at")?,
        task_title: r.get::<_, Option<String>>("task_title").ok().flatten(),
        room_name: r.get::<_, Option<String>>("room_name").ok().flatten(),
        room_slug: r.get::<_, Option<String>>("room_slug").ok().flatten(),
        agent_name: r.get::<_, Option<String>>("agent_name").ok().flatten(),
    })
}

const APPROVAL_SELECT: &str = r#"SELECT a.*, t.title AS task_title, r.name AS room_name, r.slug AS room_slug, ag.name AS agent_name
    FROM approvals a
    LEFT JOIN tasks t ON t.id = a.task_id
    LEFT JOIN rooms r ON r.id = a.room_id
    LEFT JOIN agents ag ON ag.id = a.agent_id"#;

pub fn create_approval(
    conn: &Connection,
    task_id: &str,
    room_id: &str,
    agent_id: Option<&str>,
    tool_call_id: Option<&str>,
    tool_name: &str,
    arguments: &Value,
    risk: &str,
) -> AppResult<ApprovalRow> {
    let id = Uuid::new_v4().to_string();
    let now = now_iso();
    conn.execute(
        r#"INSERT INTO approvals(id, task_id, room_id, agent_id, tool_call_id, tool_name, arguments, risk, status, remember, created_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL)"#,
        params![
            id,
            task_id,
            room_id,
            agent_id,
            tool_call_id,
            tool_name,
            serde_json::to_string(arguments)?,
            risk,
            now
        ],
    )?;
    get_approval(conn, &id)?.ok_or_else(|| AppError::internal("approval insert failed"))
}

pub fn get_approval(conn: &Connection, id: &str) -> AppResult<Option<ApprovalRow>> {
    let sql = format!("{APPROVAL_SELECT} WHERE a.id = ?");
    Ok(conn.query_row(&sql, params![id], approval_from_row).optional()?)
}

pub fn list_approvals(conn: &Connection, status: Option<&str>, room_id: Option<&str>) -> AppResult<Vec<ApprovalRow>> {
    let mut sql = APPROVAL_SELECT.to_string();
    let mut clauses: Vec<String> = Vec::new();
    let mut vals: Vec<String> = Vec::new();
    if let Some(s) = status {
        if !s.is_empty() && s != "all" {
            clauses.push("a.status = ?".to_string());
            vals.push(s.to_string());
        }
    }
    if let Some(r) = room_id {
        if !r.is_empty() {
            clauses.push("a.room_id = ?".to_string());
            vals.push(r.to_string());
        }
    }
    if !clauses.is_empty() {
        sql.push_str(" WHERE ");
        sql.push_str(&clauses.join(" AND "));
    }
    sql.push_str(" ORDER BY CASE WHEN a.status = 'pending' THEN 0 ELSE 1 END, a.created_at DESC");
    let mut stmt = conn.prepare(&sql)?;
    let params_refs: Vec<&dyn rusqlite::ToSql> = vals.iter().map(|v| v as &dyn rusqlite::ToSql).collect();
    let rows = stmt
        .query_map(params_refs.as_slice(), approval_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn pending_approval_for_task(conn: &Connection, task_id: &str) -> AppResult<Option<ApprovalRow>> {
    let sql = format!("{APPROVAL_SELECT} WHERE a.task_id = ? AND a.status = 'pending' ORDER BY a.created_at DESC LIMIT 1");
    Ok(conn.query_row(&sql, params![task_id], approval_from_row).optional()?)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRuleRow {
    pub room_id: String,
    pub room_name: Option<String>,
    pub room_slug: Option<String>,
    pub tool_name: String,
    pub created_at: String,
}

pub fn list_approval_rules(conn: &Connection) -> AppResult<Vec<ApprovalRuleRow>> {
    let mut stmt = conn.prepare(
        r#"SELECT ar.room_id, r.name AS room_name, r.slug AS room_slug, ar.tool_name, ar.created_at
           FROM approval_rules ar
           LEFT JOIN rooms r ON r.id = ar.room_id
           ORDER BY ar.created_at DESC"#,
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok(ApprovalRuleRow {
                room_id: r.get("room_id")?,
                room_name: r.get("room_name")?,
                room_slug: r.get("room_slug")?,
                tool_name: r.get("tool_name")?,
                created_at: r.get("created_at")?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn delete_approval_rule(conn: &Connection, room_slug: &str, tool_name: &str) -> AppResult<bool> {
    let changed = conn.execute(
        "DELETE FROM approval_rules WHERE room_id = (SELECT id FROM rooms WHERE slug = ?) AND tool_name = ?",
        params![room_slug, tool_name],
    )?;
    Ok(changed > 0)
}

pub fn has_approval_rule(conn: &Connection, room_id: &str, tool_name: &str) -> AppResult<bool> {
    let n: i64 = conn.query_row(
        "SELECT COUNT(*) FROM approval_rules WHERE room_id = ? AND tool_name = ?",
        params![room_id, tool_name],
        |r| r.get(0),
    )?;
    Ok(n > 0)
}

pub fn resolve_approval(
    conn: &Connection,
    id: &str,
    status: &str,
    remember: bool,
) -> AppResult<Option<ApprovalRow>> {
    let Some(a) = get_approval(conn, id)? else {
        return Ok(None);
    };
    let now = now_iso();
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "UPDATE approvals SET status = ?, remember = ?, resolved_at = ? WHERE id = ?",
        params![status, if remember { 1 } else { 0 }, now, id],
    )?;
    if status == "approved" && remember {
        tx.execute(
            "INSERT OR IGNORE INTO approval_rules(room_id, tool_name, created_at) VALUES (?, ?, ?)",
            params![a.room_id, a.tool_name, now],
        )?;
    }
    tx.commit()?;
    get_approval(conn, id)
}

// ---------------------------------------------------------------------------
// MCP store
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedTool {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_schema: Option<Value>,
}

#[derive(Clone, Debug)]
pub struct McpServerRow {
    pub id: String,
    pub name: String,
    pub transport: String,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub url: Option<String>,
    pub env: std::collections::BTreeMap<String, String>,
    pub enabled: bool,
    pub tools_cache: Option<Vec<CachedTool>>,
    pub tools_cached_at: Option<String>,
    pub last_error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

fn mcp_from_row(r: &Row<'_>) -> rusqlite::Result<McpServerRow> {
    let args: String = r.get("args")?;
    let env: String = r.get("env")?;
    let tools_cache: Option<String> = r.get("tools_cache")?;
    let enabled: i64 = r.get("enabled")?;
    Ok(McpServerRow {
        id: r.get("id")?,
        name: r.get("name")?,
        transport: r.get("transport")?,
        command: r.get("command")?,
        args: serde_json::from_str(&args).unwrap_or_default(),
        url: r.get("url")?,
        env: serde_json::from_str(&env).unwrap_or_default(),
        enabled: enabled == 1,
        tools_cache: tools_cache.and_then(|s| serde_json::from_str(&s).ok()),
        tools_cached_at: r.get("tools_cached_at")?,
        last_error: r.get("last_error")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicMcpServer {
    pub id: String,
    pub name: String,
    pub transport: String,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub url: Option<String>,
    pub env_keys: Vec<String>,
    pub enabled: bool,
    pub tools: Option<Vec<CachedTool>>,
    pub tools_cached_at: Option<String>,
    pub last_error: Option<String>,
}

pub fn to_public_mcp_server(row: &McpServerRow) -> PublicMcpServer {
    PublicMcpServer {
        id: row.id.clone(),
        name: row.name.clone(),
        transport: row.transport.clone(),
        command: row.command.clone(),
        args: row.args.clone(),
        url: row.url.clone(),
        env_keys: row.env.keys().cloned().collect(),
        enabled: row.enabled,
        tools: row.tools_cache.clone(),
        tools_cached_at: row.tools_cached_at.clone(),
        last_error: row.last_error.clone(),
    }
}

pub fn get_mcp_server(conn: &Connection, id: &str) -> AppResult<Option<McpServerRow>> {
    Ok(conn
        .query_row("SELECT * FROM mcp_servers WHERE id = ?", params![id], mcp_from_row)
        .optional()?)
}

pub fn get_mcp_server_by_name(conn: &Connection, name: &str) -> AppResult<Option<McpServerRow>> {
    Ok(conn
        .query_row("SELECT * FROM mcp_servers WHERE name = ?", params![name], mcp_from_row)
        .optional()?)
}

pub fn list_mcp_servers(conn: &Connection) -> AppResult<Vec<McpServerRow>> {
    let mut stmt = conn.prepare("SELECT * FROM mcp_servers ORDER BY name")?;
    let rows = stmt
        .query_map([], mcp_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub struct CreateMcpServerInput {
    pub name: String,
    pub transport: String,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub url: Option<String>,
    pub env: std::collections::BTreeMap<String, String>,
}

pub fn create_mcp_server(conn: &Connection, input: CreateMcpServerInput) -> AppResult<McpServerRow> {
    let name = input.name.trim().to_string();
    let valid = !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if !valid {
        return Err(AppError::bad_request(
            "invalid server name: use lowercase letters, digits, and hyphens",
        ));
    }
    if get_mcp_server_by_name(conn, &name)?.is_some() {
        return Err(AppError::conflict(format!("mcp server already exists: {name}")));
    }
    match input.transport.as_str() {
        "stdio" => {
            if input.command.as_deref().map(|s| s.trim().is_empty()).unwrap_or(true) {
                return Err(AppError::bad_request("stdio transport requires a command"));
            }
        }
        "http" => {
            let Some(url) = input.url.as_deref().map(|s| s.trim()).filter(|s| !s.is_empty()) else {
                return Err(AppError::bad_request("http transport requires a url"));
            };
            if url::Url::parse(url).is_err() {
                return Err(AppError::bad_request(format!("invalid url: {url}")));
            }
        }
        _ => return Err(AppError::bad_request("transport must be stdio or http")),
    }
    let now = now_iso();
    let id = Uuid::new_v4().to_string();
    conn.execute(
        r#"INSERT INTO mcp_servers(id, name, transport, command, args, url, env, enabled, tools_cache, tools_cached_at, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, NULL, NULL, NULL, ?, ?)"#,
        params![
            id,
            name,
            input.transport,
            input.command,
            serde_json::to_string(&input.args)?,
            input.url,
            serde_json::to_string(&input.env)?,
            now,
            now
        ],
    )?;
    Ok(get_mcp_server(conn, &id)?.expect("inserted mcp server"))
}

pub fn set_mcp_server_enabled(conn: &Connection, id: &str, enabled: bool) -> AppResult<Option<McpServerRow>> {
    if get_mcp_server(conn, id)?.is_none() {
        return Ok(None);
    }
    conn.execute(
        "UPDATE mcp_servers SET enabled = ?, updated_at = ? WHERE id = ?",
        params![if enabled { 1 } else { 0 }, now_iso(), id],
    )?;
    get_mcp_server(conn, id)
}

pub fn delete_mcp_server(conn: &Connection, id: &str) -> AppResult<bool> {
    if get_mcp_server(conn, id)?.is_none() {
        return Ok(false);
    }
    let tx = conn.unchecked_transaction()?;
    tx.execute("DELETE FROM mcp_tool_assignments WHERE server_id = ?", params![id])?;
    tx.execute("DELETE FROM mcp_servers WHERE id = ?", params![id])?;
    tx.commit()?;
    Ok(true)
}

pub fn cache_server_tools(conn: &Connection, id: &str, tools: &[CachedTool]) -> AppResult<()> {
    let now = now_iso();
    conn.execute(
        "UPDATE mcp_servers SET tools_cache = ?, tools_cached_at = ?, last_error = NULL, updated_at = ? WHERE id = ?",
        params![serde_json::to_string(tools)?, now, now, id],
    )?;
    Ok(())
}

pub fn record_server_error(conn: &Connection, id: &str, message: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE mcp_servers SET last_error = ?, updated_at = ? WHERE id = ?",
        params![message, now_iso(), id],
    )?;
    Ok(())
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpAssignment {
    pub server_id: String,
    pub server_name: String,
    pub tool_name: String,
}

pub fn set_agent_mcp_tools(
    conn: &Connection,
    agent_id: &str,
    list: &[(String, String)],
) -> AppResult<Vec<McpAssignment>> {
    if get_agent(conn, agent_id)?.is_none() {
        return Err(AppError::bad_request(format!("unknown agent: {agent_id}")));
    }
    for (server_id, tool_name) in list {
        if tool_name.trim().is_empty() {
            return Err(AppError::bad_request("toolName must not be empty"));
        }
        let Some(server) = get_mcp_server(conn, server_id)? else {
            return Err(AppError::bad_request(format!("unknown mcp server: {server_id}")));
        };
        if let Some(cache) = &server.tools_cache {
            if !cache.iter().any(|t| t.name == *tool_name) {
                return Err(AppError::bad_request(format!(
                    "unknown tool {tool_name} for server {} (connect first)",
                    server.name
                )));
            }
        }
    }
    let mut seen = HashSet::new();
    let tx = conn.unchecked_transaction()?;
    tx.execute("DELETE FROM mcp_tool_assignments WHERE agent_id = ?", params![agent_id])?;
    for (server_id, tool_name) in list {
        if seen.insert((server_id.clone(), tool_name.clone())) {
            tx.execute(
                "INSERT INTO mcp_tool_assignments(agent_id, server_id, tool_name) VALUES (?, ?, ?)",
                params![agent_id, server_id, tool_name],
            )?;
        }
    }
    tx.commit()?;
    get_agent_mcp_tools(conn, agent_id)
}

pub fn get_agent_mcp_tools(conn: &Connection, agent_id: &str) -> AppResult<Vec<McpAssignment>> {
    let mut stmt = conn.prepare(
        r#"SELECT a.server_id, s.name AS server_name, a.tool_name
         FROM mcp_tool_assignments a JOIN mcp_servers s ON s.id = a.server_id
         WHERE a.agent_id = ? ORDER BY s.name, a.tool_name"#,
    )?;
    let rows = stmt
        .query_map(params![agent_id], |r| {
            Ok(McpAssignment {
                server_id: r.get(0)?,
                server_name: r.get(1)?,
                tool_name: r.get(2)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

// ---------------------------------------------------------------------------
// Curator runs
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CuratorRunRow {
    pub id: String,
    pub trigger: String,
    pub status: String,
    pub summary: Option<String>,
    pub provider_id: Option<String>,
    pub model: Option<String>,
    pub changes: Value,
    pub created_at: String,
    pub finished_at: Option<String>,
    pub undone_at: Option<String>,
}

fn curator_from_row(r: &Row<'_>) -> rusqlite::Result<CuratorRunRow> {
    let changes: String = r.get("changes")?;
    Ok(CuratorRunRow {
        id: r.get("id")?,
        trigger: r.get("trigger")?,
        status: r.get("status")?,
        summary: r.get("summary")?,
        provider_id: r.get("provider_id")?,
        model: r.get("model")?,
        changes: parse_json_or(&changes, json!([])),
        created_at: r.get("created_at")?,
        finished_at: r.get("finished_at")?,
        undone_at: r.get("undone_at")?,
    })
}

pub fn create_curator_run(
    conn: &Connection,
    trigger: &str,
    provider_id: Option<&str>,
    model: Option<&str>,
) -> AppResult<CuratorRunRow> {
    let id = Uuid::new_v4().to_string();
    let now = now_iso();
    conn.execute(
        r#"INSERT INTO brain_curator_runs(id, trigger, status, summary, provider_id, model, changes, created_at, finished_at, undone_at)
         VALUES (?, ?, 'running', NULL, ?, ?, '[]', ?, NULL, NULL)"#,
        params![id, trigger, provider_id, model, now],
    )?;
    get_curator_run(conn, &id)?.ok_or_else(|| AppError::internal("curator run insert failed"))
}

pub fn finish_curator_run(
    conn: &Connection,
    id: &str,
    status: &str,
    summary: Option<&str>,
    changes: &Value,
) -> AppResult<Option<CuratorRunRow>> {
    conn.execute(
        "UPDATE brain_curator_runs SET status = ?, summary = ?, changes = ?, finished_at = ? WHERE id = ?",
        params![status, summary, serde_json::to_string(changes)?, now_iso(), id],
    )?;
    get_curator_run(conn, id)
}

pub fn set_curator_undone(conn: &Connection, id: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE brain_curator_runs SET undone_at = ? WHERE id = ?",
        params![now_iso(), id],
    )?;
    Ok(())
}

pub fn get_curator_run(conn: &Connection, id: &str) -> AppResult<Option<CuratorRunRow>> {
    Ok(conn
        .query_row(
            "SELECT * FROM brain_curator_runs WHERE id = ?",
            params![id],
            curator_from_row,
        )
        .optional()?)
}

pub fn list_curator_runs(conn: &Connection, limit: i64) -> AppResult<Vec<CuratorRunRow>> {
    let mut stmt = conn.prepare("SELECT * FROM brain_curator_runs ORDER BY created_at DESC, rowid DESC LIMIT ?")?;
    let rows = stmt
        .query_map(params![limit], curator_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

// ---------------------------------------------------------------------------
// Usage stats
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageTotals {
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub tasks_total: i64,
    pub tasks_done: i64,
    pub tasks_active: i64,
    pub estimated_cost: f64,
}

pub fn usage_totals(conn: &Connection, input_cost_per_million: f64, output_cost_per_million: f64) -> AppResult<UsageTotals> {
    let (input_tokens, output_tokens): (i64, i64) = conn.query_row(
        "SELECT COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0) FROM tasks",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let tasks_total: i64 = conn.query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get(0))?;
    let tasks_done: i64 = conn.query_row("SELECT COUNT(*) FROM tasks WHERE status = 'done'", [], |r| r.get(0))?;
    let tasks_active: i64 = conn.query_row(
        "SELECT COUNT(*) FROM tasks WHERE status IN ('queued','assigned','working','waiting_approval','waiting_input')",
        [],
        |r| r.get(0),
    )?;
    let estimated_cost = (input_tokens as f64 / 1_000_000.0) * input_cost_per_million
        + (output_tokens as f64 / 1_000_000.0) * output_cost_per_million;
    Ok(UsageTotals {
        input_tokens,
        output_tokens,
        tasks_total,
        tasks_done,
        tasks_active,
        estimated_cost,
    })
}
