use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use chrono::{DateTime, Utc};
use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::brain_format::*;
use crate::config::EngineConfig;
use crate::error::{AppError, AppResult};
use crate::events::{now_iso, OfficeEvent};
use crate::settings::get_settings;
use crate::state::AppState;

const MAX_NOTE_BYTES: u64 = 1_000_000;
const CANDIDATE_LIMIT: i64 = 200;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrainNoteRow {
    pub path: String,
    pub title: String,
    #[serde(rename = "type")]
    pub note_type: String,
    pub scope: String,
    pub room: Option<String>,
    pub agent: Option<String>,
    pub confidence: f64,
    pub source_task: Option<String>,
    pub status: String,
    pub created: String,
    pub updated_at: String,
    pub hash: String,
    pub tags: Vec<String>,
    pub body: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrainNoteSummary {
    pub path: String,
    pub title: String,
    #[serde(rename = "type")]
    pub note_type: String,
    pub scope: String,
    pub room: Option<String>,
    pub agent: Option<String>,
    pub confidence: f64,
    pub source_task: Option<String>,
    pub status: String,
    pub tags: Vec<String>,
    pub created: String,
    pub updated_at: String,
    pub degree: i64,
    pub excerpt: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrainGraphNode {
    pub path: String,
    pub title: String,
    #[serde(rename = "type")]
    pub note_type: String,
    pub scope: String,
    pub room: Option<String>,
    pub agent: Option<String>,
    pub confidence: f64,
    pub status: String,
    pub tags: Vec<String>,
    pub created: String,
    pub updated_at: String,
    pub degree: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BrainEdge {
    pub source: String,
    pub target: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BrainGraph {
    pub nodes: Vec<BrainGraphNode>,
    pub edges: Vec<BrainEdge>,
    pub counts: BTreeMap<String, i64>,
    pub totals: GraphTotals,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GraphTotals {
    pub notes: i64,
    pub links: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OutgoingLink {
    pub title: String,
    pub path: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Backlink {
    pub path: String,
    pub title: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BrainNoteDetail {
    pub note: BrainNoteRow,
    pub outgoing: Vec<OutgoingLink>,
    pub backlinks: Vec<Backlink>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SyncResult {
    pub notes: i64,
    pub links: i64,
    pub changed: i64,
}

#[derive(Clone, Debug, Default)]
pub struct SearchOpts {
    pub limit: Option<i64>,
    pub scope: String, // all | ambient | global | room | agent
    pub room: Option<String>,
    pub agent: Option<String>,
    pub type_filter: Option<String>,
    pub room_filter: Option<String>,
    pub tag: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct ListNotesFilter {
    pub type_filter: Option<String>,
    pub room_filter: Option<String>,
    pub tag: Option<String>,
    pub limit: Option<i64>,
}

fn parse_tags(raw: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(raw).unwrap_or_default()
}

fn note_from_row(r: &Row<'_>) -> rusqlite::Result<BrainNoteRow> {
    let tags_raw: String = r.get("tags")?;
    let type_raw: String = r.get("type")?;
    let scope_raw: String = r.get("scope")?;
    let confidence: f64 = r.get("confidence")?;
    Ok(BrainNoteRow {
        path: r.get("path")?,
        title: r.get("title")?,
        note_type: normalize_type(Some(&type_raw)).to_string(),
        scope: normalize_scope(Some(&scope_raw)).to_string(),
        room: r.get("room")?,
        agent: r.get("agent")?,
        confidence,
        source_task: r.get("source_task")?,
        status: r.get("status")?,
        created: r.get("created")?,
        updated_at: r.get("updated_at")?,
        hash: r.get("hash")?,
        tags: parse_tags(&tags_raw),
        body: r.get("body")?,
    })
}

pub fn fts_tokens(query: &str) -> Vec<String> {
    let re = Regex::new(r"[\p{L}\p{N}_]+").unwrap();
    let lower = query.to_lowercase();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for m in re.find_iter(&lower) {
        let tok = m.as_str().to_string();
        if tok.is_empty() || !seen.insert(tok.clone()) {
            continue;
        }
        out.push(tok);
        if out.len() >= 16 {
            break;
        }
    }
    out
}

/// Generated Related-link tails are navigation, not searchable note prose.
pub fn strip_related_tail(body: &str) -> String {
    let mut lines: Vec<&str> = body.split('\n').collect();
    while let Some(last) = lines.last() {
        if last.trim().starts_with("Related:") || last.trim().starts_with("Related: ") {
            lines.pop();
        } else {
            break;
        }
    }
    lines.join("\n").trim_end().to_string()
}

pub fn make_excerpt(body: &str, terms: &[String], max_len: usize) -> String {
    let clean = strip_related_tail(body)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let chars: Vec<char> = clean.chars().collect();
    if chars.len() <= max_len {
        return clean;
    }
    let lower = clean.to_lowercase();
    let mut idx: Option<usize> = None;
    for term in terms {
        if term.is_empty() {
            continue;
        }
        if let Some(byte_i) = lower.find(&term.to_lowercase()) {
            let char_i = lower[..byte_i].chars().count();
            if idx.map(|cur| char_i < cur).unwrap_or(true) {
                idx = Some(char_i);
            }
        }
    }
    let Some(idx) = idx else {
        let take = max_len.saturating_sub(1);
        let mut s: String = chars.iter().take(take).collect();
        s = s.trim_end().to_string();
        s.push('…');
        return s;
    };
    let mut start = idx.saturating_sub((max_len as f64 * 0.4) as usize);
    let mut end = (start + max_len).min(chars.len());
    if end - start < max_len {
        start = end.saturating_sub(max_len);
    }
    end = end.min(chars.len());
    let prefix = if start > 0 { "…" } else { "" };
    let suffix = if end < chars.len() { "…" } else { "" };
    let middle: String = chars[start..end].iter().collect();
    format!("{prefix}{}{suffix}", middle.trim())
}

fn recency_factor(created: &str, now_ms: i64) -> f64 {
    let t = parse_iso_ms(created);
    let Some(t) = t else { return 0.5 };
    let age_days = ((now_ms - t) as f64 / 86_400_000.0).max(0.0);
    0.5 + 0.5 * (-age_days / 60.0).exp()
}

fn parse_iso_ms(s: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(s).ok().map(|d| d.timestamp_millis()).or_else(|| {
        chrono::NaiveDate::parse_from_str(s.get(..10).unwrap_or(s), "%Y-%m-%d")
            .ok()
            .and_then(|d| d.and_hms_opt(0, 0, 0))
            .map(|dt| dt.and_utc().timestamp_millis())
    })
}

fn walk_vault(dir: &Path, rel_base: &str, out: &mut Vec<String>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let rel = if rel_base.is_empty() {
            name.clone()
        } else {
            format!("{rel_base}/{name}")
        };
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            if name.starts_with('.') || name == "_archive" {
                continue;
            }
            walk_vault(&entry.path(), &rel, out);
        } else if ft.is_file() && name.to_lowercase().ends_with(".md") {
            out.push(rel);
        }
    }
}

fn compute_degrees(conn: &Connection) -> AppResult<HashMap<String, i64>> {
    let mut stmt = conn.prepare("SELECT from_path, to_path FROM brain_links WHERE to_path IS NOT NULL")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    let mut out_map: HashMap<String, HashSet<String>> = HashMap::new();
    let mut in_map: HashMap<String, HashSet<String>> = HashMap::new();
    for row in rows {
        let (from, to) = row?;
        if from == to {
            continue;
        }
        out_map.entry(from.clone()).or_default().insert(to.clone());
        in_map.entry(to).or_default().insert(from);
    }
    let mut all: HashSet<String> = HashSet::new();
    all.extend(out_map.keys().cloned());
    all.extend(in_map.keys().cloned());
    let mut out = HashMap::new();
    for p in all {
        let deg = out_map.get(&p).map(|s| s.len()).unwrap_or(0) as i64
            + in_map.get(&p).map(|s| s.len()).unwrap_or(0) as i64;
        out.insert(p, deg);
    }
    Ok(out)
}

fn mtime_iso(meta: &std::fs::Metadata) -> String {
    meta.modified()
        .ok()
        .map(|t| DateTime::<Utc>::from(t).to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_else(now_iso)
}

/// Incrementally sync the SQLite index from the Markdown vault.
pub fn sync_vault(conn: &Connection, vault_path: &Path) -> AppResult<SyncResult> {
    let mut changed: i64 = 0;
    let mut notes: i64 = 0;
    let mut links: i64 = 0;
    let tx = conn.unchecked_transaction()?;
    let mut files: Vec<String> = Vec::new();
    if vault_path.exists() {
        walk_vault(vault_path, "", &mut files);
    }
    files.sort();

    let mut existing: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = tx.prepare("SELECT path, hash FROM brain_notes")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        for row in rows {
            let (p, h) = row?;
            existing.insert(p, h);
        }
    }
    let mut active_paths: HashSet<String> = HashSet::new();

    for rel in &files {
        let abs = vault_path.join(rel);
        let Ok(meta) = std::fs::metadata(&abs) else { continue };
        if !meta.is_file() || meta.len() > MAX_NOTE_BYTES {
            continue;
        }
        let Ok(content) = std::fs::read_to_string(&abs) else { continue };
        let hash = format!("{:x}", Sha256::digest(content.as_bytes()));
        if existing.get(rel).map(|h| h == &hash).unwrap_or(false) {
            active_paths.insert(rel.clone());
            notes += 1;
            continue;
        }
        let (fm, body) = parse_frontmatter(&content);
        let status_raw = fm
            .get("status")
            .and_then(|v| v.scalar())
            .unwrap_or("active")
            .to_lowercase();
        if status_raw != "active" {
            continue;
        }
        let title = Path::new(rel)
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| rel.clone());
        let note_type = normalize_type(fm.get("type").and_then(|v| v.scalar())).to_string();
        let scope = normalize_scope(fm.get("scope").and_then(|v| v.scalar())).to_string();
        let room = fm.get("room").and_then(|v| v.scalar()).map(|s| s.to_string());
        let agent = fm.get("agent").and_then(|v| v.scalar()).map(|s| s.to_string());
        let confidence = fm
            .get("confidence")
            .and_then(|v| v.scalar())
            .and_then(|s| s.parse::<f64>().ok())
            .filter(|n| n.is_finite())
            .map(|n| n.clamp(0.0, 1.0))
            .unwrap_or(0.5);
        let created = fm
            .get("created")
            .and_then(|v| v.scalar())
            .filter(|s| parse_iso_ms(s).is_some())
            .map(|s| s.to_string())
            .unwrap_or_else(|| mtime_iso(&meta));
        let source_task = fm.get("source_task").and_then(|v| v.scalar()).map(|s| s.to_string());
        let fm_tags: Vec<String> = match fm.get("tags") {
            Some(FmValue::List(list)) => list.clone(),
            Some(FmValue::Str(s)) if !s.trim().is_empty() => vec![s.clone()],
            _ => Vec::new(),
        };
        let tags = extract_tags(&body, &fm_tags);
        let stored_body = body.trim_end().to_string();
        let updated_at = mtime_iso(&meta);

        tx.execute(
            r#"INSERT INTO brain_notes(path, title, type, scope, room, agent, confidence, source_task, status, created, updated_at, hash, tags, body)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(path) DO UPDATE SET
               title = excluded.title, type = excluded.type, scope = excluded.scope,
               room = excluded.room, agent = excluded.agent, confidence = excluded.confidence,
               source_task = excluded.source_task, status = excluded.status, created = excluded.created,
               updated_at = excluded.updated_at, hash = excluded.hash, tags = excluded.tags, body = excluded.body"#,
            params![
                rel,
                title,
                note_type,
                scope,
                room,
                agent,
                confidence,
                source_task,
                "active",
                created,
                updated_at,
                hash,
                serde_json::to_string(&tags)?,
                stored_body
            ],
        )?;
        tx.execute("DELETE FROM brain_fts WHERE path = ?", params![rel])?;
        tx.execute(
            "INSERT INTO brain_fts(path, title, body, tags) VALUES (?, ?, ?, ?)",
            params![rel, title, strip_related_tail(&stored_body), tags.join(" ")],
        )?;
        active_paths.insert(rel.clone());
        notes += 1;
        changed += 1;
    }

    for old_path in existing.keys() {
        if active_paths.contains(old_path) {
            continue;
        }
        tx.execute("DELETE FROM brain_fts WHERE path = ?", params![old_path])?;
        tx.execute("DELETE FROM brain_notes WHERE path = ?", params![old_path])?;
        changed += 1;
    }

    // Rebuild links from scratch so renames/deletes re-resolve cleanly.
    tx.execute("DELETE FROM brain_links", [])?;
    let link_rows: Vec<(String, String, String)> = {
        let mut stmt = tx.prepare("SELECT path, title, body FROM brain_notes ORDER BY path")?;
        let mapped = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        mapped.collect::<Result<Vec<_>, _>>()?
    };
    let mut by_title: HashMap<String, String> = HashMap::new();
    for (path, title, _) in &link_rows {
        by_title.insert(title.to_lowercase(), path.clone());
    }
    for (path, _title, body) in &link_rows {
        for target in extract_wikilinks(body) {
            let to_path = by_title.get(&target.to_lowercase()).cloned();
            tx.execute(
                "INSERT OR IGNORE INTO brain_links(from_path, to_title, to_path) VALUES (?, ?, ?)",
                params![path, target, to_path],
            )?;
            links += 1;
        }
    }
    tx.commit()?;
    Ok(SyncResult { notes, links, changed })
}

pub fn reindex_vault(conn: &Connection, vault_path: &Path) -> AppResult<SyncResult> {
    conn.execute("DELETE FROM brain_links", [])?;
    conn.execute("DELETE FROM brain_fts", [])?;
    conn.execute("DELETE FROM brain_notes", [])?;
    sync_vault(conn, vault_path)
}

fn row_to_summary(r: &BrainNoteRow, degree: i64, excerpt: String) -> BrainNoteSummary {
    BrainNoteSummary {
        path: r.path.clone(),
        title: r.title.clone(),
        note_type: r.note_type.clone(),
        scope: r.scope.clone(),
        room: r.room.clone(),
        agent: r.agent.clone(),
        confidence: r.confidence,
        source_task: r.source_task.clone(),
        status: r.status.clone(),
        tags: r.tags.clone(),
        created: r.created.clone(),
        updated_at: r.updated_at.clone(),
        degree,
        excerpt,
    }
}

pub fn search_notes(conn: &Connection, query: &str, opts: SearchOpts) -> AppResult<Vec<BrainNoteSummary>> {
    let tokens = fts_tokens(query);
    if tokens.is_empty() {
        return Ok(Vec::new());
    }
    let limit = opts.limit.unwrap_or(10).clamp(1, 200);
    let scope = if opts.scope.is_empty() { "all" } else { opts.scope.as_str() };
    let room = opts.room.as_ref().map(|s| s.to_lowercase());
    let agent = opts.agent.as_ref().map(|s| s.to_lowercase());
    let type_filter = opts.type_filter.as_ref().map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty());
    let room_filter = opts.room_filter.as_ref().map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty());
    let tag_filter = opts.tag.as_ref().map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty());

    let match_query = tokens
        .iter()
        .map(|t| format!("\"{t}\""))
        .collect::<Vec<_>>()
        .join(" OR ");
    let sql = format!(
        "SELECT n.*, bm25(brain_fts, 0.0, 5.0, 1.0, 3.0) AS rank
         FROM brain_fts JOIN brain_notes n ON n.path = brain_fts.path
         WHERE brain_fts MATCH ? AND n.status = 'active'
         ORDER BY rank LIMIT {CANDIDATE_LIMIT}"
    );
    let mut stmt = match conn.prepare(&sql) {
        Ok(s) => s,
        Err(_) => return Ok(Vec::new()),
    };
    let mapped = stmt.query_map(params![match_query], |r| {
        let note = note_from_row(r)?;
        let rank: f64 = r.get("rank")?;
        Ok((note, rank))
    });
    let Ok(rows) = mapped else { return Ok(Vec::new()) };
    let mut filtered: Vec<(BrainNoteRow, f64)> = Vec::new();
    for row in rows.flatten() {
        let (r, rank) = row;
        let r_scope = normalize_scope(Some(&r.scope));
        let room_matches = room.as_ref().map(|rm| r.room.as_ref().map(|x| x.to_lowercase() == *rm).unwrap_or(false)).unwrap_or(false);
        let agent_matches = agent.as_ref().map(|am| r.agent.as_ref().map(|x| x.to_lowercase() == *am).unwrap_or(false)).unwrap_or(false);
        match scope {
            "global" => {
                if r_scope != "global" {
                    continue;
                }
            }
            "room" => {
                if r_scope != "room" || !room_matches {
                    continue;
                }
            }
            "agent" => {
                if r_scope != "agent" || !agent_matches {
                    continue;
                }
            }
            "ambient" => {
                let is_global = r_scope == "global";
                let is_room = r_scope == "room" && room_matches;
                let is_agent = r_scope == "agent" && agent_matches;
                if !is_global && !is_room && !is_agent {
                    continue;
                }
            }
            _ => {}
        }
        if let Some(tf) = &type_filter {
            if normalize_type(Some(&r.note_type)) != tf {
                continue;
            }
        }
        if let Some(rf) = &room_filter {
            if r.room.as_ref().map(|x| x.to_lowercase()) != Some(rf.clone()) {
                continue;
            }
        }
        if let Some(tg) = &tag_filter {
            if !r.tags.iter().any(|t| t == tg) {
                continue;
            }
        }
        filtered.push((r, rank));
    }
    let now = Utc::now().timestamp_millis();
    let mut scored: Vec<(BrainNoteRow, f64)> = filtered
        .into_iter()
        .map(|(r, rank)| {
            let rel = (-rank).max(1e-6);
            let score = rel * r.confidence * recency_factor(&r.created, now);
            (r, score)
        })
        .collect();
    scored.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.0.title.to_lowercase().cmp(&b.0.title.to_lowercase()))
    });
    let degrees = compute_degrees(conn)?;
    Ok(scored
        .into_iter()
        .take(limit as usize)
        .map(|(r, _)| {
            let degree = degrees.get(&r.path).copied().unwrap_or(0);
            let excerpt = make_excerpt(&r.body, &tokens, 220);
            row_to_summary(&r, degree, excerpt)
        })
        .collect())
}

pub fn list_notes(conn: &Connection, filter: ListNotesFilter) -> AppResult<Vec<BrainNoteSummary>> {
    let limit = filter.limit.unwrap_or(100).clamp(1, 1000);
    let type_filter = filter.type_filter.as_ref().map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty());
    let room_filter = filter.room_filter.as_ref().map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty());
    let tag_filter = filter.tag.as_ref().map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty());
    let mut stmt = conn.prepare("SELECT * FROM brain_notes WHERE status = 'active' ORDER BY updated_at DESC, title ASC")?;
    let rows = stmt
        .query_map([], note_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    let degrees = compute_degrees(conn)?;
    let mut out = Vec::new();
    for r in rows {
        if let Some(tf) = &type_filter {
            if normalize_type(Some(&r.note_type)) != tf {
                continue;
            }
        }
        if let Some(rf) = &room_filter {
            if r.room.as_ref().map(|x| x.to_lowercase()) != Some(rf.clone()) {
                continue;
            }
        }
        if let Some(tg) = &tag_filter {
            if !r.tags.iter().any(|t| t == tg) {
                continue;
            }
        }
        let deg = degrees.get(&r.path).copied().unwrap_or(0);
        let excerpt = make_excerpt(&r.body, &[], 180);
        out.push(row_to_summary(&r, deg, excerpt));
        if out.len() as i64 >= limit {
            break;
        }
    }
    Ok(out)
}

