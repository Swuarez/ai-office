use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use regex::Regex;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use crate::brain::{
    atomic_write, create_brain_note, get_note, real_path_of_possibly_missing, search_notes, sync_vault,
    BrainActor, CreateBrainNoteInput, SearchOpts,
};
use crate::brain_format::{is_safe_vault_path, normalize_vault_path, SCOPES, WRITABLE_TYPES};
use crate::error::AppError;
use crate::events::OfficeEvent;
use crate::providers::ToolSpec;
use crate::settings::get_settings;
use crate::state::AppState;
use crate::store::{append_event, get_agent, get_room, get_task};

#[derive(Clone, Debug)]
pub struct ToolResult {
    pub content: String,
    pub is_error: bool,
}

pub fn ok(content: impl Into<String>) -> ToolResult {
    ToolResult {
        content: content.into(),
        is_error: false,
    }
}
pub fn err(content: impl Into<String>) -> ToolResult {
    ToolResult {
        content: content.into(),
        is_error: true,
    }
}

pub fn str_arg<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(|v| v.as_str())
}
pub fn int_arg(args: &Value, key: &str) -> Option<i64> {
    args.get(key).and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)))
}

pub const BUILTIN_TOOL_NAMES: [&str; 9] = [
    "file_list",
    "file_read",
    "web_fetch",
    "task_note",
    "brain_read",
    "brain_write",
    "file_write",
    "shell_run",
    "ask_user",
];

pub fn risk_for_tool(name: &str) -> &'static str {
    match name {
        "file_write" => "write",
        "shell_run" => "exec",
        "ask_user" => "interaction",
        "file_list" | "file_read" | "web_fetch" | "task_note" | "brain_read" | "brain_write" => "read",
        _ => "unknown",
    }
}

pub fn tool_needs_approval(name: &str) -> bool {
    matches!(risk_for_tool(name), "write" | "exec" | "spend" | "unknown")
}

pub fn all_tool_specs() -> Vec<ToolSpec> {
    vec![
        ToolSpec {
            name: "file_list".into(),
            description: "List files in a workspace directory. Optional glob pattern (e.g. \"**/*.ts\") searches recursively.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Directory relative to workspace (default \".\")"},
                    "glob": {"type": "string", "description": "Optional glob pattern matched against workspace-relative paths"}
                }
            }),
        },
        ToolSpec {
            name: "file_read".into(),
            description: "Read a workspace file as numbered lines. Use offset/limit for large files.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "File path relative to workspace"},
                    "offset": {"type": "integer", "description": "First line to return, 1-based (default 1)"},
                    "limit": {"type": "integer", "description": "Max lines to return (default 2000)"}
                },
                "required": ["path"]
            }),
        },
        ToolSpec {
            name: "file_write".into(),
            description: "Write text content to a file inside the workspace. Creates parent folders as needed. Requires approval.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "File path relative to workspace"},
                    "content": {"type": "string", "description": "Full UTF-8 text content to write"}
                },
                "required": ["path", "content"]
            }),
        },
        ToolSpec {
            name: "shell_run".into(),
            description: "Run a shell command (PowerShell on Windows, sh elsewhere) with its working directory inside the workspace. Requires approval.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "command": {"type": "string", "description": "Command line to execute"},
                    "cwd": {"type": "string", "description": "Working directory relative to workspace (default workspace root)"}
                },
                "required": ["command"]
            }),
        },
        ToolSpec {
            name: "web_fetch".into(),
            description: "Fetch a public URL and return its readable text. HTML is converted to plain text. Use for reading pages and docs.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "url": {"type": "string", "description": "Absolute http(s) URL to fetch"}
                },
                "required": ["url"]
            }),
        },
        ToolSpec {
            name: "task_note".into(),
            description: "Post a progress note on your current task (visible to the user in the task transcript).".into(),
            parameters: json!({
                "type": "object",
                "properties": {"text": {"type": "string", "description": "Note text"}},
                "required": ["text"]
            }),
        },
        ToolSpec {
            name: "ask_user".into(),
            description: "Ask the user a clarifying question. The task pauses until they answer, then resumes with the answer in context.".into(),
            parameters: json!({
                "type": "object",
                "properties": {"question": {"type": "string", "description": "Clear, specific question for the user"}},
                "required": ["question"]
            }),
        },
        ToolSpec {
            name: "brain_write".into(),
            description: "File a durable note in the shared Brain vault immediately (Obsidian-compatible Markdown, indexed for search). Use for reusable facts, corrections, procedures, and preferences worth remembering across tasks.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "type": {"type": "string", "enum": WRITABLE_TYPES, "description": "Note kind: fact (durable truth), correction (fixes a prior mistake), procedure (how-to/runbook), preference (user/agent style choice)"},
                    "content": {"type": "string", "description": "Markdown body of the note (inline #tags and [[wikilinks]] welcome)"},
                    "confidence": {"type": "number", "description": "Confidence from 0 to 1 (default 0.7)"},
                    "scope": {"type": "string", "enum": SCOPES, "description": "global = every room; room = current room only; agent = this agent only (default room, or global if no room)"},
                    "title": {"type": "string", "description": "Short unique title (default derived from the first content line)"},
                    "links": {"type": "array", "items": {"type": "string"}, "description": "Titles of existing notes to link explicitly"}
                },
                "required": ["type", "content"]
            }),
        },
        ToolSpec {
            name: "brain_read".into(),
            description: "Search the shared Brain vault (FTS5 ranked by relevance, confidence, recency) for relevant notes, or read one full note by its vault path id.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "id": {"type": "string", "description": "Vault-relative path of a note to read in full (from a previous brain_read hit)"},
                    "query": {"type": "string", "description": "Keywords to search for when id is omitted"},
                    "scope": {"type": "string", "enum": ["all", "global", "room", "agent"], "description": "all (default), global, room (current room), or agent (this agent's notes)"},
                    "limit": {"type": "integer", "description": "Max notes to return (default 5, max 50)"}
                }
            }),
        },
    ]
}

