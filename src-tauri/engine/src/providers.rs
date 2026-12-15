use std::collections::BTreeMap;
use std::time::Instant;

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Debug)]
pub struct ProviderConfig {
    pub kind: String,
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub model: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct Msg {
    pub role: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_result_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
}

impl Msg {
    pub fn new(role: &str, content: impl Into<String>) -> Self {
        Self {
            role: role.to_string(),
            content: content.into(),
            ..Default::default()
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

#[derive(Clone, Debug, Default)]
pub struct Usage {
    pub input_tokens: Option<i64>,
    pub output_tokens: Option<i64>,
}

#[derive(Clone, Debug, Default)]
pub struct ProviderResponse {
    pub text: String,
    pub tool_calls: Vec<ToolCall>,
    pub usage: Usage,
}

#[derive(Clone, Debug)]
pub struct ProviderError {
    pub message: String,
    pub status: Option<u16>,
}

impl ProviderError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            status: None,
        }
    }
    pub fn with_status(message: impl Into<String>, status: u16) -> Self {
        Self {
            message: message.into(),
            status: Some(status),
        }
    }
}

impl std::fmt::Display for ProviderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}
impl std::error::Error for ProviderError {}

fn join_url(base: &str, path: &str) -> String {
    format!("{}{}", base.trim_end_matches('/'), path)
}

fn safe_json(s: &str) -> Value {
    serde_json::from_str(s).unwrap_or_else(|_| json!({}))
}

fn parse_data_line(line: &str) -> Result<Value, ProviderError> {
    serde_json::from_str(line).map_err(|_| ProviderError::new("unexpected response format"))
}

