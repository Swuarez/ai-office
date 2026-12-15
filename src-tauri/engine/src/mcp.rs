use std::collections::{BTreeMap, HashMap};
use std::process::Stdio;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex};
use tokio_util::sync::CancellationToken;

use crate::providers::ToolSpec;
use crate::state::AppState;
use crate::store::{
    cache_server_tools, get_agent_mcp_tools, get_mcp_server, get_mcp_server_by_name, record_server_error,
    CachedTool, McpServerRow,
};

const DEFAULT_TIMEOUT_MS: u64 = 10_000;

#[derive(Default, Clone)]
pub struct McpManager {
    clients: Arc<Mutex<HashMap<String, Arc<McpClient>>>>,
}

pub enum ClientTransport {
    Stdio {
        stdin: Mutex<ChildStdin>,
        child: Mutex<Child>,
        pending: Arc<Mutex<HashMap<i64, oneshot::Sender<Result<Value, String>>>>>,
        next_id: AtomicI64,
    },
    Http {
        url: String,
        session_id: Mutex<Option<String>>,
        client: reqwest::Client,
    },
}

pub struct McpClient {
    transport: ClientTransport,
    name: String,
}

fn parse_result_response(msg: &Value) -> Result<Value, String> {
    if let Some(err) = msg.get("error") {
        let message = err
            .get("message")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| err.to_string());
        return Err(message);
    }
    Ok(msg.get("result").cloned().unwrap_or(Value::Null))
}