pub fn get_note(conn: &Connection, path: &str) -> AppResult<Option<BrainNoteDetail>> {
    let row = conn
        .query_row("SELECT * FROM brain_notes WHERE path = ?", params![path], note_from_row)
        .optional()?;
    let Some(row) = row else { return Ok(None) };
    let mut stmt = conn.prepare("SELECT to_title, to_path FROM brain_links WHERE from_path = ? ORDER BY rowid")?;
    let outgoing = stmt
        .query_map(params![path], |r| {
            Ok(OutgoingLink {
                title: r.get(0)?,
                path: r.get(1)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut bstmt = conn.prepare(
        r#"SELECT DISTINCT n.path AS path, n.title AS title
         FROM brain_links l JOIN brain_notes n ON n.path = l.from_path
         WHERE l.to_path = ? AND l.from_path != ?
         ORDER BY n.title"#,
    )?;
    let backlinks = bstmt
        .query_map(params![path, path], |r| {
            Ok(Backlink {
                path: r.get(0)?,
                title: r.get(1)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Some(BrainNoteDetail {
        note: row,
        outgoing,
        backlinks,
    }))
}

pub fn get_graph(conn: &Connection) -> AppResult<BrainGraph> {
    let mut stmt = conn.prepare("SELECT * FROM brain_notes WHERE status = 'active' ORDER BY title, path")?;
    let rows = stmt
        .query_map([], note_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    let degrees = compute_degrees(conn)?;
    let nodes: Vec<BrainGraphNode> = rows
        .iter()
        .map(|r| BrainGraphNode {
            path: r.path.clone(),
            title: r.title.clone(),
            note_type: r.note_type.clone(),
            scope: r.scope.clone(),
            room: r.room.clone(),
            agent: r.agent.clone(),
            confidence: r.confidence,
            status: r.status.clone(),
            tags: r.tags.clone(),
            created: r.created.clone(),
            updated_at: r.updated_at.clone(),
            degree: degrees.get(&r.path).copied().unwrap_or(0),
        })
        .collect();
    let node_paths: HashSet<&String> = rows.iter().map(|r| &r.path).collect();
    let mut lstmt = conn.prepare("SELECT from_path, to_path FROM brain_links WHERE to_path IS NOT NULL ORDER BY from_path, to_path")?;
    let link_rows = lstmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    let mut seen = HashSet::new();
    let mut edges = Vec::new();
    for row in link_rows {
        let (from, to) = row?;
        if from == to || !node_paths.contains(&from) || !node_paths.contains(&to) {
            continue;
        }
        if seen.insert((from.clone(), to.clone())) {
            edges.push(BrainEdge { source: from, target: to });
        }
    }
    let mut counts: BTreeMap<String, i64> = BTreeMap::new();
    for region in ["frontal", "parietal", "temporal", "occipital", "cerebellum"] {
        counts.insert(region.to_string(), 0);
    }
    for r in &rows {
        *counts.entry(note_region(&r.note_type).to_string()).or_insert(0) += 1;
    }
    Ok(BrainGraph {
        totals: GraphTotals {
            notes: nodes.len() as i64,
            links: edges.len() as i64,
        },
        nodes,
        edges,
        counts,
    })
}

/// Case-insensitive lookup of active note titles -> paths.
pub fn active_title_index(conn: &Connection) -> AppResult<BTreeMap<String, String>> {
    let mut stmt = conn.prepare("SELECT title, path FROM brain_notes WHERE status = 'active' ORDER BY path")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    let mut out = BTreeMap::new();
    for row in rows {
        let (t, p) = row?;
        out.entry(t.to_lowercase()).or_insert(p);
    }
    Ok(out)
}

pub fn active_title_records(conn: &Connection) -> AppResult<Vec<(String, String)>> {
    let mut stmt = conn.prepare("SELECT title, path FROM brain_notes WHERE status = 'active' ORDER BY path")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

pub fn active_notes_full(conn: &Connection) -> AppResult<Vec<BrainNoteRow>> {
    let mut stmt = conn.prepare("SELECT * FROM brain_notes WHERE status = 'active' ORDER BY path")?;
    let rows = stmt.query_map([], note_from_row)?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

// ---------------------------------------------------------------------------
// Vault path safety + filesystem writes
// ---------------------------------------------------------------------------

/// Real path of `p`, tolerating missing trailing segments (resolves nearest existing ancestor).
pub fn real_path_of_possibly_missing(p: &Path) -> PathBuf {
    let abs = if p.is_absolute() {
        p.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")).join(p)
    };
    let mut missing: Vec<std::ffi::OsString> = Vec::new();
    let mut cur = abs.clone();
    while !cur.exists() {
        let Some(parent) = cur.parent() else { break };
        if parent == cur {
            return abs;
        }
        if let Some(name) = cur.file_name() {
            missing.push(name.to_os_string());
        }
        cur = parent.to_path_buf();
    }
    let mut found = std::fs::canonicalize(&cur).unwrap_or(cur);
    for seg in missing.into_iter().rev() {
        found.push(seg);
    }
    found
}

pub fn resolve_vault_file(vault_path: &Path, rel: &str) -> AppResult<PathBuf> {
    if !is_safe_vault_path(rel) {
        return Err(AppError::bad_request(format!("invalid vault path: {rel}")));
    }
    let norm = normalize_vault_path(rel);
    let vault_real = real_path_of_possibly_missing(vault_path);
    let candidate = vault_real.join(&norm);
    if !candidate.starts_with(&vault_real) {
        return Err(AppError::bad_request(format!("invalid vault path: {rel}")));
    }
    let real_candidate = real_path_of_possibly_missing(&candidate);
    if !real_candidate.starts_with(&vault_real) {
        return Err(AppError::bad_request(format!("vault path outside vault: {rel}")));
    }
    Ok(candidate)
}

pub fn atomic_write(abs: &Path, content: &str) -> AppResult<()> {
    if let Some(dir) = abs.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let file_name = abs
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "note.md".to_string());
    let tmp = abs.with_file_name(format!(".{file_name}.{}.tmp", Uuid::new_v4()));
    std::fs::write(&tmp, content.as_bytes())?;
    if let Err(e) = std::fs::rename(&tmp, abs) {
        let _ = std::fs::remove_file(&tmp);
        // Windows can reject replacing an existing read-only/locked file; try remove + rename once.
        if abs.exists() {
            let _ = std::fs::remove_file(abs);
            if std::fs::rename(&tmp, abs).is_ok() {
                return Ok(());
            }
        }
        return Err(AppError::from(e));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Note creation + editing
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default)]
pub struct BrainActor {
    pub room: Option<String>,
    pub agent: Option<String>,
    pub task_id: Option<String>,
    pub room_id: Option<String>,
}

#[derive(Clone, Debug)]
pub struct CreateBrainNoteInput {
    pub note_type: String,
    pub content: String,
    pub title: Option<String>,
    pub confidence: Option<f64>,
    pub scope: Option<String>,
    pub links: Option<Vec<String>>,
}

#[derive(Clone, Debug, Serialize)]
pub struct CreateBrainNoteResult {
    pub path: String,
    pub title: String,
    pub related: Vec<String>,
}

fn active_title_map(conn: &Connection) -> AppResult<HashMap<String, (String, String)>> {
    let mut stmt = conn.prepare("SELECT title, path FROM brain_notes WHERE status = 'active' ORDER BY path")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    let mut map: HashMap<String, (String, String)> = HashMap::new();
    for row in rows {
        let (title, path) = row?;
        map.entry(title.to_lowercase()).or_insert((title, path));
    }
    Ok(map)
}

fn unique_title_and_path(
    _conn: &Connection,
    vault_path: &Path,
    scope: &str,
    actor: &BrainActor,
    base_title: &str,
    titles: &HashMap<String, (String, String)>,
) -> AppResult<(String, String)> {
    let base = sanitize_note_filename(base_title);
    let canonical = titles
        .get(&base.to_lowercase())
        .map(|(t, _)| t.clone())
        .unwrap_or_else(|| base.clone());
    for n in 1..=1000 {
        let candidate = if n == 1 {
            canonical.clone()
        } else {
            let suffix = format!(" {n}");
            let max_base = 80usize.saturating_sub(suffix.chars().count()).max(1);
            let trimmed: String = canonical.chars().take(max_base).collect();
            sanitize_note_filename(&format!("{}{suffix}", trimmed.trim_end()))
        };
        if titles.contains_key(&candidate.to_lowercase()) {
            continue;
        }
        let rel_path = vault_relative_path(
            scope,
            actor.room.as_deref(),
            actor.agent.as_deref(),
            &candidate,
        )
        .map_err(AppError::bad_request)?;
        let exists = resolve_vault_file(vault_path, &rel_path)
            .map(|p| p.exists())
            .unwrap_or(false);
        if !exists {
            return Ok((candidate, rel_path));
        }
    }
    Err(AppError::internal(format!(
        "could not find a unique title for \"{base_title}\""
    )))
}

/// File a new note immediately: validates, derives a unique Windows-safe title,
/// appends Related wikilinks, writes atomically, and syncs the index.
pub fn create_brain_note(
    conn: &Connection,
    vault_path: &Path,
    input: CreateBrainNoteInput,
    actor: &BrainActor,
) -> AppResult<CreateBrainNoteResult> {
    let raw_type = input.note_type.trim().to_lowercase();
    if !WRITABLE_TYPES.contains(&raw_type.as_str()) {
        return Err(AppError::bad_request(format!(
            "type must be one of {}",
            WRITABLE_TYPES.join(", ")
        )));
    }
    if input.content.trim().is_empty() {
        return Err(AppError::bad_request("content is required"));
    }
    let mut confidence = 0.7_f64;
    if let Some(c) = input.confidence {
        if !c.is_finite() {
            return Err(AppError::bad_request("confidence must be a number between 0 and 1"));
        }
        confidence = c.clamp(0.0, 1.0);
    }
    let room = actor.room.as_deref().map(|s| s.trim()).filter(|s| !s.is_empty()).map(|s| s.to_string());
    let agent = actor.agent.as_deref().map(|s| s.trim()).filter(|s| !s.is_empty()).map(|s| s.to_string());
    let scope = match input.scope.as_deref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        None => {
            if room.is_some() {
                "room".to_string()
            } else {
                "global".to_string()
            }
        }
        Some(raw) => {
            let low = raw.to_lowercase();
            if !SCOPES.contains(&low.as_str()) {
                return Err(AppError::bad_request(format!(
                    "scope must be one of {}",
                    SCOPES.join(", ")
                )));
            }
            low
        }
    };
    if scope == "room" && room.is_none() {
        return Err(AppError::bad_request("room is required for room-scoped notes"));
    }
    if scope == "agent" && agent.is_none() {
        return Err(AppError::bad_request("agent is required for agent-scoped notes"));
    }

    sync_vault(conn, vault_path)?;
    let titles = active_title_map(conn)?;

    let base_title = input
        .title
        .as_deref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| title_from_content(&input.content));
    let (title, rel_path) = unique_title_and_path(conn, vault_path, &scope, actor, &base_title, &titles)?;

    let mut related: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    seen.insert(title.to_lowercase());
    for l in extract_wikilinks(&input.content) {
        seen.insert(l.to_lowercase());
    }
    let mut add_related = |t: String, related: &mut Vec<String>| -> bool {
        let key = t.to_lowercase();
        if !seen.insert(key) {
            return false;
        }
        related.push(t);
        true
    };
    if let Some(links) = &input.links {
        for wanted in links.iter().map(|l| l.trim().to_lowercase()).filter(|l| !l.is_empty()) {
            if let Some((hit_title, _)) = titles.get(&wanted) {
                add_related(hit_title.clone(), &mut related);
            }
        }
    }
    let mut auto_added = 0;
    for hit in search_notes(
        conn,
        &title,
        SearchOpts {
            limit: Some(5),
            ..Default::default()
        },
    )? {
        if auto_added >= 3 {
            break;
        }
        if add_related(hit.title, &mut related) {
            auto_added += 1;
        }
    }

    let mut body = normalize_newlines(&input.content).trim().to_string();
    if !related.is_empty() {
        let links = related
            .iter()
            .map(|t| format!("[[{t}]]"))
            .collect::<Vec<_>>()
            .join(", ");
        body.push_str(&format!("\n\nRelated: {links}"));
    }
    let created = now_iso();
    let conf_str = format_confidence(confidence);
    let frontmatter = serialize_frontmatter(&[
        ("type", Some(raw_type)),
        ("scope", Some(scope)),
        ("room", room),
        ("agent", agent),
        ("confidence", Some(conf_str)),
        ("source_task", actor.task_id.clone()),
        ("status", Some("active".to_string())),
        ("created", Some(created)),
    ]);
    let file_content = format!("{frontmatter}\n{body}\n");
    std::fs::create_dir_all(vault_path)?;
    let abs = resolve_vault_file(vault_path, &rel_path)?;
    atomic_write(&abs, &file_content)?;
    sync_vault(conn, vault_path)?;
    Ok(CreateBrainNoteResult {
        path: rel_path,
        title,
        related,
    })
}

fn format_confidence(c: f64) -> String {
    let s = format!("{c:.4}");
    let s = s.trim_end_matches('0').trim_end_matches('.').to_string();
    if s.is_empty() {
        "0".to_string()
    } else {
        s
    }
}

/// Replace the body of an indexed note, preserving frontmatter verbatim.
pub fn update_note_body(conn: &Connection, vault_path: &Path, path: &str, body: &str) -> AppResult<BrainNoteDetail> {
    sync_vault(conn, vault_path)?;
    let norm = normalize_vault_path(path);
    if get_note(conn, &norm)?.is_none() {
        return Err(AppError::not_found(format!("note not found: {norm}")));
    }
    let abs = resolve_vault_file(vault_path, &norm)?;
    let raw = std::fs::read_to_string(&abs).map_err(|_| AppError::not_found(format!("note not found: {norm}")))?;
    let next = replace_note_body(&raw, body);
    atomic_write(&abs, &next)?;
    sync_vault(conn, vault_path)?;
    get_note(conn, &norm)?.ok_or_else(|| AppError::internal(format!("note not found after update: {norm}")))
}

// ---------------------------------------------------------------------------
// Vault service + polling watcher
// ---------------------------------------------------------------------------

pub fn ensure_vault(conn: &Connection, cfg: &EngineConfig) -> AppResult<PathBuf> {
    let settings = get_settings(conn, cfg);
    let vault = PathBuf::from(settings.vault_path);
    std::fs::create_dir_all(&vault)?;
    sync_vault(conn, &vault)?;
    Ok(vault)
}

/// Polling watcher: picks up Obsidian/external edits, emits `brain.vault.changed`.
pub async fn run_vault_watcher(state: Arc<AppState>) {
    if !state.config.watch {
        return;
    }
    let mut ticker = tokio::time::interval(std::time::Duration::from_millis(1800));
    loop {
        ticker.tick().await;
        let vault_path = {
            let Ok(conn) = state.db.lock() else { continue };
            get_settings(&conn, &state.config).vault_path
        };
        let vault = PathBuf::from(vault_path);
        if !vault.exists() {
            let _ = std::fs::create_dir_all(&vault);
        }
        let result = {
            let Ok(conn) = state.db.lock() else { continue };
            sync_vault(&conn, &vault)
        };
        match result {
            Ok(r) if r.changed > 0 => {
                state.events.emit(OfficeEvent::new("brain.vault.changed"));
            }
            Err(e) => eprintln!("brain watcher sync failed: {e}"),
            _ => {}
        }
    }
}

pub fn emit_note_created(state: &AppState, actor: &BrainActor, path: &str, title: &str) {
    let mut ev = OfficeEvent::new("brain.note.created").path(path).title(title);
    if let Some(room) = &actor.room_id {
        ev = ev.room(room.clone());
    }
    if let Some(task) = &actor.task_id {
        ev = ev.task(task.clone());
    }
    if let Some(agent) = &actor.agent {
        ev = ev.agent(agent.clone());
    }
    state.events.emit(ev);
}

#[allow(dead_code)]
pub fn json_value_preview(v: &Value) -> String {
    json!(v).to_string()
}
