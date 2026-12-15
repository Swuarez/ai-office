use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::Arc;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path as AxPath, Query, State};
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use futures_util::StreamExt;
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::brain::{
    ensure_vault, get_graph, get_note, list_notes, reindex_vault, search_notes, update_note_body,
    ListNotesFilter, SearchOpts,
};
use crate::brain_format::{is_safe_vault_path, normalize_vault_path};
use crate::curator::{curator_status, organize_now, undo_curator_run};
use crate::error::{AppError, AppResult};
use crate::events::OfficeEvent;
use crate::mcp::{connect_and_cache, default_timeout_ms};
use crate::orchestrator::{
    answer_question, cancel_task, followup_task, kick_room, resolve_approval_flow, running_task_count,
};
use crate::providers::test_provider;
use crate::settings::{apply_settings, get_settings};
use crate::state::AppState;
use crate::store::{
    create_agent, create_mcp_server, create_provider, create_skill, create_task, delete_agent,
    delete_approval_rule, delete_mcp_server, delete_skill, get_agent, get_agent_mcp_tools, get_mcp_server,
    get_provider, get_room, get_room_by_slug, get_task, list_agents_by_room, list_approvals,
    list_approval_rules, list_events, list_mcp_servers, list_providers, list_rooms, list_skills,
    list_skills_for_agent,
    list_tasks_by_room, resolve_provider_config, set_agent_mcp_tools, set_agent_skills,
    set_mcp_server_enabled, to_public_agent, to_public_mcp_server, to_public_provider,
    update_agent, update_skill, usage_totals, AgentPatch, CreateAgentInput, CreateMcpServerInput,
    CreateSkillInput, SkillPatch,
};

type ApiResult = AppResult<Response>;

fn ok_json<T: Serialize>(value: T) -> ApiResult {
    Ok(Json(value).into_response())
}

fn created_json<T: Serialize>(value: T) -> ApiResult {
    Ok((StatusCode::CREATED, Json(value)).into_response())
}

fn parse_body(payload: Result<Json<Value>, JsonRejection>) -> AppResult<Value> {
    payload
        .map(|j| j.0)
        .map_err(|_| AppError::bad_request("invalid JSON"))
}

fn body_object(body: &Value) -> AppResult<&Map<String, Value>> {
    body.as_object()
        .ok_or_else(|| AppError::bad_request("body must be a JSON object"))
}

fn string_arg(body: &Value, key: &str) -> Option<String> {
    body.get(key)
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
}

fn optional_string(body: &Value, key: &str) -> AppResult<Option<Option<String>>> {
    match body.get(key) {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(Value::String(s)) => Ok(Some(Some(s.clone()))),
        Some(_) => Err(AppError::bad_request(format!("{key} must be a string"))),
    }
}