pub struct ToolExecCtx {
    pub task_id: String,
    pub agent_id: String,
    pub room_id: String,
    pub room_slug: Option<String>,
    pub agent_name: String,
    pub url_cache: HashMap<String, String>,
    pub cancel: CancellationToken,
}

// ---------------------------------------------------------------------------
// Workspace sandbox
// ---------------------------------------------------------------------------

pub fn workspace_root(workspace_path: &str) -> Result<PathBuf, String> {
    let p = PathBuf::from(workspace_path);
    std::fs::create_dir_all(&p).map_err(|e| format!("workspace unavailable: {e}"))?;
    Ok(std::fs::canonicalize(&p).unwrap_or_else(|_| real_path_of_possibly_missing(&p)))
}

pub fn resolve_inside_workspace(workspace_path: &str, rel: &str) -> Result<PathBuf, String> {
    let root = workspace_root(workspace_path)?;
    let rel_path = Path::new(rel);
    if rel_path.is_absolute() {
        return Err(format!("path outside workspace: {rel}"));
    }
    let candidate = root.join(rel_path);
    if !candidate.starts_with(&root) {
        return Err(format!("path outside workspace: {rel}"));
    }
    let real = real_path_of_possibly_missing(&candidate);
    if !real.starts_with(&root) {
        return Err(format!("path outside workspace: {rel}"));
    }
    Ok(candidate)
}

// ---------------------------------------------------------------------------
// file_list / file_read / file_write
// ---------------------------------------------------------------------------

fn glob_to_regex(glob: &str) -> Regex {
    let mut re = String::from("^");
    let chars: Vec<char> = glob.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '*' {
            if i + 1 < chars.len() && chars[i + 1] == '*' {
                re.push_str(".*");
                i += 1;
                if i + 1 < chars.len() && chars[i + 1] == '/' {
                    i += 1;
                }
            } else {
                re.push_str("[^/]*");
            }
        } else if c == '?' {
            re.push_str("[^/]");
        } else {
            re.push_str(&regex::escape(&c.to_string()));
        }
        i += 1;
    }
    re.push('$');
    Regex::new(&re).unwrap_or_else(|_| Regex::new("^$").unwrap())
}

fn walk_files(root: &Path, dir: &Path, out: &mut Vec<PathBuf>, visited: &mut usize, capped: &mut bool) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        if *capped {
            return;
        }
        *visited += 1;
        if *visited > 5000 {
            *capped = true;
            return;
        }
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_dir() {
            walk_files(root, &entry.path(), out, visited, capped);
        } else if ft.is_file() {
            out.push(entry.path());
        }
    }
}

