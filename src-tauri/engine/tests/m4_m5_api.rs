use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ai_office_engine::state::AppState;
use ai_office_engine::{app, prepare_state, EngineConfig};
use axum::extract::State;
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::net::TcpListener;

// ---------------------------------------------------------------------------
// Test harness: isolated engine + mock OpenAI-compatible streaming provider
// ---------------------------------------------------------------------------

fn test_config(dir: &Path) -> EngineConfig {
    EngineConfig {
        data_dir: dir.to_path_buf(),
        desktop: false,
        db_path: dir.join("data").join("ai-office.db"),
        port: 0,
        watch: false,
        host: "127.0.0.1".to_string(),
    }
}

struct TestEngine {
    base: String,
    state: Arc<AppState>,
    dir: TempDir,
    client: reqwest::Client,
}

impl TestEngine {
    async fn start() -> Self {
        let dir = TempDir::new().unwrap();
        let state = prepare_state(test_config(dir.path())).unwrap();
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = app(state.clone());
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let base = format!("http://{addr}");
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap();
        Self { base, state, dir, client }
    }

    fn workspace_path(&self) -> PathBuf {
        self.dir.path().join("workspace")
    }
    fn vault_path(&self) -> PathBuf {
        self.dir.path().join("brain-vault")
    }

    async fn get(&self, path: &str) -> (StatusCode, Value) {
        let res = self.client.get(format!("{}{}", self.base, path)).send().await.unwrap();
        let status = res.status();
        let body = res.text().await.unwrap();
        (status, serde_json::from_str(&body).unwrap_or(Value::String(body)))
    }

    async fn post(&self, path: &str, body: Value) -> (StatusCode, Value) {
        let res = self
            .client
            .post(format!("{}{}", self.base, path))
            .json(&body)
            .send()
            .await
            .unwrap();
        let status = res.status();
        let text = res.text().await.unwrap();
        (status, serde_json::from_str(&text).unwrap_or(Value::String(text)))
    }

    async fn patch(&self, path: &str, body: Value) -> (StatusCode, Value) {
        let res = self
            .client
            .patch(format!("{}{}", self.base, path))
            .json(&body)
            .send()
            .await
            .unwrap();
        let status = res.status();
        let text = res.text().await.unwrap();
        (status, serde_json::from_str(&text).unwrap_or(Value::String(text)))
    }

    async fn put(&self, path: &str, body: Value) -> (StatusCode, Value) {
        let res = self
            .client
            .put(format!("{}{}", self.base, path))
            .json(&body)
            .send()
            .await
            .unwrap();
        let status = res.status();
        let text = res.text().await.unwrap();
        (status, serde_json::from_str(&text).unwrap_or(Value::String(text)))
    }

    async fn delete(&self, path: &str) -> (StatusCode, Value) {
        let res = self.client.delete(format!("{}{}", self.base, path)).send().await.unwrap();
        let status = res.status();
        let text = res.text().await.unwrap();
        (status, serde_json::from_str(&text).unwrap_or(Value::String(text)))
    }