impl McpClient {
    async fn request(
        &self,
        method: &str,
        params: Value,
        timeout_ms: u64,
        cancel: Option<&CancellationToken>,
    ) -> Result<Value, String> {
        let timeout = Duration::from_millis(timeout_ms);
        match &self.transport {
            ClientTransport::Stdio {
                stdin,
                pending,
                next_id,
                ..
            } => {
                let id = next_id.fetch_add(1, Ordering::SeqCst);
                let (tx, rx) = oneshot::channel();
                pending.lock().await.insert(id, tx);
                let line = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}).to_string() + "\n";
                {
                    let mut si = stdin.lock().await;
                    if let Err(e) = si.write_all(line.as_bytes()).await {
                        pending.lock().await.remove(&id);
                        return Err(format!("write to MCP server {method}: {e}"));
                    }
                    if let Err(e) = si.flush().await {
                        pending.lock().await.remove(&id);
                        return Err(format!("flush to MCP server {method}: {e}"));
                    }
                }
                let rx_fut = async {
                    match rx.await {
                        Ok(Ok(v)) => Ok(v),
                        Ok(Err(e)) => Err(e),
                        Err(_) => Err("MCP server connection closed".to_string()),
                    }
                };
                let res = if let Some(c) = cancel {
                    tokio::select! {
                        _ = c.cancelled() => Err("aborted".to_string()),
                        r = tokio::time::timeout(timeout, rx_fut) => match r {
                            Ok(v) => v,
                            Err(_) => Err(format!("{method} on {} timed out after {timeout_ms}ms", self.name)),
                        }
                    }
                } else {
                    match tokio::time::timeout(timeout, rx_fut).await {
                        Ok(v) => v,
                        Err(_) => Err(format!("{method} on {} timed out after {timeout_ms}ms", self.name)),
                    }
                };
                if res.is_err() {
                    pending.lock().await.remove(&id);
                }
                res
            }
            ClientTransport::Http {
                url,
                session_id,
                client,
            } => {
                let session = session_id.lock().await.clone();
                let body = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
                let mut req = client
                    .post(url)
                    .header("content-type", "application/json")
                    .header("accept", "application/json, text/event-stream")
                    .header("mcp-protocol-version", "2025-06-18")
                    .json(&body);
                if let Some(s) = session {
                    req = req.header("mcp-session-id", s);
                }
                let fut = async {
                    let resp = req.send().await.map_err(|e| e.to_string())?;
                    let status = resp.status();
                    let content_type = resp
                        .headers()
                        .get("content-type")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_lowercase();
                    let text = resp.text().await.map_err(|e| e.to_string())?;
                    if !status.is_success() {
                        return Err(format!(
                            "MCP HTTP {status}: {}",
                            text.chars().take(200).collect::<String>()
                        ));
                    }
                    if content_type.contains("text/event-stream") {
                        let mut last: Option<Value> = None;
                        for line in text.lines() {
                            if let Some(data) = line.trim().strip_prefix("data:") {
                                if let Ok(v) = serde_json::from_str::<Value>(data.trim()) {
                                    if v.get("id").and_then(|x| x.as_i64()) == Some(1) {
                                        return parse_result_response(&v);
                                    }
                                    last = Some(v);
                                }
                            }
                        }
                        if let Some(v) = last {
                            return parse_result_response(&v);
                        }
                        return Err("unexpected MCP SSE response".to_string());
                    }
                    let v: Value = serde_json::from_str(&text).map_err(|_| "unexpected response format".to_string())?;
                    if let Some(arr) = v.as_array() {
                        if let Some(first) = arr.first() {
                            return parse_result_response(first);
                        }
                        return Err("empty MCP batch response".to_string());
                    }
                    parse_result_response(&v)
                };
                match cancel {
                    Some(c) => tokio::select! {
                        _ = c.cancelled() => Err("aborted".to_string()),
                        r = tokio::time::timeout(timeout, fut) => match r {
                            Ok(v) => v,
                            Err(_) => Err(format!("{method} on {} timed out after {timeout_ms}ms", self.name)),
                        }
                    },
                    None => match tokio::time::timeout(timeout, fut).await {
                        Ok(v) => v,
                        Err(_) => Err(format!("{method} on {} timed out after {timeout_ms}ms", self.name)),
                    },
                }
            }
        }
    }

    async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        match &self.transport {
            ClientTransport::Stdio { stdin, .. } => {
                let line = json!({"jsonrpc": "2.0", "method": method, "params": params}).to_string() + "\n";
                let mut si = stdin.lock().await;
                si.write_all(line.as_bytes()).await.map_err(|e| e.to_string())?;
                si.flush().await.map_err(|e| e.to_string())?;
                Ok(())
            }
            ClientTransport::Http {
                url,
                session_id,
                client,
            } => {
                let session = session_id.lock().await.clone();
                let body = json!({"jsonrpc": "2.0", "method": method, "params": params});
                let mut req = client
                    .post(url)
                    .header("content-type", "application/json")
                    .header("accept", "application/json, text/event-stream")
                    .header("mcp-protocol-version", "2025-06-18")
                    .json(&body);
                if let Some(s) = session {
                    req = req.header("mcp-session-id", s);
                }
                if let Ok(resp) = req.send().await {
                    let _ = resp.bytes().await;
                }
                Ok(())
            }
        }
    }

    async fn initialize(&self, timeout_ms: u64, cancel: Option<&CancellationToken>) -> Result<(), String> {
        let params = json!({
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": {"name": "ai-office", "version": "1.0.0"}
        });
        let result = self.request("initialize", params, timeout_ms, cancel).await?;
        let _ = result;
        if let ClientTransport::Http { session_id, .. } = &self.transport {
            // Session header is captured separately by the HTTP connect helper.
            let _ = session_id;
        }
        self.notify("notifications/initialized", json!({})).await?;
        Ok(())
    }

    async fn list_tools(&self, timeout_ms: u64, cancel: Option<&CancellationToken>) -> Result<Vec<CachedTool>, String> {
        let result = self.request("tools/list", json!({}), timeout_ms, cancel).await?;
        let Some(tools) = result.get("tools").and_then(|t| t.as_array()) else {
            return Ok(Vec::new());
        };
        Ok(tools
            .iter()
            .filter_map(|t| {
                let name = t.get("name").and_then(|v| v.as_str())?.to_string();
                Some(CachedTool {
                    name,
                    description: t.get("description").and_then(|v| v.as_str()).map(|s| s.to_string()),
                    input_schema: t.get("inputSchema").cloned(),
                })
            })
            .collect())
    }

    async fn call_tool(
        &self,
        tool_name: &str,
        args: &Value,
        timeout_ms: u64,
        cancel: Option<&CancellationToken>,
    ) -> Result<Value, String> {
        self.request(
            "tools/call",
            json!({"name": tool_name, "arguments": args}),
            timeout_ms,
            cancel,
        )
        .await
    }

    async fn close(&self) {
        if let ClientTransport::Stdio { child, .. } = &self.transport {
            let mut c = child.lock().await;
            let _ = c.kill().await;
        }
    }
}