async fn execute_file_list(args: &Value, _ctx: &ToolExecCtx, workspace: &str) -> ToolResult {
    let rel = str_arg(args, "path").unwrap_or(".");
    let glob = str_arg(args, "glob");
    let dir = match resolve_inside_workspace(workspace, rel) {
        Ok(p) => p,
        Err(e) => return err(e),
    };
    if !dir.exists() {
        return err(format!("path not found: {rel}"));
    }
    if !dir.is_dir() {
        return err(format!("not a directory: {rel}"));
    }
    if let Some(glob) = glob {
        let root = match workspace_root(workspace) {
            Ok(r) => r,
            Err(e) => return err(e),
        };
        let mut all = Vec::new();
        let mut visited = 0usize;
        let mut capped = false;
        walk_files(&root, &dir, &mut all, &mut visited, &mut capped);
        let re = glob_to_regex(glob);
        let mut matches: Vec<String> = all
            .into_iter()
            .filter_map(|p| p.strip_prefix(&root).ok().map(|x| x.to_string_lossy().replace('\\', "/")))
            .filter(|p| re.is_match(p))
            .collect();
        matches.sort();
        let total = matches.len();
        let mut content = matches.into_iter().take(500).collect::<Vec<_>>().join("\n");
        if capped {
            content.push_str("\n[truncated: walk stopped at 5000 entries]");
        }
        if total > 500 {
            content.push_str("\n[truncated at 500 entries]");
        }
        return ok(content);
    }
    let mut entries: Vec<(String, bool)> = Vec::new();
    let Ok(rd) = std::fs::read_dir(&dir) else { return err("failed to list directory") };
    for e in rd.flatten() {
        let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
        entries.push((e.file_name().to_string_lossy().to_string(), is_dir));
    }
    entries.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));
    let total = entries.len();
    let lines: Vec<String> = entries
        .into_iter()
        .take(500)
        .map(|(name, is_dir)| if is_dir { format!("{name}/") } else { name })
        .collect();
    let mut content = lines.join("\n");
    if total > 500 {
        content.push_str("\n[truncated at 500 entries]");
    }
    ok(content)
}

async fn execute_file_read(args: &Value, workspace: &str) -> ToolResult {
    let Some(rel) = str_arg(args, "path") else { return err("path is required") };
    let offset = int_arg(args, "offset").unwrap_or(1).max(1) as usize;
    let limit = int_arg(args, "limit").unwrap_or(2000).clamp(1, 2000) as usize;
    let full = match resolve_inside_workspace(workspace, rel) {
        Ok(p) => p,
        Err(e) => return err(e),
    };
    if !full.exists() {
        return err(format!("file not found: {rel}"));
    }
    if !full.is_file() {
        return err(format!("not a file: {rel}"));
    }
    let meta = match std::fs::metadata(&full) {
        Ok(m) => m,
        Err(e) => return err(e.to_string()),
    };
    if meta.len() > 16 * 1024 * 1024 {
        return err(format!("file too large to scan (16MB limit): {rel}"));
    }
    let bytes = match std::fs::read(&full) {
        Ok(b) => b,
        Err(e) => return err(e.to_string()),
    };
    let head_len = bytes.len().min(8192);
    if bytes[..head_len].contains(&0) {
        return err(format!("binary file, refusing to read: {rel}"));
    }
    let text = String::from_utf8_lossy(&bytes);
    let mut lines: Vec<&str> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    if text.ends_with('\n') {
        lines.pop();
    }
    let total = lines.len();
    let max_bytes = 100 * 1024usize;
    let mut out = Vec::new();
    let mut used = 0usize;
    let mut truncated = false;
    let mut line_no = offset;
    if offset <= total {
        for line in lines.iter().skip(offset - 1) {
            if out.len() >= limit {
                truncated = true;
                break;
            }
            let numbered = format!("{line_no}|{line}");
            if used + numbered.len() + 1 > max_bytes {
                truncated = true;
                break;
            }
            used += numbered.len() + 1;
            out.push(numbered);
            line_no += 1;
        }
    }
    // If we stopped exactly at the last line, no truncation note is needed.
    if truncated && line_no > total {
        truncated = false;
    }
    let mut content = out.join("\n");
    if truncated {
        content.push_str("\n[truncated]");
    }
    ok(content)
}