    async fn wait_task_status(&self, task_id: &str, wanted: &[&str], timeout: Duration) -> Value {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let (status, body) = self.get(&format!("/api/tasks/{task_id}")).await;
            assert_eq!(status, StatusCode::OK, "task detail failed: {body}");
            let task = body.get("task").cloned().unwrap_or_else(|| json!({}));
            let current = task.get("status").and_then(|s| s.as_str()).unwrap_or("");
            if wanted.contains(&current) {
                return body;
            }
            if tokio::time::Instant::now() >= deadline {
                panic!("timed out waiting for task {task_id} to reach {wanted:?}; last: {body}");
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    async fn add_mock_provider(&self, mock: &MockProvider) -> Value {
        let (status, provider) = self
            .post(
                "/api/providers",
                json!({
                    "name": "Mock",
                    "kind": "openai_compatible",
                    "baseURL": format!("{}/v1", mock.url),
                    "apiKey": "test-key",
                    "defaultModel": "mock-model"
                }),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "provider create failed: {provider}");
        assert!(provider.get("apiKey").is_none(), "apiKey must not be public");
        provider
    }
}

#[derive(Clone)]
enum MockReply {
    Text(String),
    ToolCall { id: String, name: String, arguments: Value },
}

#[derive(Clone)]
struct MockState {
    queue: Arc<Mutex<VecDeque<MockReply>>>,
    requests: Arc<Mutex<Vec<Value>>>,
}

struct MockProvider {
    url: String,
    state: MockState,
}

impl MockProvider {
    async fn start(replies: Vec<MockReply>) -> Self {
        let state = MockState {
            queue: Arc::new(Mutex::new(replies.into_iter().collect())),
            requests: Arc::new(Mutex::new(Vec::new())),
        };
        let router = Router::new()
            .route("/v1/chat/completions", post(mock_chat))
            .with_state(state.clone());
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        Self {
            url: format!("http://{addr}"),
            state,
        }
    }

    fn push(&self, reply: MockReply) {
        self.state.queue.lock().unwrap().push_back(reply);
    }

    fn requests(&self) -> Vec<Value> {
        self.state.requests.lock().unwrap().clone()
    }
}

async fn mock_chat(State(state): State<MockState>, Json(body): Json<Value>) -> Response {
    state.requests.lock().unwrap().push(body);
    let reply = state
        .queue
        .lock()
        .unwrap()
        .pop_front()
        .unwrap_or_else(|| MockReply::Text("done".to_string()));
    let mut chunks: Vec<String> = Vec::new();
    match reply {
        MockReply::Text(text) => {
            let payload = json!({"choices": [{"delta": {"content": text}}]});
            chunks.push(format!("data: {payload}\n\n"));
        }
        MockReply::ToolCall { id, name, arguments } => {
            let payload = json!({
                "choices": [{
                    "delta": {
                        "tool_calls": [{
                            "index": 0,
                            "id": id,
                            "type": "function",
                            "function": {
                                "name": name,
                                "arguments": serde_json::to_string(&arguments).unwrap()
                            }
                        }]
                    }
                }]
            });
            chunks.push(format!("data: {payload}\n\n"));
        }
    }
    chunks.push(format!(
        "data: {}\n\n",
        json!({"choices": [], "usage": {"prompt_tokens": 12, "completion_tokens": 5}})
    ));
    chunks.push("data: [DONE]\n\n".to_string());
    ([("content-type", "text/event-stream")], chunks.concat()).into_response()
}

async fn wait_approval(engine: &TestEngine, task_id: &str) -> Value {
    let detail = engine
        .wait_task_status(task_id, &["waiting_approval", "failed"], Duration::from_secs(8))
        .await;
    let status = detail["task"]["status"].as_str().unwrap_or("");
    assert_eq!(status, "waiting_approval", "task did not pause for approval: {detail}");
    detail
}

// ---------------------------------------------------------------------------
// M0–M3 API parity + SPA + SSE
// ---------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn api_surface_parity_and_spa_fallback() {
    let engine = TestEngine::start().await;

    // Health
    let (status, health) = engine.get("/api/health").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(health["ok"], true);
    assert_eq!(health["activeTasks"], 0);

    // Seeded rooms + public agents
    let (status, rooms) = engine.get("/api/rooms").await;
    assert_eq!(status, StatusCode::OK);
    let rooms = rooms["rooms"].as_array().unwrap();
    assert_eq!(rooms.len(), 3);
    let coding = rooms.iter().find(|r| r["slug"] == "coding").unwrap();
    assert!(coding["agents"].as_array().unwrap().iter().any(|a| a["name"] == "Dev"));
    assert_eq!(coding["openTaskCount"], 0);

    // Settings round trip + validation
    let (status, settings) = engine.get("/api/settings").await;
    assert_eq!(status, StatusCode::OK);
    assert!(settings["settings"]["vaultPath"].is_string());
    assert_eq!(settings["settings"]["maxStepsPerTask"], 12);
    assert_eq!(settings["settings"]["curatorThreshold"], 10);
    assert!(settings["providers"].as_array().unwrap().is_empty());
    let (status, updated) = engine.put("/api/settings", json!({"maxStepsPerTask": 7})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["settings"]["maxStepsPerTask"], 7);
    let (status, bad) = engine.put("/api/settings", json!({"maxStepsPerTask": 0})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(bad["error"].as_str().unwrap().contains("maxStepsPerTask"));

    // Providers are public-safe
    let mock = MockProvider::start(vec![MockReply::Text("ok".into())]).await;
    let provider = engine.add_mock_provider(&mock).await;
    let (status, tested) = engine
        .post(&format!("/api/providers/{}/test", provider["id"].as_str().unwrap()), json!({}))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(tested["ok"], true);

    // Agents CRUD, skills, assignments
    let (status, created_agent) = engine
        .post(
            "/api/agents",
            json!({"roomSlug": "coding", "name": "Reviewer", "role": "QA", "color": "#AABBCC", "systemPrompt": "Review code."}),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{created_agent}");
    let agent_id = created_agent["id"].as_str().unwrap().to_string();
    let (status, detail) = engine.get(&format!("/api/agents/{agent_id}")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(detail["agent"]["name"], "Reviewer");
    assert_eq!(detail["skillIds"], json!([]));
    assert_eq!(detail["mcpTools"], json!([]));
    let (status, patched) = engine
        .patch(&format!("/api/agents/{agent_id}"), json!({"name": "QA Bot", "enabled": false}))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(patched["name"], "QA Bot");
    assert_eq!(patched["enabled"], false);
    let (status, bad_color) = engine
        .patch(&format!("/api/agents/{agent_id}"), json!({"color": "red"}))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{bad_color}");

    let (status, skill) = engine
        .post("/api/skills", json!({"name": "Review", "description": "Code review", "prompt": "Be strict", "toolAllowlist": ["file_read"]}))
        .await;
    assert_eq!(status, StatusCode::CREATED, "{skill}");
    let skill_id = skill["id"].as_str().unwrap().to_string();
    let (status, list) = engine.get("/api/skills").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list["skills"].as_array().unwrap().len(), 1);
    let (status, assigned) = engine
        .put(&format!("/api/agents/{agent_id}/skills"), json!({"skillIds": [skill_id]}))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(assigned["skillIds"], json!([skill_id]));
    let (status, detail) = engine.get(&format!("/api/agents/{agent_id}")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(detail["skillIds"], json!([skill_id]));
    let (status, _) = engine
        .put(&format!("/api/agents/{agent_id}/mcp-tools"), json!({"tools": []}))
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, patched_skill) = engine
        .patch(&format!("/api/skills/{skill_id}"), json!({"description": "Updated"}))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(patched_skill["description"], "Updated");
    let (status, deleted) = engine.delete(&format!("/api/agents/{agent_id}")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(deleted["deleted"], true);
    let (status, _deleted) = engine.delete(&format!("/api/skills/{skill_id}")).await;
    assert_eq!(status, StatusCode::OK);
    let (status, missing) = engine.get(&format!("/api/agents/{agent_id}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(missing["error"].is_string());

    // Tasks: validation + list
    let (status, _bad) = engine.post("/api/tasks", json!({"title": "  "})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, tasks) = engine.get("/api/tasks?room=coding").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(tasks["tasks"], json!([]));
    let (status, _) = engine.get("/api/tasks?room=nope").await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Approvals, usage, curator status
    let (status, approvals) = engine.get("/api/approvals?status=pending").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(approvals["approvals"], json!([]));
    let (status, usage) = engine.get("/api/usage").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(usage["inputTokens"], 0);
    assert_eq!(usage["outputTokens"], 0);
    assert_eq!(usage["tasksTotal"], 0);
    assert!(usage.get("inputCostPerMillion").is_some());
    let (status, curator) = engine.get("/api/brain/curator").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(curator["enabled"], true);
    assert_eq!(curator["threshold"], 10);
    assert_eq!(curator["running"], false);
    assert_eq!(curator["runs"], json!([]));

    // Brain graph/notes/note/reindex + safe path validation
    let (status, graph) = engine.get("/api/brain/graph").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(graph["vaultPath"], engine.vault_path().to_string_lossy().as_ref());
    assert_eq!(graph["nodes"], json!([]));
    let (status, notes) = engine.get("/api/brain/notes").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(notes["notes"], json!([]));
    let (status, _bad) = engine.get("/api/brain/note?path=../escape.md").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, reindexed) = engine.post("/api/brain/reindex", json!({})).await;
    assert_eq!(status, StatusCode::OK);
    assert!(reindexed.get("changed").is_some());

    // MCP servers empty + validation
    let (status, servers) = engine.get("/api/mcp/servers").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(servers["servers"], json!([]));
    let (status, _) = engine.post("/api/mcp/servers", json!({"name": "bad", "transport": "feet"})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Unknown API route returns JSON 404 (not the SPA)
    let (status, body) = engine.get("/api/does-not-exist").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["error"], "not found");

    // Embedded SPA fallback
    let res = engine.client.get(format!("{}/", engine.base)).send().await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert!(res.headers()[header::CONTENT_TYPE].to_str().unwrap().contains("text/html"));
    let html = res.text().await.unwrap();
    assert!(html.contains("AI Office"));

    // SSE initial comment + event delivery
    let mut stream_res = engine.client.get(format!("{}/api/events", engine.base)).send().await.unwrap();
    assert_eq!(stream_res.status(), StatusCode::OK);
    let first = tokio::time::timeout(Duration::from_secs(3), stream_res.chunk())
        .await
        .expect("sse initial chunk timed out")
        .unwrap()
        .unwrap();
    let first = String::from_utf8_lossy(&first);
    assert!(first.contains("connected"), "unexpected initial SSE chunk: {first}");

    let state = engine.state.clone();
    let emit_task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(80)).await;
        state.events.emit(
            ai_office_engine::events::OfficeEvent::new("task.created")
                .task("t-ssE")
                .title("stream test"),
        );
    });
    let mut collected = String::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while !collected.contains("task.created") && tokio::time::Instant::now() < deadline {
        if let Ok(Ok(Some(chunk))) = tokio::time::timeout(Duration::from_millis(500), stream_res.chunk()).await {
            collected.push_str(&String::from_utf8_lossy(&chunk));
        }
    }
    emit_task.await.unwrap();
    assert!(collected.contains("event: office"), "missing office event: {collected}");
    assert!(collected.contains("task.created"), "missing event payload: {collected}");
}

// ---------------------------------------------------------------------------
// M4: approvals + sandbox + resume
// ---------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn m4_approval_approve_executes_tool_then_resumes() {
    let engine = TestEngine::start().await;
    let mock = MockProvider::start(vec![
        MockReply::ToolCall {
            id: "call_1".into(),
            name: "file_write".into(),
            arguments: json!({"path": "notes/hello.txt", "content": "hello m4"}),
        },
        MockReply::Text("Wrote the file.".into()),
        // Second task: approved automatically by remembered rule.
        MockReply::ToolCall {
            id: "call_2".into(),
            name: "file_write".into(),
            arguments: json!({"path": "notes/two.txt", "content": "second"}),
        },
        MockReply::Text("Second write done.".into()),
    ])
    .await;
    engine.add_mock_provider(&mock).await;

    // First task pauses for approval.
    let (status, task) = engine
        .post("/api/tasks", json!({"roomSlug": "coding", "title": "Write hello file"}))
        .await;
    assert_eq!(status, StatusCode::CREATED, "{task}");
    let task_id = task["id"].as_str().unwrap().to_string();
    let paused = wait_approval(&engine, &task_id).await;
    assert_eq!(paused["task"]["status"], "waiting_approval");
    assert!(paused["events"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["kind"] == "approval_requested"));

    let (status, pending) = engine.get("/api/approvals?status=pending&room=coding").await;
    assert_eq!(status, StatusCode::OK);
    let pending = pending["approvals"].as_array().unwrap();
    assert_eq!(pending.len(), 1);
    let approval = &pending[0];
    assert_eq!(approval["toolName"], "file_write");
    assert_eq!(approval["risk"], "write");
    assert_eq!(approval["arguments"]["path"], "notes/hello.txt");
    assert_eq!(approval["roomSlug"], "coding");
    assert_eq!(approval["taskTitle"], "Write hello file");
    let approval_id = approval["id"].as_str().unwrap().to_string();

    // Approve with remember -> tool runs, task resumes and completes.
    let (status, resolved) = engine
        .post(
            &format!("/api/approvals/{approval_id}/resolve"),
            json!({"decision": "approve", "remember": true}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{resolved}");
    assert_eq!(resolved["status"], "approved");
    assert_eq!(resolved["remember"], true);
    let done = engine
        .wait_task_status(&task_id, &["done", "failed"], Duration::from_secs(8))
        .await;
    assert_eq!(done["task"]["status"], "done", "{done}");
    assert_eq!(done["task"]["result"], "Wrote the file.");
    assert!(done["task"]["inputTokens"].as_i64().unwrap() > 0);
    let written = std::fs::read_to_string(engine.workspace_path().join("notes").join("hello.txt")).unwrap();
    assert_eq!(written, "hello m4");
    let events = done["events"].as_array().unwrap();
    assert!(events.iter().any(|e| e["kind"] == "approval_resolved" && e["content"]["status"] == "approved"));
    assert!(events.iter().any(|e| e["kind"] == "tool_result" && e["content"]["isError"] == false));

    // Double-resolve conflicts.
    let (status, conflict) = engine
        .post(&format!("/api/approvals/{approval_id}/resolve"), json!({"decision": "reject"}))
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "{conflict}");

    // Second task: remembered rule auto-approves in this room.
    let (status, task2) = engine
        .post("/api/tasks", json!({"roomSlug": "coding", "title": "Write second file"}))
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let task2_id = task2["id"].as_str().unwrap().to_string();
    let done2 = engine
        .wait_task_status(&task2_id, &["done", "failed", "waiting_approval"], Duration::from_secs(8))
        .await;
    assert_eq!(done2["task"]["status"], "done", "{done2}");
    assert_eq!(done2["task"]["result"], "Second write done.");
    assert!(engine.workspace_path().join("notes").join("two.txt").exists());
    let (_, all_approvals) = engine.get("/api/approvals?status=all").await;
    assert_eq!(all_approvals["approvals"].as_array().unwrap().len(), 1);

    // Remembered approval rules are listable and deletable.
    let (status, rules_body) = engine.get("/api/approval-rules").await;
    assert_eq!(status, StatusCode::OK, "{rules_body}");
    let rules = rules_body["rules"].as_array().unwrap();
    assert_eq!(rules.len(), 1, "{rules_body}");
    assert_eq!(rules[0]["roomSlug"], "coding");
    assert_eq!(rules[0]["roomName"], "Coding");
    assert_eq!(rules[0]["toolName"], "file_write");
    assert!(rules[0]["createdAt"].is_string());
    let (status, removed_rule) = engine.delete("/api/approval-rules/coding/file_write").await;
    assert_eq!(status, StatusCode::OK, "{removed_rule}");
    assert_eq!(removed_rule["deleted"], true);
    let (status, missing_rule) = engine.delete("/api/approval-rules/coding/file_write").await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{missing_rule}");
    let (_, rules_after) = engine.get("/api/approval-rules").await;
    assert_eq!(rules_after["rules"], json!([]));

    // Usage totals accumulate tokens across both tasks.
    let (status, usage) = engine.get("/api/usage").await;
    assert_eq!(status, StatusCode::OK);
    assert!(usage["inputTokens"].as_i64().unwrap() >= 48, "{usage}");
    assert!(usage["outputTokens"].as_i64().unwrap() >= 20, "{usage}");
    assert_eq!(usage["tasksDone"], 2);
    assert_eq!(usage["tasksTotal"], 2);

    // Provider received tool definitions and the remembered tool result.
    let reqs = mock.requests();
    assert!(reqs.len() >= 4);
    assert!(reqs[0]["tools"].as_array().unwrap().iter().any(|t| t["function"]["name"] == "file_write"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn m4_approval_reject_feeds_error_back() {
    let engine = TestEngine::start().await;
    let mock = MockProvider::start(vec![
        MockReply::ToolCall {
            id: "call_1".into(),
            name: "shell_run".into(),
            arguments: json!({"command": "echo hi"}),
        },
        MockReply::Text("Understood, I won't run that.".into()),
    ])
    .await;
    engine.add_mock_provider(&mock).await;

    let (_, task) = engine
        .post("/api/tasks", json!({"roomSlug": "coding", "title": "Try shell"}))
        .await;
    let task_id = task["id"].as_str().unwrap().to_string();
    wait_approval(&engine, &task_id).await;
    let (_, pending) = engine.get("/api/approvals?status=pending").await;
    let approval = &pending["approvals"][0];
    assert_eq!(approval["toolName"], "shell_run");
    assert_eq!(approval["risk"], "exec");
    let approval_id = approval["id"].as_str().unwrap().to_string();

    let (status, resolved) = engine
        .post(&format!("/api/approvals/{approval_id}/resolve"), json!({"decision": "reject"}))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(resolved["status"], "rejected");

    let done = engine
        .wait_task_status(&task_id, &["done", "failed"], Duration::from_secs(8))
        .await;
    assert_eq!(done["task"]["status"], "done");
    assert_eq!(done["task"]["result"], "Understood, I won't run that.");
    let events = done["events"].as_array().unwrap();
    let rejection = events
        .iter()
        .find(|e| e["kind"] == "tool_result")
        .expect("tool_result event");
    assert_eq!(rejection["content"]["isError"], true);
    assert!(rejection["content"]["content"].as_str().unwrap().contains("rejected"));

    // Resumed model context included the rejection.
    let reqs = mock.requests();
    let last = serde_json::to_string(reqs.last().unwrap()).unwrap();
    assert!(last.contains("approval rejected by user"), "rejection missing from resumed context: {last}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn m4_ask_user_pauses_and_answer_resumes() {
    let engine = TestEngine::start().await;
    let mock = MockProvider::start(vec![
        MockReply::ToolCall {
            id: "call_q".into(),
            name: "ask_user".into(),
            arguments: json!({"question": "Which color should I use?"}),
        },
        MockReply::Text("Using blue as requested.".into()),
    ])
    .await;
    engine.add_mock_provider(&mock).await;

    let (_, task) = engine
        .post("/api/tasks", json!({"roomSlug": "coding", "title": "Ask me something"}))
        .await;
    let task_id = task["id"].as_str().unwrap().to_string();
    let waiting = engine
        .wait_task_status(&task_id, &["waiting_input", "failed"], Duration::from_secs(8))
        .await;
    assert_eq!(waiting["task"]["status"], "waiting_input", "{waiting}");
    assert!(waiting["events"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["kind"] == "question" && e["content"]["text"] == "Which color should I use?"));

    let (status, _) = engine.post(&format!("/api/tasks/{task_id}/answer"), json!({"text": "  "})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, answered) = engine
        .post(&format!("/api/tasks/{task_id}/answer"), json!({"text": "Blue please"}))
        .await;
    assert_eq!(status, StatusCode::OK, "{answered}");

    let done = engine
        .wait_task_status(&task_id, &["done", "failed"], Duration::from_secs(8))
        .await;
    assert_eq!(done["task"]["status"], "done", "{done}");
    assert_eq!(done["task"]["result"], "Using blue as requested.");
    assert!(done["events"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["kind"] == "answer" && e["content"]["text"] == "Blue please"));

    // Answering a completed task conflicts.
    let (status, conflict) = engine
        .post(&format!("/api/tasks/{task_id}/answer"), json!({"text": "late"}))
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "{conflict}");

    // The resumed run's transcript digest included the answer.
    let reqs = mock.requests();
    let last = serde_json::to_string(reqs.last().unwrap()).unwrap();
    assert!(last.contains("Blue please"), "answer missing from resumed context: {last}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn m4_workspace_sandbox_blocks_traversal() {
    let dir = TempDir::new().unwrap();
    let ws = dir.path().join("workspace");
    std::fs::create_dir_all(&ws).unwrap();
    let ws_str = ws.to_string_lossy().to_string();

    assert!(ai_office_engine::tools::resolve_inside_workspace(&ws_str, "notes/a.txt").is_ok());
    let escapes = ["../outside.txt", "..\\outside.txt", "sub/../../outside.txt", "C:\\Windows\\system.ini", "/etc/passwd"];
    for rel in escapes {
        let res = ai_office_engine::tools::resolve_inside_workspace(&ws_str, rel);
        assert!(res.is_err(), "expected rejection for {rel}, got {res:?}");
    }
    assert_eq!(ai_office_engine::tools::risk_for_tool("file_write"), "write");
    assert_eq!(ai_office_engine::tools::risk_for_tool("shell_run"), "exec");
    assert_eq!(ai_office_engine::tools::risk_for_tool("ask_user"), "interaction");
    assert_eq!(ai_office_engine::tools::risk_for_tool("file_read"), "read");
    assert_eq!(ai_office_engine::tools::risk_for_tool("mcp.tool"), "unknown");
    assert!(!ai_office_engine::tools::tool_needs_approval("file_read"));
    assert!(!ai_office_engine::tools::tool_needs_approval("brain_write"));
    assert!(ai_office_engine::tools::tool_needs_approval("file_write"));
    assert!(ai_office_engine::tools::tool_needs_approval("shell_run"));
    assert!(ai_office_engine::tools::tool_needs_approval("some_mcp_tool"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn m4_cancel_task_rejects_pending_approval_and_requeue_recovers_crash() {
    let engine = TestEngine::start().await;
    let mock = MockProvider::start(vec![]).await;
    engine.add_mock_provider(&mock).await;

    // Create a task stuck waiting for approval, then cancel it.
    mock.push(MockReply::ToolCall {
        id: "call_c".into(),
        name: "shell_run".into(),
        arguments: json!({"command": "echo waiting"}),
    });
    let (_, task) = engine
        .post("/api/tasks", json!({"roomSlug": "content", "title": "Hold task"}))
        .await;
    let task_id = task["id"].as_str().unwrap().to_string();
    wait_approval(&engine, &task_id).await;
    let (status, cancelled) = engine.post(&format!("/api/tasks/{task_id}/cancel"), json!({})).await;
    assert_eq!(status, StatusCode::OK, "{cancelled}");
    assert_eq!(cancelled["status"], "cancelled");
    let (_, pending) = engine.get("/api/approvals?status=pending").await;
    assert_eq!(pending["approvals"], json!([]));

    // Follow-up on a cancelled task requeues it and runs (mock has no scripted reply -> "done").
    let (status, followed) = engine
        .post(&format!("/api/tasks/{task_id}/followup"), json!({"text": "Try a different approach"}))
        .await;
    assert_eq!(status, StatusCode::OK, "{followed}");
    let done = engine
        .wait_task_status(&task_id, &["done", "failed"], Duration::from_secs(8))
        .await;
    assert_eq!(done["task"]["status"], "done", "{done}");

    // Crash recovery: a task left 'working' with no live run is requeued by kick_all_rooms.
    let (_, task2) = engine
        .post("/api/tasks", json!({"roomSlug": "research", "title": "Recover me"}))
        .await;
    let task2_id = task2["id"].as_str().unwrap().to_string();
    let done2 = engine
        .wait_task_status(&task2_id, &["done", "failed"], Duration::from_secs(8))
        .await;
    assert_eq!(done2["task"]["status"], "done");

    // Simulate a crash leftover: mark a fresh task 'working' without any live run, then kick.
    {
        let conn = engine.state.db.lock().unwrap();
        conn.execute(
            "UPDATE tasks SET status = 'working', assigned_agent_id = NULL, result = NULL WHERE id = ?",
            rusqlite::params![task2_id],
        )
        .unwrap();
    }
    let state = engine.state.clone();
    ai_office_engine::orchestrator::kick_all_rooms(state);
    let recovered = engine
        .wait_task_status(&task2_id, &["done"], Duration::from_secs(8))
        .await;
    assert_eq!(recovered["task"]["status"], "done");
    assert!(recovered["events"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["kind"] == "status" && e["content"]["note"] == "requeued after interruption"));
}

// ---------------------------------------------------------------------------
// M5: curator deterministic organization + undo
// ---------------------------------------------------------------------------

fn write_vault_note(vault: &Path, rel: &str, content: &str) {
    let abs = vault.join(rel);
    std::fs::create_dir_all(abs.parent().unwrap()).unwrap();
    std::fs::write(abs, content).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn m5_curator_organizes_and_undo_restores_vault() {
    let engine = TestEngine::start().await;
    let vault = engine.vault_path();
    std::fs::create_dir_all(&vault).unwrap();

    // Note A: missing frontmatter fields; Note B: exact duplicate title+body; Note C: related tag.
    write_vault_note(
        &vault,
        "Coding/Deploy Guide.md",
        "---\ntype: procedure\nscope: room\nroom: coding\nconfidence: 0.8\ncreated: 2026-01-02T00:00:00.000Z\ntags: [deploy, ci]\n---\n\nRun the pipeline with `npm run verify` before deploying.\n",
    );
    write_vault_note(
        &vault,
        "Misc/Deploy Guide copy.md",
        "---\ntype: procedure\nscope: agent\nroom: coding\nconfidence: 0.4\ntags: [deploy, ci]\n---\n\nRun the pipeline with `npm run verify` before deploying.\n",
    );
    write_vault_note(
        &vault,
        "Research/CI Checklist.md",
        "---\ntype: fact\nscope: global\nconfidence: 0.9\ntags: [ci]\n---\n\nAlways run tests in CI.\n",
    );

    let (status, reindexed) = engine.post("/api/brain/reindex", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{reindexed}");

    let (status, curator) = engine.get("/api/brain/curator").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(curator["pendingNotes"], 3);
    assert!(curator["runs"].as_array().unwrap().is_empty());

    // Snapshot the vault files before curation.
    let before: Vec<(String, String)> = ["Coding/Deploy Guide.md", "Misc/Deploy Guide copy.md", "Research/CI Checklist.md"]
        .iter()
        .map(|rel| (rel.to_string(), std::fs::read_to_string(vault.join(rel)).unwrap()))
        .collect();

    let (status, run) = engine.post("/api/brain/curator/run", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{run}");
    assert_eq!(run["status"], "completed", "{run}");
    assert_eq!(run["trigger"], "manual");
    let changes = run["changes"].as_array().unwrap();
    assert!(!changes.is_empty(), "curator should log changes");
    assert!(changes.iter().any(|c| c["action"] == "create" && c["path"].as_str().unwrap().starts_with("Maps/Types/")));
    assert!(changes.iter().any(|c| c["action"] == "create" && c["path"].as_str().unwrap().starts_with("Maps/Rooms/")));
    assert!(changes.iter().any(|c| c["action"] == "update"));
    assert!(changes.iter().any(|c| c["action"] == "move"));

    // Duplicate archived, not deleted; body preserved.
    let archived: Vec<_> = changes
        .iter()
        .filter(|c| c["action"] == "move")
        .map(|c| c["to"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(archived.len(), 1);
    assert!(archived[0].starts_with("_archive/curator-"));
    let archived_abs = vault.join(&archived[0]);
    assert!(archived_abs.exists());
    assert!(std::fs::read_to_string(&archived_abs)
        .unwrap()
        .contains("Run the pipeline with"));
    assert!(!vault.join("Misc/Deploy Guide copy.md").exists());

    // Maps exist on disk and have content.
    let facts_map = vault.join("Maps/Types/Facts Map.md");
    assert!(facts_map.exists());
    let facts_body = std::fs::read_to_string(&facts_map).unwrap();
    assert!(facts_body.contains("[[CI Checklist]]"));
    assert!(vault.join("Maps/Types/Procedures Map.md").exists());
    assert!(vault.join("Maps/Rooms/Coding Map.md").exists());
    assert!(vault.join("Maps/Rooms/Content Map.md").exists());

    // Normalized canonical note has full frontmatter + related links.
    let canonical = std::fs::read_to_string(vault.join("Coding/Deploy Guide.md")).unwrap();
    assert!(canonical.contains("status: active"), "canonical frontmatter not normalized: {canonical}");
    assert!(canonical.contains("[[CI Checklist]]"), "related link missing: {canonical}");

    // Curator status updated: pending notes reset, run visible.
    let (_, after_status) = engine.get("/api/brain/curator").await;
    assert_eq!(after_status["lastRun"]["id"], run["id"]);
    let (_, graph) = engine.get("/api/brain/graph").await;
    assert!(graph["nodes"].as_array().unwrap().iter().any(|n| n["title"] == "Facts Map"));

    // Second run is idempotent enough to leave vault organized (no moves left).
    let (status, run2) = engine.post("/api/brain/curator/run", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{run2}");
    assert_eq!(run2["status"], "completed");
    let second_changes = run2["changes"].as_array().unwrap();
    assert!(
        second_changes.iter().all(|c| c["action"] != "move"),
        "second run should not archive again: {run2}"
    );

    // Undo the FIRST run. Because run2 may have touched vault metadata, undo run1
    // restores snapshot content and removes created maps.
    let run_id = run["id"].as_str().unwrap();
    let (status, undone) = engine
        .post(&format!("/api/brain/curator/runs/{run_id}/undo"), json!({}))
        .await;
    assert_eq!(status, StatusCode::OK, "{undone}");
    assert_eq!(undone["status"], "completed");
    assert!(undone["undoneAt"].is_string(), "{undone}");

    // Archived duplicate restored to its original path with identical content.
    let restored = std::fs::read_to_string(vault.join("Misc/Deploy Guide copy.md")).unwrap();
    assert_eq!(restored, before[1].1);
    assert!(!vault.join(&archived[0]).exists());
    // Canonical updated note restored to original content.
    let canonical_restored = std::fs::read_to_string(vault.join("Coding/Deploy Guide.md")).unwrap();
    assert_eq!(canonical_restored, before[0].1);
    // Created maps removed.
    assert!(!facts_map.exists());
    // Undo again conflicts.
    let (status, again) = engine
        .post(&format!("/api/brain/curator/runs/{run_id}/undo"), json!({}))
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "{again}");
    // Graph reindexed: archived note back in index, maps gone.
    let (_, graph) = engine.get("/api/brain/graph").await;
    let titles = graph["nodes"].as_array().unwrap();
    assert!(titles.iter().any(|n| n["title"] == "Deploy Guide"));
    assert!(!titles.iter().any(|n| n["title"] == "Facts Map"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn m5_brain_write_tool_triggers_auto_curate_at_threshold() {
    let engine = TestEngine::start().await;
    // Threshold 1, auto-curator enabled; brain_write is auto-approved (read risk).
    let (status, _) = engine
        .put("/api/settings", json!({"curatorEnabled": true, "curatorThreshold": 1}))
        .await;
    assert_eq!(status, StatusCode::OK);

    let mock = MockProvider::start(vec![
        MockReply::ToolCall {
            id: "call_bw".into(),
            name: "brain_write".into(),
            arguments: json!({
                "type": "fact",
                "scope": "room",
                "room": "coding",
                "confidence": 0.9,
                "title": "Auto curated fact",
                "content": "The build uses Vite and Rust."
            }),
        },
        MockReply::Text("Saved to the Brain.".into()),
    ])
    .await;
    engine.add_mock_provider(&mock).await;

    let (status, task) = engine
        .post("/api/tasks", json!({"roomSlug": "coding", "title": "Remember the stack"}))
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let task_id = task["id"].as_str().unwrap().to_string();
    let done = engine
        .wait_task_status(&task_id, &["done", "failed"], Duration::from_secs(8))
        .await;
    assert_eq!(done["task"]["status"], "done", "{done}");

    // Wait for the background auto-curator run to complete.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    let mut run_found = false;
    while tokio::time::Instant::now() < deadline {
        let (_, curator) = engine.get("/api/brain/curator").await;
        if let Some(first) = curator["runs"].as_array().and_then(|r| r.first()) {
            if first["trigger"] == "auto" && first["status"] == "completed" {
                run_found = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(run_found, "auto curator run did not complete at threshold 1");
    let (_, graph) = engine.get("/api/brain/graph").await;
    assert!(graph["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|n| n["title"] == "Auto curated fact"));
    assert!(graph["nodes"].as_array().unwrap().iter().any(|n| n["title"] == "Facts Map"));
}