fn safe_inherited_env() -> Vec<(String, String)> {
    const ALLOW: &[&str] = &[
        "PATH",
        "Path",
        "PATHEXT",
        "Pathext",
        "SYSTEMROOT",
        "SystemRoot",
        "COMSPEC",
        "ComSpec",
        "TEMP",
        "TMP",
        "TMPDIR",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "HOME",
        "HOMEDRIVE",
        "HOMEPATH",
        "USERNAME",
        "USER",
        "LANG",
        "LC_ALL",
        "TERM",
        "NODE_PATH",
    ];
    let mut out = Vec::new();
    for key in ALLOW {
        if let Ok(v) = std::env::var(key) {
            if !out.iter().any(|(k, _): &(String, String)| k.eq_ignore_ascii_case(key)) {
                out.push((key.to_string(), v));
            }
        }
    }
    out
}

async fn spawn_stdio(server: &McpServerRow) -> Result<McpClient, String> {
    let raw_cmd = server.command.as_deref().map(|s| s.trim()).filter(|s| !s.is_empty()).ok_or_else(|| "stdio transport requires a command".to_string())?;
    let base = std::path::Path::new(raw_cmd)
        .file_name()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_else(|| raw_cmd.to_lowercase());
    let base_no_ext = base.trim_end_matches(".cmd").trim_end_matches(".exe").trim_end_matches(".bat").trim_end_matches(".ps1");
    let use_cmd_shell = cfg!(windows)
        && (base.ends_with(".cmd") || base.ends_with(".bat") || base_no_ext == "npx" || base_no_ext == "npm");
    let mut cmd = if use_cmd_shell {
        let mut c = Command::new("cmd.exe");
        c.arg("/C").arg(raw_cmd).args(&server.args);
        c
    } else {
        let mut c = Command::new(raw_cmd);
        c.args(&server.args);
        c
    };
    cmd.env_clear();
    for (k, v) in safe_inherited_env() {
        cmd.env(k, v);
    }
    for (k, v) in &server.env {
        cmd.env(k, v);
    }
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to start MCP server {}: {e}", server.name))?;
    let stdin = child.stdin.take().ok_or_else(|| "MCP stdin unavailable".to_string())?;
    let stdout = child.stdout.take().ok_or_else(|| "MCP stdout unavailable".to_string())?;
    if let Some(stderr) = child.stderr.take() {
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(_)) = lines.next_line().await {}
        });
    }
    let pending: Arc<Mutex<HashMap<i64, oneshot::Sender<Result<Value, String>>>>> = Arc::new(Mutex::new(HashMap::new()));
    let pending_reader = pending.clone();
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        loop {
            match lines.next_line().await {
                Ok(Some(line)) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let Ok(msg) = serde_json::from_str::<Value>(trimmed) else { continue };
                    if let Some(id) = msg.get("id").and_then(|v| v.as_i64()) {
                        // Responses to our requests. Server-initiated requests (with method) get an empty result.
                        if msg.get("method").is_some() {
                            continue;
                        }
                        if let Some(tx) = pending_reader.lock().await.remove(&id) {
                            let _ = tx.send(parse_result_response(&msg));
                        }
                    }
                }
                _ => break,
            }
        }
        let mut p = pending_reader.lock().await;
        for (_, tx) in p.drain() {
            let _ = tx.send(Err("MCP server connection closed".to_string()));
        }
    });
    Ok(McpClient {
        name: server.name.clone(),
        transport: ClientTransport::Stdio {
            stdin: Mutex::new(stdin),
            child: Mutex::new(child),
            pending,
            next_id: AtomicI64::new(1),
        },
    })
}

