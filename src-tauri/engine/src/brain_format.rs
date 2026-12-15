use regex::Regex;
use std::collections::BTreeMap;

pub const NOTE_TYPES: [&str; 5] = ["fact", "correction", "procedure", "preference", "map"];
pub const WRITABLE_TYPES: [&str; 4] = ["fact", "correction", "procedure", "preference"];
pub const SCOPES: [&str; 3] = ["global", "room", "agent"];

pub fn normalize_type(v: Option<&str>) -> &'static str {
    match v.unwrap_or("").trim().to_ascii_lowercase().as_str() {
        "fact" => "fact",
        "correction" => "correction",
        "procedure" => "procedure",
        "preference" => "preference",
        "map" => "map",
        _ => "fact",
    }
}

pub fn normalize_scope(v: Option<&str>) -> &'static str {
    match v.unwrap_or("").trim().to_ascii_lowercase().as_str() {
        "global" => "global",
        "room" => "room",
        "agent" => "agent",
        _ => "global",
    }
}

pub fn note_region(note_type: &str) -> &'static str {
    match normalize_type(Some(note_type)) {
        "fact" => "frontal",
        "procedure" => "parietal",
        "preference" => "temporal",
        "correction" => "occipital",
        "map" => "cerebellum",
        _ => "frontal",
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum FmValue {
    Str(String),
    List(Vec<String>),
}

impl FmValue {
    pub fn scalar(&self) -> Option<&str> {
        match self {
            FmValue::Str(s) => {
                let t = s.trim();
                if t.is_empty() {
                    None
                } else {
                    Some(t)
                }
            }
            FmValue::List(v) => v.first().map(|s| s.trim()).filter(|s| !s.is_empty()),
        }
    }
}

pub type Frontmatter = BTreeMap<String, FmValue>;

pub fn normalize_newlines(s: &str) -> String {
    s.replace("\r\n", "\n").replace('\r', "\n")
}

/// Split a markdown document into its raw frontmatter block (including both
/// delimiter lines and trailing newline) and the body.
pub fn split_frontmatter_raw(source: &str) -> (Option<String>, String) {
    let s = source.strip_prefix('\u{feff}').unwrap_or(source);
    let first_nl = match s.find('\n') {
        Some(i) => i,
        None => return (None, source.to_string()),
    };
    let first_line = &s[..first_nl];
    let first_clean = first_line.strip_suffix('\r').unwrap_or(first_line);
    let open_ok = first_clean.starts_with("---")
        && first_clean[3..].chars().all(|c| c == ' ' || c == '\t');
    if !open_ok {
        return (None, source.to_string());
    }
    let mut pos = first_nl + 1;
    while pos <= s.len() {
        let nl = s[pos..].find('\n').map(|i| pos + i);
        let line_end = nl.unwrap_or(s.len());
        let line = &s[pos..line_end];
        let clean = line.strip_suffix('\r').unwrap_or(line);
        let close = clean.starts_with("---") && clean[3..].chars().all(|c| c == ' ' || c == '\t');
        if close {
            let after = nl.map(|i| i + 1).unwrap_or(s.len());
            return (Some(s[..after].to_string()), s[after..].to_string());
        }
        match nl {
            Some(i) => pos = i + 1,
            None => break,
        }
    }
    (None, source.to_string())
}

fn unquote(v: &str) -> String {
    let t = v.trim();
    if t.len() >= 2 {
        let bytes = t.as_bytes();
        if (bytes[0] == b'"' && bytes[t.len() - 1] == b'"')
            || (bytes[0] == b'\'' && bytes[t.len() - 1] == b'\'')
        {
            return t[1..t.len() - 1].to_string();
        }
    }
    t.to_string()
}

fn parse_inline_list(v: &str) -> Vec<String> {
    let inner = v.trim();
    let inner = inner
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(inner)
        .trim();
    if inner.is_empty() {
        return Vec::new();
    }
    inner
        .split(',')
        .map(unquote)
        .filter(|p| !p.is_empty())
        .collect()
}

fn parse_frontmatter_block(raw: &str) -> Frontmatter {
    let norm = normalize_newlines(raw);
    let lines: Vec<&str> = norm.split('\n').collect();
    let mut close_idx = lines.len().saturating_sub(1);
    while close_idx > 0 {
        let l = lines[close_idx].trim_end_matches('\r');
        if l.starts_with("---") && l[3..].chars().all(|c| c == ' ' || c == '\t') {
            break;
        }
        close_idx -= 1;
    }
    let content = if close_idx > 1 { &lines[1..close_idx] } else { &[] };
    let mut fm: Frontmatter = BTreeMap::new();
    let mut list_key: Option<String> = None;
    let item_re = Regex::new(r"^\s*-\s+(.*)$").unwrap();
    let pair_re = Regex::new(r"^([A-Za-z0-9_-]+)\s*:\s*(.*)$").unwrap();
    for raw_line in content {
        let line = raw_line.trim_end_matches('\r');
        if let Some(key) = list_key.clone() {
            if let Some(caps) = item_re.captures(line) {
                let val = unquote(&caps[1]);
                if !val.is_empty() {
                    if let Some(FmValue::List(list)) = fm.get_mut(&key) {
                        list.push(val);
                    }
                }
                continue;
            }
            if line.trim().is_empty() {
                continue;
            }
            list_key = None;
        }
        let Some(caps) = pair_re.captures(line) else { continue };
        let key = caps[1].to_string();
        let raw_val = caps[2].trim();
        if raw_val.is_empty() {
            fm.insert(key.clone(), FmValue::List(Vec::new()));
            list_key = Some(key);
        } else if raw_val.starts_with('[') && raw_val.ends_with(']') {
            fm.insert(key, FmValue::List(parse_inline_list(raw_val)));
        } else {
            fm.insert(key, FmValue::Str(unquote(raw_val)));
        }
    }
    fm
}

pub fn parse_frontmatter(source: &str) -> (Frontmatter, String) {
    let (raw, body) = split_frontmatter_raw(source);
    let Some(raw) = raw else {
        return (Frontmatter::new(), normalize_newlines(source));
    };
    let fm = parse_frontmatter_block(&raw);
    let body = normalize_newlines(&body)
        .trim_start_matches('\n')
        .to_string();
    (fm, body)
}

pub fn serialize_frontmatter(fields: &[(&str, Option<String>)]) -> String {
    let mut lines = vec!["---".to_string()];
    for (key, value) in fields {
        if let Some(v) = value {
            lines.push(format!("{key}: {v}"));
        }
    }
    lines.push("---".to_string());
    lines.join("\n") + "\n"
}

/// Replace only the body, preserving the raw frontmatter block verbatim.
pub fn replace_note_body(source: &str, body: &str) -> String {
    let (raw, _) = split_frontmatter_raw(source);
    let new_body = normalize_newlines(body).trim_end().to_string();
    let out = if new_body.is_empty() {
        String::new()
    } else {
        format!("{new_body}\n")
    };
    let Some(raw) = raw else { return out };
    let separator = if raw.ends_with('\n') { "\n" } else { "\r\n" };
    if out.is_empty() {
        raw
    } else {
        format!("{raw}{separator}{out}")
    }
}

fn for_each_outside_code_fence<F: FnMut(&str)>(body: &str, mut f: F) {
    let norm = normalize_newlines(body);
    let fence_re = Regex::new(r"^\s*(```+|~~~+)").unwrap();
    let mut in_fence = false;
    let mut marker = '\0';
    // lines borrow from `norm` for the duration of the call
    for line in norm.split('\n') {
        if let Some(caps) = fence_re.captures(line) {
            let m = caps[1].chars().next().unwrap_or('`');
            if !in_fence {
                in_fence = true;
                marker = m;
            } else if m == marker {
                in_fence = false;
                marker = '\0';
            }
            continue;
        }
        if !in_fence {
            f(line);
        }
    }
}

/// Unique wikilink targets in first-seen order; alias/heading stripped; code fences ignored.
pub fn extract_wikilinks(body: &str) -> Vec<String> {
    let norm = normalize_newlines(body);
    let mut out: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let re = Regex::new(r"\[\[([^\[\]]+?)\]\]").unwrap();
    for_each_outside_code_fence(&norm, |line| {
        for caps in re.captures_iter(line) {
            let raw = &caps[1];
            let target = raw
                .split('|')
                .next()
                .unwrap_or("")
                .split('#')
                .next()
                .unwrap_or("")
                .trim();
            if target.is_empty() || seen.contains(target) {
                continue;
            }
            seen.insert(target.to_string());
            out.push(target.to_string());
        }
    });
    out
}

/// Inline #tags (outside code fences/inline code) followed by frontmatter tags; lower-cased, unique.
pub fn extract_tags(body: &str, fm_tags: &[String]) -> Vec<String> {
    let norm = normalize_newlines(body);
    let mut out: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut add = |raw: &str| {
        let t = raw.trim_start_matches('#').trim().to_lowercase();
        if t.is_empty() || !seen.insert(t.clone()) {
            return;
        }
        out.push(t);
    };
    let code_re = Regex::new(r"`[^`]*`").unwrap();
    let tag_re = Regex::new(r"(^|[\s(,;])#([\p{L}_][\p{L}\p{N}_/-]*)").unwrap();
    for_each_outside_code_fence(&norm, |line| {
        let cleaned = code_re.replace_all(line, " ");
        for caps in tag_re.captures_iter(&cleaned) {
            add(&caps[2]);
        }
    });
    for t in fm_tags {
        add(t);
    }
    out
}

/// First meaningful content line with common Markdown markers stripped; max 80 chars.
pub fn title_from_content(content: &str) -> String {
    let norm = normalize_newlines(content);
    let heading_re = Regex::new(r"^#{1,6}\s+").unwrap();
    let quote_re = Regex::new(r"^>\s+").unwrap();
    let list_re = Regex::new(r"^([-*+]|\d+[.)])\s+").unwrap();
    let mdlink_re = Regex::new(r"\[([^\]]*)\]\([^)]*\)").unwrap();
    let ws_re = Regex::new(r"\s+").unwrap();
    for raw_line in norm.split('\n') {
        let mut s = raw_line.trim().to_string();
        if s.is_empty() {
            continue;
        }
        s = heading_re.replace(&s, "").to_string();
        s = quote_re.replace(&s, "").to_string();
        s = list_re.replace(&s, "").to_string();
        s = s.replace(['*', '`'], "");
        s = s.trim_matches('_').to_string();
        s = mdlink_re.replace_all(&s, "$1").to_string();
        s = ws_re.replace_all(&s, " ").trim().to_string();
        if s.is_empty() {
            continue;
        }
        let truncated: String = s.chars().take(80).collect();
        let trimmed = truncated.trim().to_string();
        return if trimmed.is_empty() { "Untitled note".to_string() } else { trimmed };
    }
    "Untitled note".to_string()
}

/// Windows-safe note title/filename base (no extension).
pub fn sanitize_note_filename(title: &str) -> String {
    let mut s = String::new();
    for c in title.chars() {
        if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
            s.push(' ');
        } else {
            s.push(c);
        }
    }
    let ws_re = Regex::new(r"\s+").unwrap();
    s = ws_re.replace_all(&s, " ").to_string();
    s = s.trim_matches(|c| c == '.' || c == ' ').to_string();
    let chars: Vec<char> = s.chars().collect();
    if chars.len() > 80 {
        s = chars[..80].iter().collect();
    }
    s = s.trim_matches(|c| c == '.' || c == ' ').to_string();
    if s.is_empty() {
        return "Untitled note".to_string();
    }
    let lower = s.to_lowercase();
    let base = lower.split('.').next().unwrap_or("");
    let reserved = matches!(base, "con" | "prn" | "aux" | "nul" | "com1" | "com2" | "com3" | "com4" | "com5" | "com6" | "com7" | "com8" | "com9" | "lpt1" | "lpt2" | "lpt3" | "lpt4" | "lpt5" | "lpt6" | "lpt7" | "lpt8" | "lpt9");
    if reserved {
        s.push('_');
    }
    s
}

