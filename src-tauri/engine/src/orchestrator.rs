use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use crate::events::{now_iso, OfficeEvent};
use crate::mcp::{call_assigned_tool, encode_tool_name, get_agent_mcp_specs, McpCallResult};
use crate::providers::{stream_chat, Msg, ProviderConfig, ToolSpec};
use crate::state::AppState;
use crate::store::{
    append_event, claim_next_task, create_approval, get_agent, get_agent_mcp_tools,
    get_approval, get_mcp_server_by_name, get_provider, get_room, get_task, has_approval_rule, list_agents_by_room,
    list_events, list_providers, list_rooms, list_skills_for_agent, requeue_stale_tasks, resolve_approval,
    resolve_provider_config, set_task_status, AgentRow, ApprovalRow, TaskEventRow, TaskPatch, TaskRow,
};
use crate::tools::{
    all_tool_specs, context_for_task, execute_builtin, risk_for_tool, tool_needs_approval, ToolExecCtx, ToolResult,
    BUILTIN_TOOL_NAMES,
};
use crate::brain::{SearchOpts, search_notes};
use crate::settings::get_settings;
use crate::error::{AppError, AppResult};

pub const MAX_TOOL_CALLS_PER_STEP: usize = 8;
const STEP_TIMEOUT_MS: u64 = 120_000;

pub fn running_task_count(state: &AppState) -> i64 {
    state.runs.count() as i64
}

fn emit_task(state: &AppState, task: &TaskRow, kind: &str) {
    state.events.emit(
        OfficeEvent::new(kind)
            .room(task.room_id.clone())
            .task(task.id.clone())
            .status(task.status.clone())
            .title(task.title.clone()),
    );
}

fn record_event(state: &AppState, task: &TaskRow, kind: &str, payload: Value) -> AppResult<TaskEventRow> {
    let ev = {
        let conn = state.db.lock().map_err(|_| AppError::internal("db unavailable"))?;
        append_event(&conn, &task.id, kind, &payload)?
    };
    state
        .events
        .emit(OfficeEvent::new("task.event").room(task.room_id.clone()).task(task.id.clone()));
    Ok(ev)
}

fn total_tokens(
    prev_in: i64,
    run_in: i64,
    prev_out: i64,
    run_out: i64,
) -> (Option<i64>, Option<i64>) {
    let input = prev_in + run_in;
    let output = prev_out + run_out;
    (if input > 0 { Some(input) } else { None }, if output > 0 { Some(output) } else { None })
}

fn transcript_digest(conn: &rusqlite::Connection, task: &TaskRow) -> AppResult<Option<String>> {
    let events = list_events(conn, &task.id, None)?;
    let mut lines: Vec<String> = Vec::new();
    for e in events {
        let c = &e.content;
        let text_of = |key: &str| c.get(key).and_then(|v| v.as_str()).unwrap_or("").to_string();
        match e.kind.as_str() {
            "note" => lines.push(format!("[note] {}", text_of("text"))),
            "followup" => lines.push(format!("[follow-up] {}", text_of("text"))),
            "question" => lines.push(format!("[question] {}", text_of("text"))),
            "answer" => lines.push(format!("[answer] {}", text_of("text"))),
            "tool_call" => {
                let args = c.get("arguments").cloned().unwrap_or_else(|| json!({}));
                lines.push(format!("[tool] {}({})", text_of("name"), args));
            }
            "tool_result" => {
                let content = text_of("content");
                lines.push(format!("[result] {}", content.chars().take(500).collect::<String>()));
            }
            "error" => lines.push(format!("[error] {}", text_of("message"))),
            "approval_requested" => lines.push(format!(
                "[approval requested] {} ({})",
                text_of("name"),
                text_of("risk")
            )),
            "approval_resolved" => lines.push(format!(
                "[approval {}] {}",
                text_of("status"),
                text_of("name")
            )),
            _ => {}
        }
    }
    if let Some(result) = &task.result {
        if !result.is_empty() {
            lines.push(format!("Previous final answer: {result}"));
        }
    }
    if lines.is_empty() {
        return Ok(None);
    }
    Ok(Some(format!("Previous run transcript:\n{}", lines.join("\n"))))
}