fn parse_limit_param(raw: Option<&String>, fallback: i64, max: i64) -> i64 {
    match raw.and_then(|s| s.parse::<f64>().ok()) {
        Some(n) if n.is_finite() => (n.trunc() as i64).clamp(1, max),
        _ => fallback,
    }
}

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/events", get(events_sse))
        .route("/api/settings", get(get_settings_handler).put(put_settings_handler))
        .route("/api/providers", post(create_provider_handler))
        .route("/api/providers/{id}/test", post(test_provider_handler))
        .route("/api/rooms", get(rooms_handler))
        .route("/api/agents", get(list_agents_handler).post(create_agent_handler))
        .route(
            "/api/agents/{id}",
            get(get_agent_handler)
                .patch(patch_agent_handler)
                .delete(delete_agent_handler),
        )
        .route("/api/agents/{id}/skills", put(set_agent_skills_handler))
        .route("/api/agents/{id}/mcp-tools", put(set_agent_mcp_tools_handler))
        .route("/api/skills", get(list_skills_handler).post(create_skill_handler))
        .route(
            "/api/skills/{id}",
            axum::routing::patch(patch_skill_handler).delete(delete_skill_handler),
        )
        .route("/api/tasks", get(list_tasks_handler).post(create_task_handler))
        .route("/api/tasks/{id}", get(get_task_handler))
        .route("/api/tasks/{id}/cancel", post(cancel_task_handler))
        .route("/api/tasks/{id}/followup", post(followup_task_handler))
        .route("/api/tasks/{id}/answer", post(answer_task_handler))
        .route("/api/approvals", get(list_approvals_handler))
        .route("/api/approvals/{id}/resolve", post(resolve_approval_handler))
        .route("/api/approval-rules", get(list_approval_rules_handler))
        .route(
            "/api/approval-rules/{room}/{tool}",
            axum::routing::delete(delete_approval_rule_handler),
        )
        .route("/api/brain/graph", get(brain_graph_handler))
        .route("/api/brain/notes", get(brain_notes_handler))
        .route(
            "/api/brain/note",
            get(brain_note_get_handler).patch(brain_note_patch_handler),
        )
        .route("/api/brain/reindex", post(brain_reindex_handler))
        .route("/api/brain/curator", get(brain_curator_get_handler))
        .route("/api/brain/curator/run", post(brain_curator_run_handler))
        .route(
            "/api/brain/curator/runs/{id}/undo",
            post(brain_curator_undo_handler),
        )
        .route("/api/mcp/servers", get(list_mcp_servers_handler).post(create_mcp_server_handler))
        .route("/api/mcp/servers/{id}", axum::routing::delete(delete_mcp_server_handler))
        .route("/api/mcp/servers/{id}/connect", post(connect_mcp_server_handler))
        .route("/api/mcp/servers/{id}/toggle", post(toggle_mcp_server_handler))
        .route("/api/usage", get(usage_handler))
        .with_state(state)
}

// ---------------------------------------------------------------------------
// Health + SSE
// ---------------------------------------------------------------------------

async fn health(State(state): State<Arc<AppState>>) -> ApiResult {
    ok_json(json!({ "ok": true, "activeTasks": running_task_count(&state) }))
}

async fn events_sse(State(state): State<Arc<AppState>>) -> Response {
    let rx = state.events.subscribe();
    let initial = futures_util::stream::once(async {
        Ok::<Event, Infallible>(Event::default().comment("connected"))
    });
    let updates = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|ev| {
            let item = match Event::default().event("office").json_data(&ev) {
                Ok(e) => e,
                Err(_) => Event::default().comment("serialize error"),
            };
            (Ok::<Event, Infallible>(item), rx)
        })
    });
    let stream = initial.chain(updates);
    Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response()
}

// ---------------------------------------------------------------------------
// Settings + providers
// ---------------------------------------------------------------------------

fn settings_payload(state: &AppState) -> AppResult<Value> {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    let settings = get_settings(&conn, &state.config);
    let providers: Vec<_> = list_providers(&conn)?
        .iter()
        .map(to_public_provider)
        .collect();
    Ok(json!({ "settings": settings, "providers": providers }))
}

async fn get_settings_handler(State(state): State<Arc<AppState>>) -> ApiResult {
    ok_json(settings_payload(&state)?)
}

async fn put_settings_handler(
    State(state): State<Arc<AppState>>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult {
    let body = parse_body(payload)?;
    {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::internal("db unavailable"))?;
        apply_settings(&conn, &body)?;
    }
    ok_json(settings_payload(&state)?)
}