/// Read SSE `data:` payloads from a streaming response, invoking `on_data` per line.
/// Returns when the stream ends or `on_data` signals stop.
async fn read_sse_data<F>(
    resp: reqwest::Response,
    cancel: &CancellationToken,
    mut on_data: F,
) -> Result<(), ProviderError>
where
    F: FnMut(&str) -> Result<bool, ProviderError>,
{
    let mut stream = resp.bytes_stream();
    let mut buf = String::new();
    let mut seen_any = false;
    loop {
        let next = tokio::select! {
            _ = cancel.cancelled() => return Err(ProviderError::new("cancelled")),
            n = stream.next() => n,
        };
        match next {
            None => break,
            Some(Err(e)) => return Err(ProviderError::new(e.to_string())),
            Some(Ok(bytes)) => {
                buf.push_str(&String::from_utf8_lossy(&bytes));
            }
        }
        while let Some(idx) = buf.find('\n') {
            let line = buf[..idx].trim().to_string();
            buf.drain(..=idx);
            if let Some(data) = line.strip_prefix("data:") {
                seen_any = true;
                if on_data(data.trim())? {
                    return Ok(());
                }
            }
        }
    }
    let tail = buf.trim().to_string();
    if let Some(data) = tail.strip_prefix("data:") {
        seen_any = true;
        let _ = on_data(data.trim())?;
    }
    if !seen_any {
        return Err(ProviderError::new("unexpected response format: empty body"));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Anthropic Messages API
// ---------------------------------------------------------------------------

fn anthropic_wire(messages: &[Msg]) -> (String, Vec<Value>) {
    let system = messages
        .iter()
        .filter(|m| m.role == "system")
        .map(|m| m.content.as_str())
        .collect::<Vec<_>>()
        .join("\n\n");
    let mut rest: Vec<Value> = Vec::new();
    let mut pending_results: Vec<Value> = Vec::new();
    let flush = |rest: &mut Vec<Value>, pending: &mut Vec<Value>| {
        if !pending.is_empty() {
            rest.push(json!({"role": "user", "content": pending.clone()}));
            pending.clear();
        }
    };
    for m in messages {
        if m.role == "system" {
            continue;
        }
        if m.role == "tool" {
            let mut item = Map::new();
            item.insert("type".into(), json!("tool_result"));
            item.insert("tool_use_id".into(), json!(m.tool_result_id.clone().unwrap_or_default()));
            item.insert("content".into(), json!(m.content));
            if m.is_error == Some(true) {
                item.insert("is_error".into(), json!(true));
            }
            pending_results.push(Value::Object(item));
            continue;
        }
        flush(&mut rest, &mut pending_results);
        if m.role == "assistant" && m.tool_calls.as_ref().map(|t| !t.is_empty()).unwrap_or(false) {
            let mut content: Vec<Value> = Vec::new();
            if !m.content.is_empty() {
                content.push(json!({"type": "text", "text": m.content}));
            }
            for t in m.tool_calls.as_ref().unwrap() {
                content.push(json!({
                    "type": "tool_use",
                    "id": t.id,
                    "name": t.name,
                    "input": safe_json(&t.arguments),
                }));
            }
            rest.push(json!({"role": "assistant", "content": content}));
        } else {
            rest.push(json!({"role": m.role, "content": m.content}));
        }
    }
    flush(&mut rest, &mut pending_results);
    (system, rest)
}

#[derive(Default)]
struct ToolAcc {
    id: String,
    name: String,
    args: String,
}

async fn stream_anthropic(
    client: &reqwest::Client,
    cfg: &ProviderConfig,
    messages: &[Msg],
    tools: &[ToolSpec],
    cancel: &CancellationToken,
    on_delta: &mut (dyn FnMut(&str) + Send),
) -> Result<ProviderResponse, ProviderError> {
    let base = cfg.base_url.as_deref().unwrap_or("https://api.anthropic.com");
    let (system, wire) = anthropic_wire(messages);
    let mut body = Map::new();
    body.insert("model".into(), json!(cfg.model));
    body.insert("max_tokens".into(), json!(1024));
    body.insert("stream".into(), json!(true));
    if !system.is_empty() {
        body.insert("system".into(), json!(system));
    }
    body.insert("messages".into(), json!(wire));
    if !tools.is_empty() {
        body.insert(
            "tools".into(),
            json!(tools
                .iter()
                .map(|t| json!({"name": t.name, "description": t.description, "input_schema": t.parameters}))
                .collect::<Vec<_>>()),
        );
    }
    let mut req = client
        .post(join_url(base, "/v1/messages"))
        .header("anthropic-version", "2023-06-01")
        .json(&Value::Object(body));
    if let Some(key) = cfg.api_key.as_deref().filter(|k| !k.is_empty()) {
        req = req.header("x-api-key", key);
    }
    let resp = tokio::select! {
        _ = cancel.cancelled() => return Err(ProviderError::new("cancelled")),
        r = req.send() => r.map_err(|e| ProviderError::new(e.to_string()))?,
    };
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(ProviderError::with_status(
            format!("provider error {status}: {}", text.chars().take(200).collect::<String>()),
            status,
        ));
    }
    let mut acc: BTreeMap<usize, ToolAcc> = BTreeMap::new();
    let mut usage = Usage::default();
    let mut saw_stop = false;
    let mut text = String::new();
    let mut stream_error: Option<ProviderError> = None;
    let result = read_sse_data(resp, cancel, |line| {
        let json = parse_data_line(line)?;
        match json.get("type").and_then(|v| v.as_str()) {
            Some("error") => {
                let msg = json
                    .pointer("/error/message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("provider error");
                return Err(ProviderError::new(msg));
            }
            Some("message_start") => {
                if let Some(u) = json.pointer("/message/usage") {
                    if let Some(v) = u.get("input_tokens").and_then(|v| v.as_i64()) {
                        usage.input_tokens = Some(v);
                    }
                    if let Some(v) = u.get("output_tokens").and_then(|v| v.as_i64()) {
                        usage.output_tokens = Some(v);
                    }
                }
            }
            Some("content_block_start") => {
                if json.pointer("/content_block/type").and_then(|v| v.as_str()) == Some("tool_use") {
                    let idx = json.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                    acc.insert(
                        idx,
                        ToolAcc {
                            id: json.pointer("/content_block/id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                            name: json.pointer("/content_block/name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                            args: String::new(),
                        },
                    );
                }
            }
            Some("content_block_delta") => {
                match json.pointer("/delta/type").and_then(|v| v.as_str()) {
                    Some("text_delta") => {
                        if let Some(delta) = json.pointer("/delta/text").and_then(|v| v.as_str()) {
                            if !delta.is_empty() {
                                text.push_str(delta);
                                on_delta(delta);
                            }
                        }
                    }
                    Some("input_json_delta") => {
                        let idx = json.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                        if let Some(cur) = acc.get_mut(&idx) {
                            if let Some(part) = json.pointer("/delta/partial_json").and_then(|v| v.as_str()) {
                                cur.args.push_str(part);
                            }
                        }
                    }
                    _ => {}
                }
            }
            Some("message_delta") => {
                if let Some(u) = json.get("usage") {
                    if let Some(v) = u.get("input_tokens").and_then(|v| v.as_i64()) {
                        usage.input_tokens = Some(v);
                    }
                    if let Some(v) = u.get("output_tokens").and_then(|v| v.as_i64()) {
                        usage.output_tokens = Some(v);
                    }
                }
            }
            Some("message_stop") => {
                saw_stop = true;
                return Ok(true);
            }
            _ => {}
        }
        Ok(false)
    })
    .await;
    if let Err(e) = result {
        stream_error = Some(e);
    }
    if let Some(e) = stream_error {
        return Err(e);
    }
    if !saw_stop {
        return Err(ProviderError::new("unexpected response format"));
    }
    Ok(ProviderResponse {
        text,
        tool_calls: acc
            .into_values()
            .map(|t| ToolCall {
                id: t.id,
                name: t.name,
                arguments: t.args,
            })
            .collect(),
        usage,
    })
}

// ---------------------------------------------------------------------------
// OpenAI-compatible Chat Completions
// ---------------------------------------------------------------------------

fn openai_wire(messages: &[Msg]) -> Vec<Value> {
    messages
        .iter()
        .map(|m| {
            if m.role == "tool" {
                return json!({
                    "role": "tool",
                    "content": m.content,
                    "tool_call_id": m.tool_result_id.clone().unwrap_or_default(),
                });
            }
            if m.role == "assistant" && m.tool_calls.as_ref().map(|t| !t.is_empty()).unwrap_or(false) {
                let calls = m
                    .tool_calls
                    .as_ref()
                    .unwrap()
                    .iter()
                    .map(|t| {
                        json!({
                            "id": t.id,
                            "type": "function",
                            "function": {"name": t.name, "arguments": t.arguments},
                        })
                    })
                    .collect::<Vec<_>>();
                return json!({"role": "assistant", "content": m.content, "tool_calls": calls});
            }
            json!({"role": m.role, "content": m.content})
        })
        .collect()
}

async fn stream_openai(
    client: &reqwest::Client,
    cfg: &ProviderConfig,
    messages: &[Msg],
    tools: &[ToolSpec],
    cancel: &CancellationToken,
    on_delta: &mut (dyn FnMut(&str) + Send),
) -> Result<ProviderResponse, ProviderError> {
    let base = cfg.base_url.as_deref().unwrap_or("https://api.openai.com/v1");
    let mut body = Map::new();
    body.insert("model".into(), json!(cfg.model));
    body.insert("stream".into(), json!(true));
    body.insert("stream_options".into(), json!({"include_usage": true}));
    body.insert("messages".into(), json!(openai_wire(messages)));
    if !tools.is_empty() {
        body.insert(
            "tools".into(),
            json!(tools
                .iter()
                .map(|t| json!({
                    "type": "function",
                    "function": {"name": t.name, "description": t.description, "parameters": t.parameters}
                }))
                .collect::<Vec<_>>()),
        );
    }
    let mut req = client
        .post(join_url(base, "/chat/completions"))
        .json(&Value::Object(body));
    if let Some(key) = cfg.api_key.as_deref().filter(|k| !k.is_empty()) {
        req = req.header("authorization", format!("Bearer {key}"));
    }
    let resp = tokio::select! {
        _ = cancel.cancelled() => return Err(ProviderError::new("cancelled")),
        r = req.send() => r.map_err(|e| ProviderError::new(e.to_string()))?,
    };
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(ProviderError::with_status(
            format!("provider error {status}: {}", text.chars().take(200).collect::<String>()),
            status,
        ));
    }
    let mut acc: BTreeMap<usize, ToolAcc> = BTreeMap::new();
    let mut usage = Usage::default();
    let mut saw_done = false;
    let mut text = String::new();
    let mut stream_error: Option<ProviderError> = None;
    let result = read_sse_data(resp, cancel, |line| {
        if line == "[DONE]" {
            saw_done = true;
            return Ok(true);
        }
        let json = parse_data_line(line)?;
        if let Some(err) = json.get("error") {
            let msg = err.get("message").and_then(|v| v.as_str()).unwrap_or("provider error");
            return Err(ProviderError::new(msg));
        }
        if let Some(content) = json.pointer("/choices/0/delta/content").and_then(|v| v.as_str()) {
            if !content.is_empty() {
                text.push_str(content);
                on_delta(content);
            }
        }
        if let Some(calls) = json.pointer("/choices/0/delta/tool_calls").and_then(|v| v.as_array()) {
            for tc in calls {
                let idx = tc.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                let cur = acc.entry(idx).or_default();
                if let Some(id) = tc.get("id").and_then(|v| v.as_str()) {
                    if !id.is_empty() {
                        cur.id = id.to_string();
                    }
                }
                if let Some(name) = tc.pointer("/function/name").and_then(|v| v.as_str()) {
                    if !name.is_empty() {
                        cur.name = name.to_string();
                    }
                }
                if let Some(args) = tc.pointer("/function/arguments").and_then(|v| v.as_str()) {
                    cur.args.push_str(args);
                }
            }
        }
        if let Some(u) = json.get("usage") {
            if let Some(v) = u.get("prompt_tokens").and_then(|v| v.as_i64()) {
                usage.input_tokens = Some(v);
            }
            if let Some(v) = u.get("completion_tokens").and_then(|v| v.as_i64()) {
                usage.output_tokens = Some(v);
            }
        }
        Ok(false)
    })
    .await;
    if let Err(e) = result {
        stream_error = Some(e);
    }
    if let Some(e) = stream_error {
        return Err(e);
    }
    if !saw_done {
        return Err(ProviderError::new("unexpected response format"));
    }
    Ok(ProviderResponse {
        text,
        tool_calls: acc
            .into_values()
            .map(|t| ToolCall {
                id: t.id,
                name: t.name,
                arguments: t.args,
            })
            .collect(),
        usage,
    })
}

pub async fn stream_chat(
    client: &reqwest::Client,
    cfg: &ProviderConfig,
    messages: &[Msg],
    tools: &[ToolSpec],
    cancel: &CancellationToken,
    on_delta: &mut (dyn FnMut(&str) + Send),
) -> Result<ProviderResponse, ProviderError> {
    let res = if cfg.kind == "anthropic" {
        stream_anthropic(client, cfg, messages, tools, cancel, on_delta).await
    } else {
        stream_openai(client, cfg, messages, tools, cancel, on_delta).await
    };
    res.map_err(|e| {
        if e.message == "cancelled" {
            e
        } else {
            ProviderError::new(e.message)
        }
    })
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    pub ok: bool,
    pub latency_ms: u128,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub async fn test_provider(client: &reqwest::Client, cfg: &ProviderConfig) -> TestResult {
    let started = Instant::now();
    let cancel = CancellationToken::new();
    let messages = vec![Msg::new("user", "Reply with: ok")];
    let token = cancel.child_token();
    let mut noop = |_: &str| {};
    let fut = stream_chat(client, cfg, &messages, &[], &token, &mut noop);
    match tokio::time::timeout(std::time::Duration::from_secs(15), fut).await {
        Ok(Ok(_)) => TestResult {
            ok: true,
            latency_ms: started.elapsed().as_millis(),
            error: None,
        },
        Ok(Err(e)) => TestResult {
            ok: false,
            latency_ms: started.elapsed().as_millis(),
            error: Some(e.message),
        },
        Err(_) => {
            cancel.cancel();
            TestResult {
                ok: false,
                latency_ms: started.elapsed().as_millis(),
                error: Some("provider test timed out after 15000ms".to_string()),
            }
        }
    }
}