fn resolve_agent_config(conn: &rusqlite::Connection, agent: &AgentRow) -> AppResult<Option<ProviderConfig>> {
    let mut row = match &agent.provider_id {
        Some(pid) => get_provider(conn, pid)?,
        None => None,
    };
    if row.is_none() {
        row = list_providers(conn)?.into_iter().find(|p| p.enabled);
    }
    let Some(row) = row else { return Ok(None) };
    let mut cfg = resolve_provider_config(&row);
    if let Some(m) = &agent.model {
        if !m.trim().is_empty() {
            cfg.model = m.clone();
        }
    }
    if cfg.model.trim().is_empty() {
        return Ok(None);
    }
    Ok(Some(cfg))
}

/// Claim a queued task for an idle agent and spawn its run. The running set is
/// marked before the task leaves the DB lock so concurrent kicks can't requeue it.
pub fn claim_and_run(state: Arc<AppState>, agent_id: &str) {
    let task = {
        let Ok(conn) = state.db.lock() else { return };
        let Ok(Some(task)) = claim_next_task(&conn, agent_id) else { return };
        if !state.runs.try_start(&task.id) {
            return;
        }
        task
    };
    emit_task(&state, &task, "task.updated");
    let token = CancellationToken::new();
    state.runs.set_controller(&task.id, token.clone());
    tokio::spawn(run_task_registered(state, task.id, token));
}

fn claim_and_run_guard(state: Arc<AppState>, agent_id: &str) {
    // If the agent is still blocked (waiting approval/input), claim_next_task
    // returns None and nothing is spawned.
    claim_and_run(state, agent_id);
}

/// Reconcile crash/restart leftovers and let idle agents claim queued tasks.
pub fn kick_room(state: Arc<AppState>, room_id: &str) {
    let (stale, agents) = {
        let Ok(conn) = state.db.lock() else { return };
        let live = state.runs.live_ids();
        let stale = requeue_stale_tasks(&conn, room_id, &live).unwrap_or_default();
        for t in &stale {
            let _ = append_event(
                &conn,
                &t.id,
                "status",
                &json!({"status": "queued", "note": "requeued after interruption"}),
            );
        }
        let agents = list_agents_by_room(&conn, room_id).unwrap_or_default();
        (stale, agents)
    };
    for t in &stale {
        if let Some(updated) = get_task_from_state(&state, &t.id) {
            state
                .events
                .emit(OfficeEvent::new("task.event").room(updated.room_id.clone()).task(updated.id.clone()));
            emit_task(&state, &updated, "task.updated");
        }
    }
    for agent in agents {
        if agent.enabled {
            claim_and_run(state.clone(), &agent.id);
        }
    }
}

fn get_task_from_state(state: &AppState, task_id: &str) -> Option<TaskRow> {
    let conn = state.db.lock().ok()?;
    get_task(&conn, task_id).ok().flatten()
}

pub fn kick_all_rooms(state: Arc<AppState>) {
    let rooms = {
        let Ok(conn) = state.db.lock() else { return };
        list_rooms(&conn).unwrap_or_default()
    };
    for room in rooms {
        kick_room(state.clone(), &room.id);
    }
}

fn mark_pending_approvals_rejected(conn: &rusqlite::Connection, task_id: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE approvals SET status = 'rejected', resolved_at = ? WHERE task_id = ? AND status = 'pending'",
        rusqlite::params![now_iso(), task_id],
    )?;
    Ok(())
}

pub fn cancel_task(state: &Arc<AppState>, task_id: &str) -> AppResult<Option<TaskRow>> {
    let task = {
        let conn = state.db.lock().map_err(|_| AppError::internal("db unavailable"))?;
        get_task(&conn, task_id)?
    };
    let Some(task) = task else { return Ok(None) };
    if ["done", "failed", "cancelled"].contains(&task.status.as_str()) {
        return Ok(Some(task));
    }
    if task.status == "working" && state.runs.cancel(task_id) {
        // The running loop observes cancellation and finalizes as cancelled.
        let current = get_task_from_state(state, task_id)
            .ok_or_else(|| AppError::internal("task vanished"))?;
        return Ok(Some(current));
    }
    let updated = {
        let conn = state.db.lock().map_err(|_| AppError::internal("db unavailable"))?;
        mark_pending_approvals_rejected(&conn, task_id)?;
        let updated = set_task_status(
            &conn,
            task_id,
            "cancelled",
            TaskPatch {
                error: Some(Some("cancelled by user".to_string())),
                ..Default::default()
            },
        )?;
        if let Some(t) = &updated {
            append_event(&conn, task_id, "status", &json!({"status": "cancelled"}))?;
            let _ = t;
        }
        updated
    };
    if let Some(t) = &updated {
        state
            .events
            .emit(OfficeEvent::new("task.event").room(t.room_id.clone()).task(t.id.clone()));
        emit_task(state, t, "task.updated");
        if let Some(agent_id) = &task.assigned_agent_id {
            claim_and_run_guard(state.clone(), agent_id);
        }
    }
    Ok(updated)
}