async fn execute_file_write(args: &Value, workspace: &str) -> ToolResult {
    let Some(rel) = str_arg(args, "path") else { return err("path is required") };
    let Some(content) = str_arg(args, "content") else { return err("content is required") };
    if content.len() > 5 * 1024 * 1024 {
        return err("content too large (5MB limit)");
    }
    let full = match resolve_inside_workspace(workspace, rel) {
        Ok(p) => p,
        Err(e) => return err(e),
    };
    if full.exists() && full.is_dir() {
        return err(format!("path is a directory: {rel}"));
    }
    match atomic_write(&full, content) {
        Ok(_) => ok(format!("Wrote {} bytes to {}", content.len(), rel)),
        Err(e) => err(e.message),
    }
}

// ---------------------------------------------------------------------------
// shell_run
// ---------------------------------------------------------------------------

async fn execute_shell_run(args: &Value, ctx: &ToolExecCtx, workspace: &str) -> ToolResult {
    let Some(command) = str_arg(args, "command").map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return err("command is required");
    };
    let cwd_rel = str_arg(args, "cwd").unwrap_or(".");
    let cwd = match resolve_inside_workspace(workspace, cwd_rel) {
        Ok(p) => p,
        Err(e) => return err(e),
    };
    if !cwd.is_dir() {
        return err(format!("cwd is not a directory inside workspace: {cwd_rel}"));
    }
    let mut cmd = if cfg!(windows) {
        let mut c = tokio::process::Command::new("powershell.exe");
        c.args(["-NoProfile", "-NonInteractive", "-Command", command]);
        c
    } else {
        let mut c = tokio::process::Command::new("sh");
        c.args(["-c", command]);
        c
    };
    cmd.current_dir(&cwd)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x08000000);
    }
    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return err(format!("failed to start shell: {e}")),
    };
    let fut = async {
        let out = child.wait_with_output().await;
        out
    };
    let output = tokio::select! {
        _ = ctx.cancel.cancelled() => {
            return err("command cancelled");
        }
        r = tokio::time::timeout(Duration::from_secs(60), fut) => match r {
            Ok(Ok(o)) => o,
            Ok(Err(e)) => return err(format!("shell command failed: {e}")),
            Err(_) => return err("shell command timed out after 60000ms"),
        }
    };
    let cap = 30_000usize;
    let mut parts: Vec<String> = Vec::new();
    let stdout = String::from_utf8_lossy(&output.stdout).trim_end().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim_end().to_string();
    let cap_str = |s: String| -> String {
        if s.chars().count() > cap {
            format!("{}\n[truncated]", s.chars().take(cap).collect::<String>())
        } else {
            s
        }
    };
    if !stdout.is_empty() {
        parts.push(cap_str(stdout));
    }
    if !stderr.is_empty() {
        parts.push(format!("[stderr]\n{}", cap_str(stderr)));
    }
    let code = output.status.code().unwrap_or(-1);
    if !output.status.success() {
        parts.insert(0, format!("[exit code {code}]"));
    }
    let content = if parts.is_empty() {
        format!("(no output, exit code {code})")
    } else {
        parts.join("\n")
    };
    ToolResult {
        content,
        is_error: !output.status.success(),
    }
}

// ---------------------------------------------------------------------------
// web_fetch
// ---------------------------------------------------------------------------

fn is_private_ipv4(ip: std::net::Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 10
        || a == 127
        || a == 0
        || (a == 192 && b == 168)
        || (a == 192 && b == 0)
        || (a == 100 && (64..=127).contains(&b))
        || (a == 172 && (16..=31).contains(&b))
        || (a == 169 && b == 254)
        || (a == 198 && (b == 18 || b == 19))
        || a >= 224
}

fn validate_public_url(raw: &str) -> Result<url::Url, String> {
    let url = url::Url::parse(raw).map_err(|_| format!("invalid URL: {raw}"))?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(format!("unsupported URL scheme: {}", url.scheme()));
    }
    let host = url.host().ok_or_else(|| format!("invalid URL: {raw}"))?;
    let blocked = match host {
        url::Host::Domain(d) => {
            let d = d.to_lowercase();
            d == "localhost" || d.ends_with(".localhost")
        }
        url::Host::Ipv4(ip) => is_private_ipv4(ip),
        url::Host::Ipv6(_) => true,
    };
    if blocked {
        return Err(format!("refusing to fetch private/loopback address: {raw}"));
    }
    Ok(url)
}