async fn connect_http(server: &McpServerRow, http: &reqwest::Client, timeout_ms: u64, cancel: Option<&CancellationToken>) -> Result<McpClient, String> {
    let url = server.url.clone().ok_or_else(|| "http transport requires a url".to_string())?;
    let client = McpClient {
        name: server.name.clone(),
        transport: ClientTransport::Http {
            url: url.clone(),
            session_id: Mutex::new(None),
            client: http.clone(),
        },
    };
    let params = json!({
        "protocolVersion": "2025-06-18",
        "capabilities": {},
        "clientInfo": {"name": "ai-office", "version": "1.0.0"}
    });
    let body = json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": params});
    let fut = async {
        let resp = http
            .post(&url)
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", "2025-06-18")
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("connect to {}: {e}", server.name))?;
        let status = resp.status();
        let session = resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string());
        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_lowercase();
        let text = resp.text().await.map_err(|e| e.to_string())?;
        if !status.is_success() {
            return Err(format!(
                "connect to {}: HTTP {status}: {}",
                server.name,
                text.chars().take(200).collect::<String>()
            ));
        }
        if content_type.contains("text/event-stream") {
            for line in text.lines() {
                if let Some(data) = line.trim().strip_prefix("data:") {
                    if let Ok(v) = serde_json::from_str::<Value>(data.trim()) {
                        if v.get("id").and_then(|x| x.as_i64()) == Some(1) {
                            parse_result_response(&v)?;
                            return Ok(session);
                        }
                    }
                }
            }
            return Err("unexpected MCP SSE response".to_string());
        }
        let v: Value = serde_json::from_str(&text).map_err(|_| "unexpected response format".to_string())?;
        let first = v.as_array().and_then(|a| a.first()).cloned().unwrap_or(v);
        parse_result_response(&first)?;
        Ok(session)
    };
    let res = match cancel {
        Some(c) => tokio::select! {
            _ = c.cancelled() => Err("aborted".to_string()),
            r = tokio::time::timeout(Duration::from_millis(timeout_ms), fut) => match r {
                Ok(v) => v,
                Err(_) => Err(format!("connect to {} timed out after {timeout_ms}ms", server.name)),
            }
        },
        None => match tokio::time::timeout(Duration::from_millis(timeout_ms), fut).await {
            Ok(v) => v,
            Err(_) => Err(format!("connect to {} timed out after {timeout_ms}ms", server.name)),
        },
    };
    let session = res?;
    if let ClientTransport::Http { session_id, .. } = &client.transport {
        *session_id.lock().await = session;
    }
    client.notify("notifications/initialized", json!({})).await?;
    Ok(client)
}

impl McpManager {
    pub fn new() -> Self {
        Self::default()
    }

    async fn get_or_connect(
        &self,
        server: &McpServerRow,
        http: &reqwest::Client,
        timeout_ms: u64,
        cancel: Option<&CancellationToken>,
    ) -> Result<Arc<McpClient>, String> {
        let mut map = self.clients.lock().await;
        if let Some(existing) = map.get(&server.id) {
            return Ok(existing.clone());
        }
        let client = if server.transport == "stdio" {
            let c = spawn_stdio(server).await?;
            let init_res = c.initialize(timeout_ms, cancel).await;
            if let Err(e) = init_res {
                c.close().await;
                return Err(e);
            }
            c
        } else {
            connect_http(server, http, timeout_ms, cancel).await?
        };
        let arc = Arc::new(client);
        map.insert(server.id.clone(), arc.clone());
        Ok(arc)
    }