/// Finalize a run and emit events. Token totals are stored across runs.
async fn finalize_task(
    state: &Arc<AppState>,
    task_id: &str,
    status: &str,
    result: Option<String>,
    error: Option<String>,
    input_tokens: Option<i64>,
    output_tokens: Option<i64>,
) {
    let updated = {
        let Ok(conn) = state.db.lock() else { return };
        let updated = set_task_status(
            &conn,
            task_id,
            status,
            TaskPatch {
                result: result.map(Some),
                error: error.clone().map(Some),
                input_tokens: Some(input_tokens),
                output_tokens: Some(output_tokens),
                ..Default::default()
            },
        )
        .ok()
        .flatten();
        if let Some(t) = &updated {
            if status == "failed" {
                if let Some(err) = &error {
                    let _ = append_event(&conn, task_id, "error", &json!({"message": err}));
                }
            }
            let _ = append_event(&conn, task_id, "status", &json!({"status": status}));
            let _ = t;
        }
        updated
    };
    if let Some(t) = updated {
        state
            .events
            .emit(OfficeEvent::new("task.event").room(t.room_id.clone()).task(t.id.clone()));
        emit_task(state, &t, "task.updated");
        if status == "done" {
            state.events.emit(
                OfficeEvent::new("task.done")
                    .room(t.room_id.clone())
                    .task(t.id.clone())
                    .status("done")
                    .title(t.title.clone()),
            );
        }
    }
}

/// Public entry for running/retrying a task (tests + manual triggers).
pub async fn run_task(state: Arc<AppState>, task_id: String) {
    if !state.runs.try_start(&task_id) {
        return;
    }
    let token = CancellationToken::new();
    state.runs.set_controller(&task_id, token.clone());
    run_task_registered(state, task_id, token).await;
}

async fn run_task_registered(state: Arc<AppState>, task_id: String, token: CancellationToken) {
    run_task_inner(state.clone(), &task_id, token.clone()).await;
    state.runs.finish(&task_id);
    if let Some(agent_id) = get_task_from_state(&state, &task_id).and_then(|t| t.assigned_agent_id) {
        claim_and_run_guard(state, &agent_id);
    }
}

async fn mcp_precheck(state: &AppState, agent_id: &str, namespaced: &str) -> Result<(), String> {
    let Some(dot) = namespaced.find('.') else {
        return Err(format!("invalid tool name: {namespaced}"));
    };
    if dot == 0 {
        return Err(format!("invalid tool name: {namespaced}"));
    }
    let server_name = &namespaced[..dot];
    let tool_name = &namespaced[dot + 1..];
    let conn = state.db.lock().map_err(|_| "db unavailable".to_string())?;
    let assigned = get_agent_mcp_tools(&conn, agent_id)
        .map_err(|e| e.message)?
        .iter()
        .any(|a| a.server_name == server_name && a.tool_name == tool_name);
    if !assigned {
        return Err(format!("tool not assigned to this agent: {namespaced}"));
    }
    let server = get_mcp_server_by_name(&conn, server_name).map_err(|e| e.message)?;
    match server {
        None => Err(format!("tool not assigned to this agent: {namespaced}")),
        Some(s) if !s.enabled => Err(format!("mcp server disabled: {server_name}")),
        Some(_) => Ok(()),
    }
}