fn extract_readable_html(html: &str) -> String {
    let script_re = Regex::new(r"(?is)<script[^>]*>.*?</script>").unwrap();
    let style_re = Regex::new(r"(?is)<style[^>]*>.*?</style>").unwrap();
    let block_re = Regex::new(r"(?i)</?(p|div|br|li|ul|ol|h[1-6]|tr|table|section|article|header|footer|pre|blockquote)[^>]*>").unwrap();
    let tag_re = Regex::new(r"(?is)<[^>]+>").unwrap();
    let entity_re = Regex::new(r"&#(x?)([0-9a-fA-F]+);").unwrap();
    let mut s = script_re.replace_all(html, " ").to_string();
    s = style_re.replace_all(&s, " ").to_string();
    s = block_re.replace_all(&s, "\n").to_string();
    s = tag_re.replace_all(&s, " ").to_string();
    s = s
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'");
    s = entity_re
        .replace_all(&s, |caps: &regex::Captures| {
            let hex = &caps[1] == "x";
            let num = u32::from_str_radix(&caps[2], if hex { 16 } else { 10 }).ok();
            num.and_then(char::from_u32).map(|c| c.to_string()).unwrap_or_default()
        })
        .to_string();
    let ws_re = Regex::new(r"[ \t]+").unwrap();
    let lines: Vec<String> = s
        .split('\n')
        .map(|l| ws_re.replace_all(l, " ").trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();
    lines.join("\n").trim().to_string()
}

fn parse_retry_after_ms(v: Option<&str>) -> u64 {
    let Some(v) = v else { return 1000 };
    match v.trim().parse::<f64>() {
        Ok(secs) if secs.is_finite() => ((secs.max(0.0) * 1000.0) as u64).min(5000),
        _ => 1000,
    }
}

async fn read_capped(resp: reqwest::Response, max: usize) -> (String, bool) {
    let mut stream = resp.bytes_stream();
    let mut buf: Vec<u8> = Vec::new();
    let mut truncated = false;
    while let Some(chunk) = stream.next().await {
        let Ok(bytes) = chunk else { break };
        if buf.len() + bytes.len() > max {
            let take = max.saturating_sub(buf.len());
            buf.extend_from_slice(&bytes[..take.min(bytes.len())]);
            truncated = true;
            break;
        }
        buf.extend_from_slice(&bytes);
    }
    (String::from_utf8_lossy(&buf).to_string(), truncated)
}

async fn fetch_chain(client: &reqwest::Client, start: url::Url, cancel: &CancellationToken) -> Result<reqwest::Response, String> {
    let mut current = start;
    for hop in 0..=5 {
        let req = client
            .get(current.clone())
            .header("user-agent", "AI-Office/0.1")
            .header("accept", "text/html, text/plain;q=0.9, text/markdown;q=0.9");
        let resp = tokio::select! {
            _ = cancel.cancelled() => return Err("cancelled".into()),
            r = req.send() => r.map_err(|e| format!("fetch failed: {e}"))?,
        };
        let status = resp.status().as_u16();
        if !matches!(status, 301 | 302 | 303 | 307 | 308) {
            return Ok(resp);
        }
        let Some(location) = resp.headers().get("location").and_then(|v| v.to_str().ok()).map(|s| s.to_string()) else {
            return Ok(resp);
        };
        if hop >= 5 {
            return Err("too many redirects".into());
        }
        let next = current.join(&location).map_err(|e| format!("invalid redirect: {e}"))?;
        validate_public_url(next.as_str()).map_err(|e| format!("refusing redirect: {e}"))?;
        current = next;
    }
    Err("too many redirects".into())
}

async fn execute_web_fetch(args: &Value, ctx: &mut ToolExecCtx, http: &reqwest::Client) -> ToolResult {
    let Some(url_str) = str_arg(args, "url") else { return err("url is required") };
    let url = match validate_public_url(url_str) {
        Ok(u) => u,
        Err(e) => return err(e),
    };
    if let Some(cached) = ctx.url_cache.get(url_str) {
        return ok(format!("(cached) {cached}"));
    }
    let fetch_with_timeout = async {
        let mut resp = fetch_chain(http, url.clone(), &ctx.cancel).await?;
        let status = resp.status().as_u16();
        if status == 429 || status == 503 {
            let delay = parse_retry_after_ms(resp.headers().get("retry-after").and_then(|v| v.to_str().ok()));
            if delay > 0 {
                tokio::time::sleep(Duration::from_millis(delay)).await;
            }
            resp = fetch_chain(http, url.clone(), &ctx.cancel).await?;
        }
        let status = resp.status();
        if !status.is_success() {
            let snippet = read_capped(resp, 2048).await.0.chars().take(200).collect::<String>();
            return Err(if snippet.is_empty() {
                format!("HTTP {} from {}", status.as_u16(), url_str)
            } else {
                format!("HTTP {} from {}: {}", status.as_u16(), url_str, snippet)
            });
        }
        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_lowercase();
        let (text, truncated) = read_capped(resp, 512 * 1024).await;
        let mut content = if content_type.contains("text/html") {
            extract_readable_html(&text)
        } else if content_type.starts_with("text/") || content_type.is_empty() {
            text
        } else {
            return Err(format!("unsupported content type: {}", if content_type.is_empty() { "(none)" } else { &content_type }));
        };
        if truncated {
            content.push_str("\n[truncated]");
        }
        Ok::<String, String>(content)
    };
    let result = tokio::select! {
        _ = ctx.cancel.cancelled() => return err("cancelled"),
        r = tokio::time::timeout(Duration::from_secs(15), fetch_with_timeout) => match r {
            Ok(v) => v,
            Err(_) => Err("fetch failed: timed out after 15000ms".to_string()),
        }
    };
    match result {
        Ok(content) => {
            ctx.url_cache.insert(url_str.to_string(), content.clone());
            ok(content)
        }
        Err(e) => err(e),
    }
}

// ---------------------------------------------------------------------------
// Brain + task tools
// ---------------------------------------------------------------------------

async fn execute_task_note(state: &AppState, args: &Value, ctx: &ToolExecCtx) -> ToolResult {
    let Some(text) = str_arg(args, "text").map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return err("text is required");
    };
    {
        let Ok(conn) = state.db.lock() else { return err("db unavailable") };
        if let Err(e) = append_event(&conn, &ctx.task_id, "note", &json!({"text": text})) {
            return err(e.message);
        }
    }
    state
        .events
        .emit(OfficeEvent::new("task.event").room(ctx.room_id.clone()).task(ctx.task_id.clone()));
    ok("note recorded")
}