async fn create_provider_handler(
    State(state): State<Arc<AppState>>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult {
    let body = parse_body(payload)?;
    let name = string_arg(&body, "name").unwrap_or_default().trim().to_string();
    if name.is_empty() {
        return Err(AppError::bad_request("name is required"));
    }
    let kind = string_arg(&body, "kind").unwrap_or_default();
    if !["anthropic", "openai_compatible"].contains(&kind.as_str()) {
        return Err(AppError::bad_request(
            "kind must be one of: anthropic, openai_compatible",
        ));
    }
    let default_model = string_arg(&body, "defaultModel")
        .unwrap_or_default()
        .trim()
        .to_string();
    if default_model.is_empty() {
        return Err(AppError::bad_request("defaultModel is required"));
    }
    let base_url = string_arg(&body, "baseURL")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let api_key = string_arg(&body, "apiKey").filter(|s| !s.is_empty());
    let public = {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::internal("db unavailable"))?;
        let row = create_provider(&conn, &name, &kind, base_url, api_key, Some(default_model))?;
        to_public_provider(&row)
    };
    created_json(public)
}

async fn test_provider_handler(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
) -> ApiResult {
    let cfg = {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::internal("db unavailable"))?;
        let row = get_provider(&conn, &id)?
            .ok_or_else(|| AppError::not_found("provider not found"))?;
        resolve_provider_config(&row)
    };
    let result = test_provider(&state.http, &cfg).await;
    ok_json(result)
}

// ---------------------------------------------------------------------------
// Rooms + agents
// ---------------------------------------------------------------------------

async fn rooms_handler(State(state): State<Arc<AppState>>) -> ApiResult {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    let mut rooms = Vec::new();
    for room in list_rooms(&conn)? {
        let agents: Vec<_> = list_agents_by_room(&conn, &room.id)?
            .iter()
            .map(|a| to_public_agent(&conn, a))
            .collect::<AppResult<Vec<_>>>()?;
        let (open, active) = crate::store::count_active_by_room(&conn, &room.id)?;
        rooms.push(json!({
            "id": room.id,
            "slug": room.slug,
            "name": room.name,
            "goal": room.goal,
            "agents": agents,
            "openTaskCount": open,
            "activeTaskCount": active,
        }));
    }
    ok_json(json!({ "rooms": rooms }))
}

async fn list_agents_handler(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> ApiResult {
    let Some(slug) = q.get("room").filter(|s| !s.is_empty()) else {
        return Err(AppError::bad_request("room query param is required"));
    };
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    let room = get_room_by_slug(&conn, slug)?
        .ok_or_else(|| AppError::not_found("unknown room"))?;
    let agents: Vec<_> = list_agents_by_room(&conn, &room.id)?
        .iter()
        .map(|a| to_public_agent(&conn, a))
        .collect::<AppResult<Vec<_>>>()?;
    ok_json(json!({ "agents": agents }))
}

async fn create_agent_handler(
    State(state): State<Arc<AppState>>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult {
    let body = parse_body(payload)?;
    let name = string_arg(&body, "name").unwrap_or_default().trim().to_string();
    if name.is_empty() {
        return Err(AppError::bad_request("name is required"));
    }
    let color = match body.get("color") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let re = Regex::new(r"^#[0-9a-fA-F]{6}$").unwrap();
            if !re.is_match(s) {
                return Err(AppError::bad_request("color must be #rrggbb"));
            }
            Some(s.clone())
        }
        Some(_) => return Err(AppError::bad_request("color must be #rrggbb")),
    };
    let provider_id = match optional_string(&body, "providerId")? {
        None => None,
        Some(v) => v,
    };
    for key in ["role", "systemPrompt", "model"] {
        match body.get(key) {
            None | Some(Value::Null) | Some(Value::String(_)) => {}
            Some(_) => return Err(AppError::bad_request(format!("{key} must be a string"))),
        }
    }
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    let room = if let Some(slug) = string_arg(&body, "roomSlug") {
        get_room_by_slug(&conn, &slug)?
    } else if let Some(room_id) = string_arg(&body, "roomId") {
        get_room(&conn, &room_id)?
    } else {
        None
    };
    let room = room.ok_or_else(|| AppError::bad_request("unknown room"))?;
    if let Some(pid) = provider_id.as_deref().filter(|s| !s.is_empty()) {
        if get_provider(&conn, pid)?.is_none() {
            return Err(AppError::bad_request("unknown provider"));
        }
    }
    let agent = create_agent(
        &conn,
        CreateAgentInput {
            room_id: room.id,
            name,
            role: string_arg(&body, "role"),
            color,
            system_prompt: string_arg(&body, "systemPrompt"),
            provider_id: provider_id.filter(|s| !s.is_empty()),
            model: string_arg(&body, "model"),
        },
    )?;
    created_json(agent)
}