async fn run_task_inner(state: Arc<AppState>, task_id: &str, token: CancellationToken) {
    let Some(task) = get_task_from_state(&state, task_id) else { return };
    let Some(agent) = task
        .assigned_agent_id
        .as_deref()
        .and_then(|id| get_agent_from_state(&state, id))
    else {
        return;
    };
    let prev_in = task.input_tokens.unwrap_or(0);
    let prev_out = task.output_tokens.unwrap_or(0);
    let mut run_in: i64 = 0;
    let mut run_out: i64 = 0;

    let (settings, room, cfg, skills) = {
        let Ok(conn) = state.db.lock() else { return };
        let settings = get_settings(&conn, &state.config);
        let room = get_room(&conn, &task.room_id).ok().flatten();
        let cfg = resolve_agent_config(&conn, &agent).ok().flatten();
        let skills = list_skills_for_agent(&conn, &agent.id).unwrap_or_default();
        (settings, room, cfg, skills)
    };
    let Some(mut cfg) = cfg else {
        let (ti, to) = total_tokens(prev_in, run_in, prev_out, run_out);
        finalize_task(
            &state,
            task_id,
            "failed",
            None,
            Some("No provider configured — add one in Settings.".to_string()),
            ti,
            to,
        )
        .await;
        return;
    };
    if agent.model.as_deref().map(|m| m.trim().is_empty()).unwrap_or(true) {
        if let Some(m) = skills.iter().find_map(|s| s.default_model.clone().filter(|m| !m.trim().is_empty())) {
            cfg.model = m;
        }
    }

    // Mark working + record status event.
    {
        let (updated, events) = {
            let Ok(conn) = state.db.lock() else { return };
            let updated = set_task_status(&conn, task_id, "working", TaskPatch::default()).ok().flatten();
            let mut evs: Vec<TaskEventRow> = Vec::new();
            if let Ok(e) = append_event(&conn, task_id, "status", &json!({"status": "working"})) {
                evs.push(e);
            }
            (updated, evs)
        };
        if let Some(t) = &updated {
            if !events.is_empty() {
                state
                    .events
                    .emit(OfficeEvent::new("task.event").room(t.room_id.clone()).task(t.id.clone()));
            }
            emit_task(&state, t, "task.updated");
        }
    }

    // Ambient Brain context (index-only read; never creates vault dirs).
    let ambient_query = [task.title.as_str(), task.description.as_deref().unwrap_or("")]
        .iter()
        .filter(|s| !s.trim().is_empty())
        .cloned()
        .collect::<Vec<_>>()
        .join(" ");
    let ambient_notes = if !ambient_query.trim().is_empty() {
        let conn = state.db.lock().ok();
        conn.and_then(|c| {
            search_notes(
                &c,
                &ambient_query,
                SearchOpts {
                    limit: Some(5),
                    scope: "ambient".to_string(),
                    room: room.as_ref().map(|r| r.slug.clone()),
                    agent: Some(agent.name.clone()),
                    ..Default::default()
                },
            )
            .ok()
        })
        .unwrap_or_default()
    } else {
        Vec::new()
    };
    let mut prompt_parts: Vec<String> = Vec::new();
    prompt_parts.push(
        agent
            .system_prompt
            .clone()
            .unwrap_or_else(|| format!("You are {}, an AI agent.", agent.name)),
    );
    if let Some(goal) = room.as_ref().and_then(|r| r.goal.clone()).filter(|g| !g.trim().is_empty()) {
        prompt_parts.push(format!("Room goal: {goal}"));
    }
    for s in &skills {
        prompt_parts.push(format!("## Skill: {}\n{}", s.name, s.prompt.clone().unwrap_or_default()));
    }
    if !ambient_notes.is_empty() {
        let mut block = vec!["## Brain context (relevant notes from the shared vault)".to_string()];
        for n in &ambient_notes {
            block.push(format!(
                "- {} [{}, confidence {}] — {} (path: {})",
                n.title, n.note_type, n.confidence, n.excerpt, n.path
            ));
        }
        prompt_parts.push(block.join("\n"));
    }
    let system_prompt = prompt_parts
        .into_iter()
        .filter(|p| !p.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");

    let mut messages: Vec<Msg> = vec![
        Msg::new("system", system_prompt),
        Msg::new(
            "user",
            if let Some(desc) = task.description.as_deref().filter(|d| !d.trim().is_empty()) {
                format!("{}\n\n{}", task.title, desc)
            } else {
                task.title.clone()
            },
        ),
    ];
    {
        let conn = state.db.lock().ok();
        if let Some(conn) = conn {
            if let Ok(Some(digest)) = transcript_digest(&conn, &task) {
                messages.push(Msg::new("user", digest));
            }
        }
    }

    // Tool availability: equipped skill allowlists filter builtins; MCP tools come from assignments.
    let skill_allow: HashSet<String> = skills
        .iter()
        .flat_map(|s| s.tool_allowlist.iter().cloned())
        .collect();
    let builtin_names: HashSet<String> = if skill_allow.is_empty() {
        BUILTIN_TOOL_NAMES.iter().map(|s| s.to_string()).collect()
    } else {
        BUILTIN_TOOL_NAMES
            .iter()
            .filter(|n| skill_allow.contains(**n))
            .map(|s| s.to_string())
            .collect()
    };
    let builtin_specs: Vec<ToolSpec> = all_tool_specs()
        .into_iter()
        .filter(|t| builtin_names.contains(&t.name))
        .collect();

    let mcp_result = get_agent_mcp_specs(&state, &agent.id, Some(&token), 10_000).await;
    for w in &mcp_result.warnings {
        let _ = record_event(&state, &task, "note", json!({"text": w}));
    }
    let mut mcp_name_map: HashMap<String, String> = HashMap::new();
    let mut encoded_mcp_specs: Vec<ToolSpec> = Vec::new();
    for s in mcp_result.specs {
        let enc = encode_tool_name(&s.name);
        mcp_name_map.insert(enc.clone(), s.name.clone());
        encoded_mcp_specs.push(ToolSpec {
            name: enc,
            description: s.description,
            parameters: s.parameters,
        });
    }
    let mut tool_specs = builtin_specs;
    tool_specs.extend(encoded_mcp_specs);

    let max_steps = settings.max_steps_per_task.max(1);
    let max_tokens = settings.max_tokens_per_task.max(1);

    let mut ctx = match context_for_task(&state, task_id, &agent.id, token.clone()) {
        Ok(c) => c,
        Err(e) => {
            let (ti, to) = total_tokens(prev_in, run_in, prev_out, run_out);
            finalize_task(&state, task_id, "failed", None, Some(e.message), ti, to).await;
            return;
        }
    };
    ctx.url_cache = HashMap::new();

    for step in 1..=max_steps {
        if token.is_cancelled() {
            let (ti, to) = total_tokens(prev_in, run_in, prev_out, run_out);
            finalize_task(&state, task_id, "cancelled", None, Some("cancelled by user".into()), ti, to).await;
            return;
        }
        {
            let conn = state.db.lock().ok();
            if let Some(conn) = conn {
                let _ = set_task_status(&conn, task_id, "working", TaskPatch { steps_used: Some(step), ..Default::default() });
            }
        }

        let mut on_delta = |delta: &str| {
            state.events.emit(OfficeEvent {
                kind: "task.delta".to_string(),
                room_id: Some(task.room_id.clone()),
                task_id: Some(task_id.to_string()),
                at: Some(now_iso()),
                delta: Some(delta.to_string()),
                ..Default::default()
            });
        };
        let stream_result = tokio::time::timeout(
            Duration::from_millis(STEP_TIMEOUT_MS),
            stream_chat(&state.http, &cfg, &messages, &tool_specs, &token, &mut on_delta),
        )
        .await;
        let response = match stream_result {
            Ok(Ok(resp)) => resp,
            Ok(Err(e)) => {
                let (ti, to) = total_tokens(prev_in, run_in, prev_out, run_out);
                if token.is_cancelled() || e.message == "cancelled" {
                    finalize_task(&state, task_id, "cancelled", None, Some("cancelled by user".into()), ti, to).await;
                } else {
                    finalize_task(&state, task_id, "failed", None, Some(e.message), ti, to).await;
                }
                return;
            }
            Err(_) => {
                let (ti, to) = total_tokens(prev_in, run_in, prev_out, run_out);
                if token.is_cancelled() {
                    finalize_task(&state, task_id, "cancelled", None, Some("cancelled by user".into()), ti, to).await;
                } else {
                    finalize_task(
                        &state,
                        task_id,
                        "failed",
                        None,
                        Some(format!("step timed out after {STEP_TIMEOUT_MS}ms")),
                        ti,
                        to,
                    )
                    .await;
                }
                return;
            }
        };
        if token.is_cancelled() {
            let (ti, to) = total_tokens(prev_in, run_in, prev_out, run_out);
            finalize_task(&state, task_id, "cancelled", None, Some("cancelled by user".into()), ti, to).await;
            return;
        }
        run_in += response.usage.input_tokens.unwrap_or(0);
        run_out += response.usage.output_tokens.unwrap_or(0);
        let run_tokens = run_in + run_out;
        if run_tokens > max_tokens {
            let (ti, to) = total_tokens(prev_in, run_in, prev_out, run_out);
            finalize_task(
                &state,
                task_id,
                "failed",
                None,
                Some(format!("token budget exceeded ({run_tokens} > {max_tokens})")),
                ti,
                to,
            )
            .await;
            return;
        }
        let text = response.text;
        let tool_calls = response.tool_calls;
        if tool_calls.is_empty() {
            let (ti, to) = total_tokens(prev_in, run_in, prev_out, run_out);
            finalize_task(&state, task_id, "done", Some(text), None, ti, to).await;
            return;
        }
        messages.push(Msg {
            role: "assistant".to_string(),
            content: text,
            tool_calls: Some(tool_calls.clone()),
            ..Default::default()
        });

        for (i, call) in tool_calls.iter().enumerate() {
            if token.is_cancelled() {
                let (ti, to) = total_tokens(prev_in, run_in, prev_out, run_out);
                finalize_task(&state, task_id, "cancelled", None, Some("cancelled by user".into()), ti, to).await;
                return;
            }
            let decoded = mcp_name_map.get(&call.name).cloned().unwrap_or_else(|| call.name.clone());
            let (args, args_error): (Value, Option<String>) = match parse_tool_args(&call.arguments) {
                Ok(v) => (v, None),
                Err(e) => (json!({}), Some(e)),
            };
            let _ = record_event(
                &state,
                &task,
                "tool_call",
                json!({"id": call.id, "name": decoded, "arguments": args}),
            );

            let tool_result: ToolResult;
            if let Some(err) = args_error {
                tool_result = ToolResult { content: err, is_error: true };
            } else if i >= MAX_TOOL_CALLS_PER_STEP {
                tool_result = ToolResult {
                    content: format!("too many tool calls in one step (max {MAX_TOOL_CALLS_PER_STEP})"),
                    is_error: true,
                };
            } else if decoded == "ask_user" {
                if !builtin_names.contains("ask_user") {
                    tool_result = ToolResult {
                        content: "tool not available: ask_user (filtered by equipped skills)".to_string(),
                        is_error: true,
                    };
                } else {
                    let question = args.get("question").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                    if question.is_empty() {
                        tool_result = ToolResult { content: "question is required".to_string(), is_error: true };
                    } else {
                        let updated = {
                            let Ok(conn) = state.db.lock() else { return };
                            let _ = append_event(&conn, task_id, "question", &json!({"text": question}));
                            let (ti, to) = total_tokens(prev_in, run_in, prev_out, run_out);
                            set_task_status(
                                &conn,
                                task_id,
                                "waiting_input",
                                TaskPatch {
                                    input_tokens: Some(ti),
                                    output_tokens: Some(to),
                                    ..Default::default()
                                },
                            )
                            .ok()
                            .flatten()
                        };
                        if let Some(t) = updated {
                            state.events.emit(OfficeEvent::new("task.event").room(t.room_id.clone()).task(t.id.clone()));
                            emit_task(&state, &t, "task.updated");
                            state.events.emit(
                                OfficeEvent::new("question.asked")
                                    .room(t.room_id.clone())
                                    .task(t.id.clone())
                                    .question(question.clone())
                                    .title(t.title.clone()),
                            );
                        }
                        return;
                    }
                }
            } else {
                let is_builtin = BUILTIN_TOOL_NAMES.contains(&decoded.as_str());
                let mut pre_error: Option<String> = None;
                if is_builtin {
                    if !builtin_names.contains(&decoded) {
                        pre_error = Some(format!("tool not available: {decoded} (filtered by equipped skills)"));
                    }
                } else if let Err(e) = mcp_precheck(&state, &agent.id, &decoded).await {
                    pre_error = Some(e);
                }
                if let Some(e) = pre_error {
                    tool_result = ToolResult { content: e, is_error: true };
                } else {
                    let risk = risk_for_tool(&decoded);
                    let needs_approval = tool_needs_approval(&decoded);
                    let allowed_by_rule = if needs_approval {
                        state
                            .db
                            .lock()
                            .ok()
                            .and_then(|conn| has_approval_rule(&conn, &task.room_id, &decoded).ok())
                            .unwrap_or(false)
                    } else {
                        true
                    };
                    if needs_approval && !allowed_by_rule {
                        let token_tuple = total_tokens(prev_in, run_in, prev_out, run_out);
                        let approval_id: Option<String>;
                        let paused = {
                            let Ok(conn) = state.db.lock() else { return };
                            approval_id = create_approval(
                                &conn,
                                task_id,
                                &task.room_id,
                                Some(&agent.id),
                                Some(&call.id),
                                &decoded,
                                &args,
                                risk,
                            )
                            .ok()
                            .map(|a| a.id);
                            let _ = append_event(
                                &conn,
                                task_id,
                                "approval_requested",
                                &json!({"name": decoded, "risk": risk, "arguments": args}),
                            );
                            set_task_status(
                                &conn,
                                task_id,
                                "waiting_approval",
                                TaskPatch {
                                    input_tokens: Some(token_tuple.0),
                                    output_tokens: Some(token_tuple.1),
                                    ..Default::default()
                                },
                            )
                            .ok()
                            .flatten()
                        };
                        if let Some(t) = paused {
                            state
                                .events
                                .emit(OfficeEvent::new("task.event").room(t.room_id.clone()).task(t.id.clone()));
                            emit_task(&state, &t, "task.updated");
                            let mut ev = OfficeEvent::new("approval.requested")
                                .room(t.room_id.clone())
                                .task(t.id.clone())
                                .risk(risk)
                                .title(t.title.clone());
                            if let Some(aid) = approval_id.clone() {
                                ev = ev.approval(aid);
                            }
                            state.events.emit(ev);
                        }
                        return;
                    }
                    if is_builtin {
                        tool_result = execute_builtin(&state, &decoded, &args, &mut ctx).await;
                    } else {
                        let r: McpCallResult =
                            call_assigned_tool(&state, &agent.id, &decoded, &args, Some(&token)).await;
                        tool_result = ToolResult {
                            content: r.content,
                            is_error: r.is_error,
                        };
                    }
                    if token.is_cancelled() {
                        let (ti, to) = total_tokens(prev_in, run_in, prev_out, run_out);
                        finalize_task(&state, task_id, "cancelled", None, Some("cancelled by user".into()), ti, to).await;
                        return;
                    }
                }
            }

            let _ = record_event(
                &state,
                &task,
                "tool_result",
                json!({"id": call.id, "name": decoded, "content": tool_result.content, "isError": tool_result.is_error}),
            );
            let fed = if tool_result.content.chars().count() > 32_000 {
                format!(
                    "{}\n[truncated for model context]",
                    tool_result.content.chars().take(32_000).collect::<String>()
                )
            } else {
                tool_result.content.clone()
            };
            messages.push(Msg {
                role: "tool".to_string(),
                content: fed,
                tool_result_id: Some(call.id.clone()),
                is_error: Some(tool_result.is_error),
                ..Default::default()
            });
        }
    }
    let (ti, to) = total_tokens(prev_in, run_in, prev_out, run_out);
    finalize_task(
        &state,
        task_id,
        "failed",
        None,
        Some(format!("step limit reached ({max_steps})")),
        ti,
        to,
    )
    .await;
}

fn get_agent_from_state(state: &AppState, agent_id: &str) -> Option<AgentRow> {
    let conn = state.db.lock().ok()?;
    get_agent(&conn, agent_id).ok().flatten()
}

fn parse_tool_args(raw: &str) -> Result<Value, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str::<Value>(trimmed).map_err(|_| "invalid tool arguments JSON".to_string())
}