async fn execute_brain_write(state: &Arc<AppState>, args: &Value, ctx: &ToolExecCtx) -> ToolResult {
    let raw_type = str_arg(args, "type").map(|s| s.trim().to_lowercase()).unwrap_or_default();
    if !WRITABLE_TYPES.contains(&raw_type.as_str()) {
        return err(format!("type must be one of {}", WRITABLE_TYPES.join(", ")));
    }
    let Some(content) = str_arg(args, "content").filter(|s| !s.trim().is_empty()) else {
        return err("content is required");
    };
    let confidence = match args.get("confidence") {
        None | Some(Value::Null) => None,
        Some(Value::Number(n)) => {
            let Some(f) = n.as_f64().filter(|f| f.is_finite()) else {
                return err("confidence must be a number between 0 and 1");
            };
            Some(f)
        }
        Some(_) => return err("confidence must be a number between 0 and 1"),
    };
    let scope = match args.get("scope") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let low = s.trim().to_lowercase();
            if !SCOPES.contains(&low.as_str()) {
                return err(format!("scope must be one of {}", SCOPES.join(", ")));
            }
            Some(low)
        }
        Some(_) => return err(format!("scope must be one of {}", SCOPES.join(", "))),
    };
    let title = match args.get("title") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => return err("title must be a string"),
    };
    let links = match args.get("links") {
        None | Some(Value::Null) => None,
        Some(Value::Array(arr)) => {
            let mut out = Vec::new();
            for v in arr {
                let Some(s) = v.as_str() else { return err("links must be an array of note titles") };
                out.push(s.to_string());
            }
            Some(out)
        }
        Some(_) => return err("links must be an array of note titles"),
    };

    let prepared = {
        let Ok(conn) = state.db.lock() else { return err("db unavailable") };
        let Some(task) = get_task(&conn, &ctx.task_id).ok().flatten() else {
            return err(format!("task not found: {}", ctx.task_id));
        };
        let room = get_room(&conn, &task.room_id).ok().flatten();
        let agent = task
            .assigned_agent_id
            .as_deref()
            .and_then(|id| get_agent(&conn, id).ok().flatten());
        let settings = get_settings(&conn, &state.config);
        let vault = PathBuf::from(&settings.vault_path);
        if let Err(e) = std::fs::create_dir_all(&vault) {
            return err(e.to_string());
        }
        let actor = BrainActor {
            room: room.as_ref().map(|r| r.slug.clone()),
            agent: agent.as_ref().map(|a| a.name.clone()),
            task_id: Some(ctx.task_id.clone()),
            room_id: Some(task.room_id.clone()),
        };
        let result = create_brain_note(
            &conn,
            &vault,
            CreateBrainNoteInput {
                note_type: raw_type,
                content: content.to_string(),
                title,
                confidence,
                scope,
                links,
            },
            &actor,
        );
        let result = match result {
            Ok(r) => r,
            Err(e) => return err(e.message),
        };
        if result.related.is_empty() && result.title.is_empty() {
            return err("failed to file note");
        }
        crate::brain::emit_note_created(state, &actor, &result.path, &result.title);
        state.events.emit(
            OfficeEvent::new("note.deposited")
                .room(ctx.room_id.clone())
                .task(ctx.task_id.clone())
                .path(result.path.clone())
                .title(result.title.clone())
                .agent(ctx.agent_name.clone()),
        );
        let related = if result.related.is_empty() {
            String::new()
        } else {
            format!(
                " Related: {}",
                result.related.iter().map(|t| format!("[[{t}]]")).collect::<Vec<_>>().join(", ")
            )
        };
        format!("Filed \"{}\" at {}.{}", result.title, result.path, related)
    };
    crate::curator::trigger_auto_curate(state.clone());
    ok(prepared)
}