    pub async fn disconnect(&self, server_id: &str) {
        let client = self.clients.lock().await.remove(server_id);
        if let Some(c) = client {
            c.close().await;
        }
    }
}

/// Encode a namespaced tool name (`server.tool`) for providers that only allow [A-Za-z0-9_-].
pub fn encode_tool_name(namespaced: &str) -> String {
    fn enc(s: &str) -> String {
        let mut out = String::new();
        for c in s.chars() {
            match c {
                '_' => out.push_str("__"),
                '.' => out.push_str("_d"),
                c if c.is_ascii_alphanumeric() || c == '-' => out.push(c),
                _ => out.push_str("_x"),
            }
        }
        out
    }
    match namespaced.find('.') {
        None => enc(namespaced),
        Some(dot) => format!("{}_{}", enc(&namespaced[..dot]), enc(&namespaced[dot + 1..])),
    }
}

fn to_specs(server_name: &str, tools: &[CachedTool]) -> Vec<ToolSpec> {
    tools
        .iter()
        .map(|t| ToolSpec {
            name: format!("{server_name}.{}", t.name),
            description: t.description.clone().unwrap_or_default(),
            parameters: t
                .input_schema
                .clone()
                .unwrap_or_else(|| json!({"type": "object", "properties": {}})),
        })
        .collect()
}

pub async fn connect_and_cache(state: &AppState, server_id: &str, timeout_ms: u64) -> Result<Vec<ToolSpec>, String> {
    let server = {
        let Ok(conn) = state.db.lock() else { return Err("db unavailable".into()) };
        get_mcp_server(&conn, server_id).map_err(|e| e.message)?
    }
    .ok_or_else(|| format!("unknown mcp server: {server_id}"))?;
    if !server.enabled {
        return Err(format!("mcp server disabled: {}", server.name));
    }
    let result: Result<Vec<CachedTool>, String> = async {
        let client = state.mcp.get_or_connect(&server, &state.http, timeout_ms, None).await?;
        client.list_tools(timeout_ms, None).await
    }
    .await;
    match result {
        Ok(tools) => {
            {
                let Ok(conn) = state.db.lock() else { return Err("db unavailable".into()) };
                cache_server_tools(&conn, server_id, &tools).map_err(|e| e.message)?;
            }
            Ok(to_specs(&server.name, &tools))
        }
        Err(e) => {
            {
                let Ok(conn) = state.db.lock() else { return Err(e.clone()) };
                let _ = record_server_error(&conn, server_id, &e);
            }
            state.mcp.disconnect(server_id).await;
            Err(e)
        }
    }
}

pub struct AgentSpecsResult {
    pub specs: Vec<ToolSpec>,
    pub warnings: Vec<String>,
}

pub async fn get_agent_mcp_specs(
    state: &AppState,
    agent_id: &str,
    cancel: Option<&CancellationToken>,
    timeout_ms: u64,
) -> AgentSpecsResult {
    let (assignments, servers) = {
        let Ok(conn) = state.db.lock() else {
            return AgentSpecsResult { specs: Vec::new(), warnings: Vec::new() };
        };
        let assignments = get_agent_mcp_tools(&conn, agent_id).unwrap_or_default();
        let servers = crate::store::list_mcp_servers(&conn).unwrap_or_default();
        (assignments, servers)
    };
    let mut warnings = Vec::new();
    let mut by_server: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for a in assignments {
        by_server.entry(a.server_id).or_default().push(a.tool_name);
    }
    let mut specs = Vec::new();
    for (server_id, tool_names) in by_server {
        let Some(server) = servers.iter().find(|s| s.id == server_id) else { continue };
        if !server.enabled {
            warnings.push(format!("MCP server {} unavailable: disabled", server.name));
            continue;
        }
        let tools = match &server.tools_cache {
            Some(t) => t.clone(),
            None => {
                match connect_and_cache(state, &server_id, timeout_ms).await {
                    Ok(_) => {
                        let Ok(conn) = state.db.lock() else { continue };
                        get_mcp_server(&conn, &server_id)
                            .ok()
                            .flatten()
                            .and_then(|s| s.tools_cache)
                            .unwrap_or_default()
                    }
                    Err(e) => {
                        warnings.push(format!("MCP server {} unavailable: {e}", server.name));
                        continue;
                    }
                }
            }
        };
        let wanted: std::collections::HashSet<&String> = tool_names.iter().collect();
        let filtered: Vec<CachedTool> = tools.into_iter().filter(|t| wanted.contains(&t.name)).collect();
        specs.extend(to_specs(&server.name, &filtered));
    }
    let _ = cancel;
    AgentSpecsResult { specs, warnings }
}