/// Resolve a pending approval: approve executes the tool and resumes the agent;
/// reject feeds a tool error back so the agent can adapt. `remember` adds a
/// per-room tool rule.
pub async fn resolve_approval_flow(
    state: Arc<AppState>,
    approval_id: &str,
    approve: bool,
    remember: bool,
) -> AppResult<ApprovalRow> {
    let (approval, task) = {
        let conn = state.db.lock().map_err(|_| AppError::internal("db unavailable"))?;
        let Some(a) = get_approval(&conn, approval_id)? else {
            return Err(AppError::not_found("approval not found"));
        };
        if a.status != "pending" {
            return Err(AppError::conflict("approval already resolved"));
        }
        let Some(t) = get_task(&conn, &a.task_id)? else {
            return Err(AppError::not_found("task not found"));
        };
        if t.status != "waiting_approval" {
            return Err(AppError::conflict(format!("task is not waiting for approval (status {})", t.status)));
        }
        (a, t)
    };

    if approve {
        let agent_id = approval.agent_id.clone().unwrap_or_else(|| task.assigned_agent_id.clone().unwrap_or_default());
        let mut ctx: ToolExecCtx = context_for_task(&state, &task.id, &agent_id, CancellationToken::new())?;
        let result = if BUILTIN_TOOL_NAMES.contains(&approval.tool_name.as_str()) {
            if approval.tool_name == "ask_user" {
                ToolResult { content: "ask_user cannot be approved".into(), is_error: true }
            } else {
                execute_builtin(&state, &approval.tool_name, &approval.arguments, &mut ctx).await
            }
        } else {
            let r = call_assigned_tool(&state, &agent_id, &approval.tool_name, &approval.arguments, None).await;
            ToolResult { content: r.content, is_error: r.is_error }
        };
        let updated = {
            let conn = state.db.lock().map_err(|_| AppError::internal("db unavailable"))?;
            let updated = resolve_approval(&conn, approval_id, "approved", remember)?
                .ok_or_else(|| AppError::internal("approval vanished"))?;
            append_event(
                &conn,
                &task.id,
                "tool_result",
                &json!({
                    "id": approval.tool_call_id,
                    "name": approval.tool_name,
                    "content": result.content,
                    "isError": result.is_error
                }),
            )?;
            append_event(
                &conn,
                &task.id,
                "approval_resolved",
                &json!({"name": approval.tool_name, "status": "approved", "remember": remember}),
            )?;
            set_task_status(&conn, &task.id, "queued", TaskPatch::default())?;
            updated
        };
        state
            .events
            .emit(OfficeEvent::new("task.event").room(task.room_id.clone()).task(task.id.clone()));
        if let Some(t) = get_task_from_state(&state, &task.id) {
            emit_task(&state, &t, "task.updated");
        }
        kick_room(state.clone(), &task.room_id);
        return Ok(updated);
    }

    let updated = {
        let conn = state.db.lock().map_err(|_| AppError::internal("db unavailable"))?;
        let updated = resolve_approval(&conn, approval_id, "rejected", false)?
            .ok_or_else(|| AppError::internal("approval vanished"))?;
        append_event(
            &conn,
            &task.id,
            "tool_result",
            &json!({
                "id": approval.tool_call_id,
                "name": approval.tool_name,
                "content": "approval rejected by user",
                "isError": true
            }),
        )?;
        append_event(
            &conn,
            &task.id,
            "approval_resolved",
            &json!({"name": approval.tool_name, "status": "rejected", "remember": false}),
        )?;
        set_task_status(&conn, &task.id, "queued", TaskPatch::default())?;
        updated
    };
    state
        .events
        .emit(OfficeEvent::new("task.event").room(task.room_id.clone()).task(task.id.clone()));
    if let Some(t) = get_task_from_state(&state, &task.id) {
        emit_task(&state, &t, "task.updated");
    }
    kick_room(state.clone(), &task.room_id);
    Ok(updated)
}