async fn execute_brain_read(state: &AppState, args: &Value, ctx: &ToolExecCtx) -> ToolResult {
    if let Some(id_arg) = args.get("id") {
        let Some(id) = id_arg.as_str().filter(|s| is_safe_vault_path(s)) else {
            return err(format!("invalid note id: {id_arg}"));
        };
        let res = {
            let Ok(conn) = state.db.lock() else { return err("db unavailable") };
            let settings = get_settings(&conn, &state.config);
            let vault = PathBuf::from(&settings.vault_path);
            if let Err(e) = sync_vault(&conn, &vault) {
                return err(e.message);
            }
            let path = normalize_vault_path(id);
            match get_note(&conn, &path) {
                Ok(Some(d)) => Ok(d),
                Ok(None) => Err(format!("note not found: {path}")),
                Err(e) => Err(e.message),
            }
        };
        return match res {
            Ok(detail) => {
                let n = detail.note;
                state.events.emit(
                    OfficeEvent::new("note.retrieved")
                        .room(ctx.room_id.clone())
                        .task(ctx.task_id.clone())
                        .path(n.path.clone())
                        .title(n.title.clone())
                        .agent(ctx.agent_name.clone()),
                );
                let mut lines: Vec<String> = Vec::new();
                lines.push(format!("# {}", n.title));
                lines.push(format!("Path: {}", n.path));
                lines.push(format!("Type: {} | Scope: {} | Confidence: {}", n.note_type, n.scope, n.confidence));
                if !n.tags.is_empty() {
                    lines.push(format!("Tags: {}", n.tags.iter().map(|t| format!("#{t}")).collect::<Vec<_>>().join(" ")));
                }
                lines.push(String::new());
                lines.push(n.body);
                let content = lines.into_iter().filter(|l| !l.is_empty()).collect::<Vec<_>>().join("\n");
                ok(content)
            }
            Err(e) => err(e),
        };
    }
    let Some(query) = str_arg(args, "query").map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return err("query or id is required");
    };
    let scope = match args.get("scope") {
        None | Some(Value::Null) => "all".to_string(),
        Some(Value::String(s)) => {
            let low = s.trim().to_lowercase();
            if !["all", "global", "room", "agent"].contains(&low.as_str()) {
                return err("scope must be one of all, global, room, agent");
            }
            low
        }
        Some(_) => return err("scope must be one of all, global, room, agent"),
    };
    let limit = int_arg(args, "limit").unwrap_or(5).clamp(1, 50);
    let notes = {
        let Ok(conn) = state.db.lock() else { return err("db unavailable") };
        let settings = get_settings(&conn, &state.config);
        let vault = PathBuf::from(&settings.vault_path);
        if let Err(e) = sync_vault(&conn, &vault) {
            return err(e.message);
        }
        let task = get_task(&conn, &ctx.task_id).ok().flatten();
        let room = task.as_ref().and_then(|t| get_room(&conn, &t.room_id).ok().flatten());
        let agent = task
            .as_ref()
            .and_then(|t| t.assigned_agent_id.clone())
            .and_then(|id| get_agent(&conn, &id).ok().flatten());
        match search_notes(
            &conn,
            query,
            SearchOpts {
                limit: Some(limit),
                scope,
                room: room.as_ref().map(|r| r.slug.clone()),
                agent: agent.as_ref().map(|a| a.name.clone()),
                ..Default::default()
            },
        ) {
            Ok(n) => Ok(n),
            Err(e) => Err(e.message),
        }
    };
    match notes {
        Err(e) => err(e),
        Ok(notes) if notes.is_empty() => ok("No matching notes found."),
        Ok(notes) => {
            if let Some(top) = notes.first() {
                state.events.emit(
                    OfficeEvent::new("note.retrieved")
                        .room(ctx.room_id.clone())
                        .task(ctx.task_id.clone())
                        .path(top.path.clone())
                        .title(top.title.clone())
                        .agent(ctx.agent_name.clone()),
                );
            }
            ok(notes
                .into_iter()
                .map(|n| {
                    format!(
                        "## {}\nPath: {} | type: {} | scope: {} | confidence: {}\n{}",
                        n.title, n.path, n.note_type, n.scope, n.confidence, n.excerpt
                    )
                })
                .collect::<Vec<_>>()
                .join("\n\n"))
        }
    }
}