pub fn normalize_vault_path(rel: &str) -> String {
    let mut s = rel.replace('\\', "/");
    while let Some(rest) = s.strip_prefix("./") {
        s = rest.to_string();
    }
    s
}

/// Safe vault-relative .md path (normalized forward slashes): no escapes, abs, dot dirs, colons.
pub fn is_safe_vault_path(rel: &str) -> bool {
    if rel.is_empty() || rel.chars().any(|c| c.is_control()) {
        return false;
    }
    if rel.starts_with('/') || rel.starts_with('\\') {
        return false;
    }
    let bytes = rel.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    let p = normalize_vault_path(rel);
    if p.contains('\\') || !p.to_lowercase().ends_with(".md") {
        return false;
    }
    for seg in p.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return false;
        }
        if seg.starts_with('.') || seg.contains(':') {
            return false;
        }
    }
    true
}

/// Vault-relative path for a new note created by an agent.
pub fn vault_relative_path(
    scope: &str,
    room: Option<&str>,
    agent: Option<&str>,
    title: &str,
) -> Result<String, String> {
    let file = format!("{}.md", sanitize_note_filename(title));
    match scope {
        "room" => {
            let room = room.map(|s| s.trim()).filter(|s| !s.is_empty());
            let Some(room) = room else {
                return Err("room is required for room-scoped notes".into());
            };
            Ok(format!("rooms/{}/{}", sanitize_note_filename(room), file))
        }
        "agent" => {
            let agent = agent.map(|s| s.trim()).filter(|s| !s.is_empty());
            let Some(agent) = agent else {
                return Err("agent is required for agent-scoped notes".into());
            };
            Ok(format!("agents/{}/{}", sanitize_note_filename(agent), file))
        }
        _ => Ok(format!("global/{file}")),
    }
}