/// Answer a waiting question and resume the task.
pub fn answer_question(state: &Arc<AppState>, task_id: &str, text: &str) -> AppResult<TaskRow> {
    let (task, updated) = {
        let conn = state.db.lock().map_err(|_| AppError::internal("db unavailable"))?;
        let Some(task) = get_task(&conn, task_id)? else {
            return Err(AppError::not_found("task not found"));
        };
        if task.status != "waiting_input" {
            return Err(AppError::conflict(format!(
                "task is not waiting for input (status {})",
                task.status
            )));
        }
        append_event(&conn, task_id, "answer", &json!({"text": text}))?;
        let updated = set_task_status(&conn, task_id, "queued", TaskPatch { error: Some(None), ..Default::default() })?
            .ok_or_else(|| AppError::internal("task vanished"))?;
        (task, updated)
    };
    state
        .events
        .emit(OfficeEvent::new("task.event").room(task.room_id.clone()).task(task.id.clone()));
    emit_task(state, &updated, "task.updated");
    kick_room(state.clone(), &task.room_id);
    // Return the current state (may already be assigned/working).
    Ok(get_task_from_state(state, task_id).unwrap_or(updated))
}

pub fn followup_task(state: &Arc<AppState>, task_id: &str, text: &str) -> AppResult<TaskRow> {
    let task = {
        let conn = state.db.lock().map_err(|_| AppError::internal("db unavailable"))?;
        let Some(task) = get_task(&conn, task_id)? else {
            return Err(AppError::not_found("task not found"));
        };
        if !["done", "failed", "cancelled"].contains(&task.status.as_str()) {
            return Err(AppError::conflict(format!(
                "cannot follow up a task in status {}",
                task.status
            )));
        }
        append_event(&conn, task_id, "followup", &json!({"text": text}))?;
        set_task_status(&conn, task_id, "queued", TaskPatch { error: Some(None), ..Default::default() })?
            .ok_or_else(|| AppError::internal("task vanished"))?
    };
    emit_task(state, &task, "task.updated");
    kick_room(state.clone(), &task.room_id);
    Ok(get_task_from_state(state, task_id).unwrap_or(task))
}