/// Execute a builtin tool. `ask_user` is handled by the orchestrator (pauses the run).
pub async fn execute_builtin(
    state: &Arc<AppState>,
    tool_name: &str,
    args: &Value,
    ctx: &mut ToolExecCtx,
) -> ToolResult {
    let workspace = {
        let Ok(conn) = state.db.lock() else { return err("db unavailable") };
        get_settings(&conn, &state.config).workspace_path
    };
    match tool_name {
        "file_list" => execute_file_list(args, ctx, &workspace).await,
        "file_read" => execute_file_read(args, &workspace).await,
        "file_write" => execute_file_write(args, &workspace).await,
        "shell_run" => execute_shell_run(args, ctx, &workspace).await,
        "web_fetch" => execute_web_fetch(args, ctx, &state.http).await,
        "task_note" => execute_task_note(state, args, ctx).await,
        "brain_read" => execute_brain_read(state, args, ctx).await,
        "brain_write" => execute_brain_write(state, args, ctx).await,
        _ => err(format!("unknown tool: {tool_name}")),
    }
}

/// Build the tool execution context for a task/agent, loading its current room.
pub fn context_for_task(
    state: &AppState,
    task_id: &str,
    agent_id: &str,
    cancel: CancellationToken,
) -> Result<ToolExecCtx, AppError> {
    let conn = state.db.lock().map_err(|_| AppError::internal("db unavailable"))?;
    let task = get_task(&conn, task_id)?.ok_or_else(|| AppError::not_found("task not found"))?;
    let room = get_room(&conn, &task.room_id)?;
    let agent = get_agent(&conn, agent_id)?;
    Ok(ToolExecCtx {
        task_id: task_id.to_string(),
        agent_id: agent_id.to_string(),
        room_id: task.room_id.clone(),
        room_slug: room.as_ref().map(|r| r.slug.clone()),
        agent_name: agent.map(|a| a.name).unwrap_or_else(|| "Agent".into()),
        url_cache: HashMap::new(),
        cancel,
    })
}