async fn get_agent_handler(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
) -> ApiResult {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    let agent = get_agent(&conn, &id)?.ok_or_else(|| AppError::not_found("agent not found"))?;
    let skill_ids: Vec<String> = list_skills_for_agent(&conn, &id)?
        .into_iter()
        .map(|s| s.id)
        .collect();
    let mcp_tools = get_agent_mcp_tools(&conn, &id)?;
    ok_json(json!({ "agent": agent, "skillIds": skill_ids, "mcpTools": mcp_tools }))
}

async fn patch_agent_handler(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult {
    let body = parse_body(payload)?;
    body_object(&body)?;
    let mut patch = AgentPatch::default();
    if let Some(v) = body.get("name") {
        let Some(name) = v.as_str().map(|s| s.trim()).filter(|s| !s.is_empty()) else {
            return Err(AppError::bad_request("name must not be empty"));
        };
        patch.name = Some(name.to_string());
    }
    if let Some(v) = body.get("color") {
        match v {
            Value::Null => patch.color = Some(None),
            Value::String(s) => {
                let re = Regex::new(r"^#[0-9a-fA-F]{6}$").unwrap();
                if !re.is_match(s) {
                    return Err(AppError::bad_request("color must be #rrggbb"));
                }
                patch.color = Some(Some(s.clone()));
            }
            _ => return Err(AppError::bad_request("color must be #rrggbb")),
        }
    }
    for (key, slot) in [
        ("role", 0),
        ("systemPrompt", 1),
        ("model", 2),
        ("providerId", 3),
    ] {
        if let Some(opt) = optional_string(&body, key)? {
            if key == "providerId" {
                if let Some(v) = &opt {
                    if v.trim().is_empty() {
                        return Err(AppError::bad_request(
                            "providerId must be a non-empty string or null",
                        ));
                    }
                }
            }
            let value = opt.map(|s| if key == "providerId" { s.trim().to_string() } else { s });
            match slot {
                0 => patch.role = Some(value),
                1 => patch.system_prompt = Some(value),
                2 => patch.model = Some(value),
                _ => patch.provider_id = Some(value),
            }
        }
    }
    if let Some(v) = body.get("enabled") {
        let b = v
            .as_bool()
            .ok_or_else(|| AppError::bad_request("enabled must be a boolean"))?;
        patch.enabled = Some(b);
    }
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    if let Some(Some(pid)) = &patch.provider_id {
        if get_provider(&conn, pid)?.is_none() {
            return Err(AppError::bad_request("unknown provider"));
        }
    }
    let updated = update_agent(&conn, &id, patch)?
        .ok_or_else(|| AppError::not_found("agent not found"))?;
    ok_json(updated)
}

async fn delete_agent_handler(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
) -> ApiResult {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    match delete_agent(&conn, &id)? {
        "notfound" => Err(AppError::not_found("agent not found")),
        "busy" => Err(AppError::conflict("agent has an active task")),
        _ => ok_json(json!({ "deleted": true })),
    }
}

async fn set_agent_skills_handler(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult {
    let body = parse_body(payload)?;
    let Some(arr) = body.get("skillIds").and_then(|v| v.as_array()) else {
        return Err(AppError::bad_request("skillIds must be an array of strings"));
    };
    let mut ids = Vec::new();
    for v in arr {
        let Some(s) = v.as_str() else {
            return Err(AppError::bad_request("skillIds must be an array of strings"));
        };
        ids.push(s.to_string());
    }
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    if get_agent(&conn, &id)?.is_none() {
        return Err(AppError::not_found("agent not found"));
    }
    let skill_ids = set_agent_skills(&conn, &id, &ids)?;
    ok_json(json!({ "skillIds": skill_ids }))
}

async fn set_agent_mcp_tools_handler(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult {
    let body = parse_body(payload)?;
    let Some(arr) = body.get("tools").and_then(|v| v.as_array()) else {
        return Err(AppError::bad_request("tools must be an array"));
    };
    let mut list = Vec::new();
    for t in arr {
        let server_id = t.get("serverId").and_then(|v| v.as_str());
        let tool_name = t.get("toolName").and_then(|v| v.as_str());
        match (server_id, tool_name) {
            (Some(sid), Some(tn)) if !tn.trim().is_empty() => {
                list.push((sid.to_string(), tn.to_string()))
            }
            _ => {
                return Err(AppError::bad_request(
                    "each tool needs serverId and toolName strings",
                ))
            }
        }
    }
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    if get_agent(&conn, &id)?.is_none() {
        return Err(AppError::not_found("agent not found"));
    }
    let mcp_tools = set_agent_mcp_tools(&conn, &id, &list)?;
    ok_json(json!({ "mcpTools": mcp_tools }))
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

async fn list_skills_handler(State(state): State<Arc<AppState>>) -> ApiResult {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    let skills = list_skills(&conn)?;
    ok_json(json!({ "skills": skills }))
}

async fn create_skill_handler(
    State(state): State<Arc<AppState>>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult {
    let body = parse_body(payload)?;
    let name = string_arg(&body, "name").unwrap_or_default().trim().to_string();
    if name.is_empty() {
        return Err(AppError::bad_request("name is required"));
    }
    let allowlist = match body.get("toolAllowlist") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect(),
        Some(_) => return Err(AppError::bad_request("toolAllowlist must be an array")),
    };
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    let skill = create_skill(
        &conn,
        CreateSkillInput {
            name,
            description: string_arg(&body, "description"),
            prompt: string_arg(&body, "prompt"),
            tool_allowlist: allowlist,
            default_model: string_arg(&body, "defaultModel"),
        },
    )?;
    created_json(skill)
}

async fn patch_skill_handler(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult {
    let body = parse_body(payload)?;
    body_object(&body)?;
    let mut patch = SkillPatch::default();
    if let Some(v) = body.get("name") {
        let Some(name) = v.as_str().map(|s| s.trim()).filter(|s| !s.is_empty()) else {
            return Err(AppError::bad_request("name must not be empty"));
        };
        patch.name = Some(name.to_string());
    }
    if let Some(opt) = optional_string(&body, "description")? {
        patch.description = Some(opt);
    }
    if let Some(opt) = optional_string(&body, "prompt")? {
        patch.prompt = Some(opt);
    }
    if let Some(opt) = optional_string(&body, "defaultModel")? {
        patch.default_model = Some(opt);
    }
    if let Some(v) = body.get("toolAllowlist") {
        let Some(arr) = v.as_array() else {
            return Err(AppError::bad_request("toolAllowlist must be an array"));
        };
        patch.tool_allowlist = Some(
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect(),
        );
    }
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    let updated = update_skill(&conn, &id, patch)?
        .ok_or_else(|| AppError::not_found("skill not found"))?;
    ok_json(updated)
}

async fn delete_skill_handler(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
) -> ApiResult {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    if !delete_skill(&conn, &id)? {
        return Err(AppError::not_found("skill not found"));
    }
    ok_json(json!({ "deleted": true }))
}

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

async fn create_task_handler(
    State(state): State<Arc<AppState>>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult {
    let body = parse_body(payload)?;
    let title = string_arg(&body, "title").unwrap_or_default().trim().to_string();
    if title.is_empty() {
        return Err(AppError::bad_request("title is required"));
    }
    let (task, room_id) = {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::internal("db unavailable"))?;
        let room = if let Some(slug) = string_arg(&body, "roomSlug") {
            get_room_by_slug(&conn, &slug)?
        } else if let Some(room_id) = string_arg(&body, "roomId") {
            get_room(&conn, &room_id)?
        } else {
            None
        };
        let room = room.ok_or_else(|| AppError::bad_request("unknown room"))?;
        let agent_id = string_arg(&body, "agentId").filter(|s| !s.is_empty());
        if let Some(aid) = &agent_id {
            let agent = get_agent(&conn, aid)?;
            match agent {
                Some(a) if a.room_id == room.id => {}
                _ => return Err(AppError::bad_request("agent does not belong to this room")),
            }
        }
        let description = string_arg(&body, "description")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let task = create_task(&conn, &room.id, &title, description, agent_id)?;
        (task, room.id)
    };
    state.events.emit(
        OfficeEvent::new("task.created")
            .room(room_id.clone())
            .task(task.id.clone())
            .status(task.status.clone())
            .title(task.title.clone()),
    );
    kick_room(state.clone(), &room_id);
    created_json(task)
}

async fn list_tasks_handler(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> ApiResult {
    let Some(slug) = q.get("room").filter(|s| !s.is_empty()) else {
        return Err(AppError::bad_request("room query param is required"));
    };
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    let room = get_room_by_slug(&conn, slug)?
        .ok_or_else(|| AppError::not_found("unknown room"))?;
    let tasks = list_tasks_by_room(&conn, &room.id)?;
    ok_json(json!({ "tasks": tasks }))
}

async fn get_task_handler(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
) -> ApiResult {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    let task = get_task(&conn, &id)?.ok_or_else(|| AppError::not_found("task not found"))?;
    let events = list_events(&conn, &id, None)?;
    ok_json(json!({ "task": task, "events": events }))
}

async fn cancel_task_handler(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
) -> ApiResult {
    let task = cancel_task(&state, &id)?
        .ok_or_else(|| AppError::not_found("task not found"))?;
    ok_json(task)
}

async fn followup_task_handler(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult {
    let body = parse_body(payload)?;
    let text = string_arg(&body, "text").unwrap_or_default().trim().to_string();
    if text.is_empty() {
        return Err(AppError::bad_request("text is required"));
    }
    let task = followup_task(&state, &id, &text)?;
    ok_json(task)
}

async fn answer_task_handler(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult {
    let body = parse_body(payload)?;
    let text = string_arg(&body, "text").unwrap_or_default().trim().to_string();
    if text.is_empty() {
        return Err(AppError::bad_request("text is required"));
    }
    let task = answer_question(&state, &id, &text)?;
    ok_json(task)
}

// ---------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------

async fn list_approvals_handler(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> ApiResult {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    let mut room_id = q.get("room").cloned().filter(|s| !s.is_empty());
    if let Some(r) = room_id.clone() {
        if let Some(room) = get_room_by_slug(&conn, &r)? {
            room_id = Some(room.id);
        }
    }
    let status = q.get("status").map(|s| s.as_str());
    let approvals = list_approvals(&conn, status, room_id.as_deref())?;
    ok_json(json!({ "approvals": approvals }))
}

async fn resolve_approval_handler(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult {
    let body = parse_body(payload)?;
    let decision = string_arg(&body, "decision").unwrap_or_default();
    if decision != "approve" && decision != "reject" {
        return Err(AppError::bad_request("decision must be approve or reject"));
    }
    let remember = body.get("remember").and_then(|v| v.as_bool()).unwrap_or(false);
    let updated = resolve_approval_flow(state.clone(), &id, decision == "approve", remember).await?;
    ok_json(updated)
}

async fn list_approval_rules_handler(State(state): State<Arc<AppState>>) -> ApiResult {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    let rules = list_approval_rules(&conn)?;
    ok_json(json!({ "rules": rules }))
}

async fn delete_approval_rule_handler(
    State(state): State<Arc<AppState>>,
    AxPath((room, tool)): AxPath<(String, String)>,
) -> ApiResult {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    if !delete_approval_rule(&conn, &room, &tool)? {
        return Err(AppError::not_found("approval rule not found"));
    }
    ok_json(json!({ "deleted": true }))
}

// ---------------------------------------------------------------------------
// Brain
// ---------------------------------------------------------------------------

async fn brain_graph_handler(State(state): State<Arc<AppState>>) -> ApiResult {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    let vault = ensure_vault(&conn, &state.config)?;
    let graph = get_graph(&conn)?;
    let mut value = serde_json::to_value(graph)
        .map_err(|e| AppError::internal(format!("serialize graph: {e}")))?;
    if let Some(obj) = value.as_object_mut() {
        obj.insert(
            "vaultPath".to_string(),
            json!(vault.to_string_lossy().to_string()),
        );
    }
    ok_json(value)
}

async fn brain_notes_handler(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> ApiResult {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    ensure_vault(&conn, &state.config)?;
    let query = q.get("q").map(|s| s.trim().to_string()).unwrap_or_default();
    let type_filter = q
        .get("type")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let room_filter = q
        .get("room")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let tag = q
        .get("tag")
        .map(|s| s.trim().trim_start_matches('#').to_string())
        .filter(|s| !s.is_empty());
    let notes = if !query.is_empty() {
        search_notes(
            &conn,
            &query,
            SearchOpts {
                limit: Some(parse_limit_param(q.get("limit"), 20, 100)),
                type_filter,
                room_filter,
                tag,
                ..Default::default()
            },
        )?
    } else {
        list_notes(
            &conn,
            ListNotesFilter {
                type_filter,
                room_filter,
                tag,
                limit: Some(parse_limit_param(q.get("limit"), 50, 200)),
            },
        )?
    };
    ok_json(json!({ "notes": notes }))
}

async fn brain_note_get_handler(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> ApiResult {
    let raw = q.get("path").map(|s| s.as_str()).unwrap_or("");
    if raw.is_empty() || !is_safe_vault_path(raw) {
        return Err(AppError::bad_request("invalid vault path"));
    }
    let path = normalize_vault_path(raw);
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    ensure_vault(&conn, &state.config)?;
    let detail = get_note(&conn, &path)?.ok_or_else(|| AppError::not_found("note not found"))?;
    ok_json(detail)
}

async fn brain_note_patch_handler(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult {
    let body = parse_body(payload)?;
    body_object(&body)?;
    let Some(next_body) = body.get("body").and_then(|v| v.as_str()) else {
        return Err(AppError::bad_request("body must be a string"));
    };
    let raw = q.get("path").map(|s| s.as_str()).unwrap_or("");
    if raw.is_empty() || !is_safe_vault_path(raw) {
        return Err(AppError::bad_request("invalid vault path"));
    }
    let path = normalize_vault_path(raw);
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    let vault = ensure_vault(&conn, &state.config)?;
    let detail = update_note_body(&conn, &vault, &path, next_body)?;
    ok_json(detail)
}

async fn brain_reindex_handler(State(state): State<Arc<AppState>>) -> ApiResult {
    let result = {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::internal("db unavailable"))?;
        let vault = ensure_vault(&conn, &state.config)?;
        reindex_vault(&conn, &vault)?
    };
    state.events.emit(OfficeEvent::new("brain.reindexed"));
    ok_json(result)
}

async fn brain_curator_get_handler(State(state): State<Arc<AppState>>) -> ApiResult {
    ok_json(curator_status(&state)?)
}

async fn brain_curator_run_handler(State(state): State<Arc<AppState>>) -> ApiResult {
    let run = organize_now(state.clone(), "manual").await?;
    ok_json(run)
}

async fn brain_curator_undo_handler(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
) -> ApiResult {
    let run = undo_curator_run(&state, &id)?;
    ok_json(run)
}

// ---------------------------------------------------------------------------
// MCP
// ---------------------------------------------------------------------------

async fn list_mcp_servers_handler(State(state): State<Arc<AppState>>) -> ApiResult {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    let servers: Vec<_> = list_mcp_servers(&conn)?
        .iter()
        .map(to_public_mcp_server)
        .collect();
    ok_json(json!({ "servers": servers }))
}

async fn create_mcp_server_handler(
    State(state): State<Arc<AppState>>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult {
    let body = parse_body(payload)?;
    let name = string_arg(&body, "name").unwrap_or_default().trim().to_string();
    if name.is_empty() {
        return Err(AppError::bad_request("name is required"));
    }
    let transport = string_arg(&body, "transport").unwrap_or_default();
    if transport != "stdio" && transport != "http" {
        return Err(AppError::bad_request("transport must be stdio or http"));
    }
    let mut env = std::collections::BTreeMap::new();
    if let Some(Value::Object(obj)) = body.get("env") {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                env.insert(k.clone(), s.to_string());
            }
        }
    }
    let args: Vec<String> = body
        .get("args")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|a| a.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let public = {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::internal("db unavailable"))?;
        let row = create_mcp_server(
            &conn,
            CreateMcpServerInput {
                name,
                transport,
                command: string_arg(&body, "command"),
                args,
                url: string_arg(&body, "url"),
                env,
            },
        )?;
        to_public_mcp_server(&row)
    };
    created_json(public)
}

async fn delete_mcp_server_handler(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
) -> ApiResult {
    state.mcp.disconnect(&id).await;
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    if !delete_mcp_server(&conn, &id)? {
        return Err(AppError::not_found("server not found"));
    }
    ok_json(json!({ "deleted": true }))
}

async fn connect_mcp_server_handler(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
) -> ApiResult {
    {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::internal("db unavailable"))?;
        if get_mcp_server(&conn, &id)?.is_none() {
            return Err(AppError::not_found("server not found"));
        }
    }
    match connect_and_cache(&state, &id, default_timeout_ms()).await {
        Ok(tools) => ok_json(json!({ "tools": tools })),
        Err(message) => {
            if message.contains("disabled") {
                Err(AppError::conflict(message))
            } else {
                Err(AppError::bad_gateway(message))
            }
        }
    }
}

async fn toggle_mcp_server_handler(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult {
    let body = parse_body(payload)?;
    let Some(enabled) = body.get("enabled").and_then(|v| v.as_bool()) else {
        return Err(AppError::bad_request("enabled must be a boolean"));
    };
    let public = {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::internal("db unavailable"))?;
        let updated = set_mcp_server_enabled(&conn, &id, enabled)?
            .ok_or_else(|| AppError::not_found("server not found"))?;
        to_public_mcp_server(&updated)
    };
    if !enabled {
        state.mcp.disconnect(&id).await;
    }
    ok_json(public)
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

async fn usage_handler(State(state): State<Arc<AppState>>) -> ApiResult {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    let settings = get_settings(&conn, &state.config);
    let totals = usage_totals(
        &conn,
        settings.input_cost_per_million,
        settings.output_cost_per_million,
    )?;
    let mut value = serde_json::to_value(totals)
        .map_err(|e| AppError::internal(format!("serialize usage: {e}")))?;
    if let Some(obj) = value.as_object_mut() {
        obj.insert(
            "inputCostPerMillion".to_string(),
            json!(settings.input_cost_per_million),
        );
        obj.insert(
            "outputCostPerMillion".to_string(),
            json!(settings.output_cost_per_million),
        );
    }
    ok_json(value)
}