pub struct McpCallResult {
    pub content: String,
    pub is_error: bool,
}

fn format_tool_result(result: &Value) -> McpCallResult {
    let mut parts: Vec<String> = Vec::new();
    if let Some(items) = result.get("content").and_then(|c| c.as_array()) {
        for item in items {
            match item.get("type").and_then(|v| v.as_str()) {
                Some("text") => {
                    if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                        parts.push(t.to_string());
                    }
                }
                Some("image") => parts.push("[image content omitted]".to_string()),
                Some("resource") => {
                    let name = item
                        .pointer("/resource/name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("unnamed");
                    parts.push(format!("[resource: {name}]"));
                }
                _ => parts.push(item.to_string()),
            }
        }
    }
    if let Some(structured) = result.get("structuredContent") {
        if !structured.is_null() {
            parts.push(structured.to_string());
        }
    }
    McpCallResult {
        content: parts.join("\n"),
        is_error: result.get("isError").and_then(|v| v.as_bool()).unwrap_or(false),
    }
}

/// Call an assigned MCP tool by namespaced name (`server.tool`, split on first dot).
pub async fn call_assigned_tool(
    state: &AppState,
    agent_id: &str,
    namespaced: &str,
    args: &Value,
    cancel: Option<&CancellationToken>,
) -> McpCallResult {
    let Some(dot) = namespaced.find('.') else {
        return McpCallResult {
            content: format!("invalid tool name: {namespaced}"),
            is_error: true,
        };
    };
    if dot == 0 {
        return McpCallResult {
            content: format!("invalid tool name: {namespaced}"),
            is_error: true,
        };
    }
    let server_name = &namespaced[..dot];
    let tool_name = &namespaced[dot + 1..];
    let (assigned, server) = {
        let Ok(conn) = state.db.lock() else {
            return McpCallResult { content: "db unavailable".into(), is_error: true };
        };
        let assigned = get_agent_mcp_tools(&conn, agent_id)
            .unwrap_or_default()
            .iter()
            .any(|a| a.server_name == server_name && a.tool_name == tool_name);
        let server = get_mcp_server_by_name(&conn, server_name).ok().flatten();
        (assigned, server)
    };
    let Some(server) = server else {
        return McpCallResult {
            content: format!("tool not assigned to this agent: {namespaced}"),
            is_error: true,
        };
    };
    if !assigned {
        return McpCallResult {
            content: format!("tool not assigned to this agent: {namespaced}"),
            is_error: true,
        };
    }
    if !server.enabled {
        return McpCallResult {
            content: format!("mcp server disabled: {server_name}"),
            is_error: true,
        };
    }
    let res: Result<Value, String> = async {
        let client = state
            .mcp
            .get_or_connect(&server, &state.http, DEFAULT_TIMEOUT_MS, cancel)
            .await?;
        client.call_tool(tool_name, args, DEFAULT_TIMEOUT_MS, cancel).await
    }
    .await;
    match res {
        Ok(v) => format_tool_result(&v),
        Err(e) => {
            state.mcp.disconnect(&server.id).await;
            McpCallResult {
                content: format!("mcp tool {namespaced} failed: {e}"),
                is_error: true,
            }
        }
    }
}

pub fn default_timeout_ms() -> u64 {
    DEFAULT_TIMEOUT_MS
}
