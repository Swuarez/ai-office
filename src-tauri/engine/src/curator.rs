use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::brain::{
    active_notes_full, atomic_write, get_note, make_excerpt, reindex_vault, resolve_vault_file,
    search_notes, strip_related_tail, sync_vault, BrainNoteRow, SearchOpts,
};
use crate::brain_format::{
    extract_wikilinks, normalize_newlines, parse_frontmatter, replace_note_body, sanitize_note_filename,
    serialize_frontmatter, FmValue, WRITABLE_TYPES,
};
use crate::error::{AppError, AppResult};
use crate::events::{now_iso, OfficeEvent};
use crate::providers::{stream_chat, Msg, ProviderConfig};
use crate::settings::get_settings;
use crate::state::AppState;
use crate::store::{
    create_curator_run, finish_curator_run, get_curator_run, get_provider, list_curator_runs,
    list_providers, list_rooms, resolve_provider_config, set_curator_undone, CuratorRunRow,
};
use crate::config::EngineConfig;

const MAPS_PREFIX: &str = "Maps/";
const MAX_MODEL_NOTES: usize = 60;
const MAX_MODEL_LINKS: usize = 20;
const MAX_MODEL_MERGES: usize = 10;
const MODEL_TIMEOUT_SECS: u64 = 30;

// ---------------------------------------------------------------------------
// Change log + snapshots
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CuratorChange {
    /// update | create | move
    pub action: String,
    /// Relative vault path affected (source path for `move`).
    pub path: String,
    /// Destination path for `move` (archive).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    /// frontmatter | links | merge | map | model_link | model_merge
    pub kind: String,
    pub note: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
}

#[derive(Default, Debug)]
pub struct ChangeLog {
    pub changes: Vec<CuratorChange>,
}

impl ChangeLog {
    fn log_update(&mut self, path: &str, before: String, after: String, kind: &str, note: &str) {
        if let Some(existing) = self
            .changes
            .iter_mut()
            .find(|c| c.action == "update" && c.path == path)
        {
            existing.after = Some(after);
            return;
        }
        self.changes.push(CuratorChange {
            action: "update".into(),
            path: path.to_string(),
            to: None,
            kind: kind.to_string(),
            note: note.to_string(),
            before: Some(before),
            after: Some(after),
        });
    }

    fn log_create(&mut self, path: &str, after: String, kind: &str, note: &str) {
        if let Some(existing) = self
            .changes
            .iter_mut()
            .find(|c| c.action == "create" && c.path == path)
        {
            existing.after = Some(after);
            return;
        }
        self.changes.push(CuratorChange {
            action: "create".into(),
            path: path.to_string(),
            to: None,
            kind: kind.to_string(),
            note: note.to_string(),
            before: None,
            after: Some(after),
        });
    }

    fn log_move(&mut self, path: &str, to: &str, before: String, kind: &str, note: &str) {
        self.changes.push(CuratorChange {
            action: "move".into(),
            path: path.to_string(),
            to: Some(to.to_string()),
            kind: kind.to_string(),
            note: note.to_string(),
            before: Some(before),
            after: None,
        });
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn format_confidence(c: f64) -> String {
    let s = format!("{c:.4}");
    let s = s.trim_end_matches('0').trim_end_matches('.').to_string();
    if s.is_empty() {
        "0".to_string()
    } else {
        s
    }
}

fn mtime_iso(path: &Path) -> String {
    std::fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .map(|t| {
            chrono::DateTime::<chrono::Utc>::from(t)
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        })
        .unwrap_or_else(now_iso)
}

fn is_map_path(path: &str) -> bool {
    path.starts_with(MAPS_PREFIX)
}

fn normalize_body_key(body: &str) -> String {
    let trimmed = strip_related_tail(body);
    let ws = Regex::new(r"\s+").unwrap();
    ws.replace_all(trimmed.trim(), " ").to_lowercase()
}

fn canonical_note_file(raw: &str, note: &BrainNoteRow, abs: &Path) -> (String, String) {
    let (fm, parsed_body) = parse_frontmatter(raw);
    let fm_tags: Vec<String> = match fm.get("tags") {
        Some(FmValue::List(list)) => list
            .iter()
            .map(|t| t.trim().trim_start_matches('#').to_string())
            .filter(|t| !t.is_empty())
            .collect(),
        Some(FmValue::Str(s)) if !s.trim().is_empty() => {
            vec![s.trim().trim_start_matches('#').to_string()]
        }
        _ => Vec::new(),
    };
    let tags_opt = if fm_tags.is_empty() {
        None
    } else {
        Some(format!("[{}]", fm_tags.join(", ")))
    };
    let created = if note.created.trim().is_empty() {
        mtime_iso(abs)
    } else {
        note.created.clone()
    };
    let frontmatter = serialize_frontmatter(&[
        ("type", Some(note.note_type.clone())),
        ("scope", Some(note.scope.clone())),
        ("room", note.room.clone().filter(|s| !s.trim().is_empty())),
        ("agent", note.agent.clone().filter(|s| !s.trim().is_empty())),
        ("confidence", Some(format_confidence(note.confidence))),
        (
            "source_task",
            note.source_task.clone().filter(|s| !s.trim().is_empty()),
        ),
        ("status", Some("active".to_string())),
        ("created", Some(created)),
        ("tags", tags_opt),
    ]);
    let mut body = normalize_newlines(&parsed_body).trim().to_string();
    let full = if body.is_empty() {
        frontmatter.clone()
    } else {
        body.push('\n');
        format!("{frontmatter}\n{body}")
    };
    (full, parsed_body.trim().to_string())
}

fn split_related_tail(body: &str) -> (String, Vec<String>) {
    let trimmed = body.trim_end();
    let last_line = trimmed.rsplit('\n').next().unwrap_or("").to_string();
    if last_line.trim_start().starts_with("Related:") {
        let existing = extract_wikilinks(&last_line);
        let base = match trimmed.rfind('\n') {
            Some(idx) => trimmed[..idx].trim_end().to_string(),
            None => String::new(),
        };
        return (base, existing);
    }
    (trimmed.to_string(), Vec::new())
}

/// Append related wikilinks to the trailing `Related:` line (or create one),
/// skipping links already present anywhere in the body and the note's own title.
fn add_related_links(body: &str, additions: &[String], own_title: &str) -> String {
    if additions.is_empty() {
        return body.to_string();
    }
    let already: HashSet<String> = extract_wikilinks(body)
        .into_iter()
        .map(|t| t.to_lowercase())
        .collect();
    let (base, mut related) = split_related_tail(body);
    let mut seen: HashSet<String> = related.iter().map(|t| t.to_lowercase()).collect();
    seen.insert(own_title.to_lowercase());
    let mut added_any = false;
    for title in additions {
        let key = title.to_lowercase();
        if already.contains(&key) || !seen.insert(key) {
            continue;
        }
        related.push(title.clone());
        added_any = true;
    }
    if !added_any {
        return body.to_string();
    }
    let link_str = related
        .iter()
        .map(|t| format!("[[{t}]]"))
        .collect::<Vec<_>>()
        .join(", ");
    let base = base.trim_end();
    if base.is_empty() {
        format!("Related: {link_str}")
    } else {
        format!("{base}\n\nRelated: {link_str}")
    }
}

fn related_candidates(note: &BrainNoteRow, notes: &[BrainNoteRow]) -> Vec<String> {
    if note.tags.is_empty() {
        return Vec::new();
    }
    let own_tags: HashSet<&str> = note.tags.iter().map(|t| t.as_str()).collect();
    let mut scored: Vec<(usize, &str, &str)> = Vec::new();
    for other in notes {
        if other.path == note.path {
            continue;
        }
        let shared = other
            .tags
            .iter()
            .filter(|t| own_tags.contains(t.as_str()))
            .count();
        if shared > 0 {
            scored.push((shared, other.title.as_str(), other.path.as_str()));
        }
    }
    scored.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.1.to_lowercase().cmp(&b.1.to_lowercase()))
            .then_with(|| a.2.cmp(b.2))
    });
    scored
        .into_iter()
        .take(3)
        .map(|(_, title, _)| title.to_string())
        .collect()
}

// ---------------------------------------------------------------------------
// Deterministic pass
// ---------------------------------------------------------------------------

fn normalize_phase(
    conn: &Connection,
    vault: &Path,
    log: &mut ChangeLog,
) -> AppResult<usize> {
    let notes = active_notes_full(conn)?;
    let normal: Vec<BrainNoteRow> = notes.into_iter().filter(|n| !is_map_path(&n.path)).collect();
    let mut touched = 0usize;
    for note in &normal {
        let Ok(abs) = resolve_vault_file(vault, &note.path) else {
            continue;
        };
        let Ok(raw) = std::fs::read_to_string(&abs) else {
            continue;
        };
        let (mut full, body) = canonical_note_file(&raw, note, &abs);
        let (fm_part, _) = {
            let (fm_raw, _) = crate::brain_format::split_frontmatter_raw(&full);
            (fm_raw.unwrap_or_default(), ())
        };
        let candidates = related_candidates(note, &normal);
        let linked_body = add_related_links(&body, &candidates, &note.title);
        if linked_body != body {
            full = format!("{fm_part}\n{}\n", normalize_newlines(&linked_body).trim_end());
        }
        // Normalize CRLF even when only trailing newline differs.
        let current = normalize_newlines(&raw);
        if full != current && full != raw {
            let kind = if linked_body != body { "links" } else { "frontmatter" };
            let note_text = if linked_body != body {
                "Normalized metadata and related links"
            } else {
                "Normalized frontmatter"
            };
            atomic_write(&abs, &full)?;
            log.log_update(&note.path, raw, full, kind, note_text);
            touched += 1;
        }
    }
    Ok(touched)
}

struct Dsu {
    parent: Vec<usize>,
}
impl Dsu {
    fn new(n: usize) -> Self {
        Self {
            parent: (0..n).collect(),
        }
    }
    fn find(&mut self, x: usize) -> usize {
        let p = self.parent[x];
        if p != x {
            let r = self.find(p);
            self.parent[x] = r;
        }
        self.parent[x]
    }
    fn union(&mut self, a: usize, b: usize) {
        let ra = self.find(a);
        let rb = self.find(b);
        if ra != rb {
            self.parent[rb] = ra;
        }
    }
}

fn scope_rank(scope: &str) -> u8 {
    match scope {
        "global" => 0,
        "room" => 1,
        _ => 2,
    }
}

fn archive_relative(run_id: &str, path: &str) -> String {
    let prefix = format!("_archive/curator-{run_id}/");
    if path.starts_with("_archive/") {
        format!("{prefix}{}", path.trim_start_matches("_archive/"))
    } else {
        format!("{prefix}{path}")
    }
}

fn merge_duplicates_phase(
    conn: &Connection,
    vault: &Path,
    run_id: &str,
    log: &mut ChangeLog,
) -> AppResult<usize> {
    let notes: Vec<BrainNoteRow> = active_notes_full(conn)?
        .into_iter()
        .filter(|n| !is_map_path(&n.path))
        .collect();
    if notes.len() < 2 {
        return Ok(0);
    }
    let mut dsu = Dsu::new(notes.len());
    let mut by_title: HashMap<String, usize> = HashMap::new();
    let mut by_body: HashMap<(String, String), usize> = HashMap::new();
    for (i, n) in notes.iter().enumerate() {
        if let Some(prev) = by_title.insert(n.title.to_lowercase(), i) {
            dsu.union(prev, i);
        }
        let key = normalize_body_key(&n.body);
        if key.chars().count() >= 20 {
            if let Some(prev) = by_body.insert((n.note_type.clone(), key), i) {
                dsu.union(prev, i);
            }
        }
    }
    let mut groups: HashMap<usize, Vec<usize>> = HashMap::new();
    for i in 0..notes.len() {
        let r = dsu.find(i);
        groups.entry(r).or_default().push(i);
    }
    let mut comps: Vec<Vec<usize>> = groups
        .into_values()
        .filter(|g| g.len() > 1)
        .collect();
    if comps.is_empty() {
        return Ok(0);
    }
    comps.sort_by_key(|g| notes[g[0]].path.clone());

    let mut merged_count = 0usize;
    for comp in comps {
        let mut idx = comp.clone();
        idx.sort_by(|&a, &b| {
            let na = &notes[a];
            let nb = &notes[b];
            scope_rank(&na.scope)
                .cmp(&scope_rank(&nb.scope))
                .then_with(|| nb.confidence.total_cmp(&na.confidence))
                .then_with(|| na.created.cmp(&nb.created))
                .then_with(|| na.path.cmp(&nb.path))
        });
        let canonical = &notes[idx[0]];
        let mut duplicates: Vec<&BrainNoteRow> = idx[1..].iter().map(|&i| &notes[i]).collect();
        duplicates.sort_by(|a, b| a.path.cmp(&b.path));
        for dup in duplicates {
            let Ok(dup_abs) = resolve_vault_file(vault, &dup.path) else {
                continue;
            };
            let Ok(dup_raw) = std::fs::read_to_string(&dup_abs) else {
                continue;
            };
            let (_, dup_body) = parse_frontmatter(&dup_raw);
            let dup_key = normalize_body_key(&dup_body);
            let Ok(canon_abs) = resolve_vault_file(vault, &canonical.path) else {
                continue;
            };
            let Ok(canon_raw) = std::fs::read_to_string(&canon_abs) else {
                continue;
            };
            let (_, canon_body) = parse_frontmatter(&canon_raw);
            let canon_key = normalize_body_key(&canon_body);
            let needs_merge = !dup_key.is_empty() && dup_key != canon_key && !canon_key.contains(&dup_key);
            if needs_merge {
                let mut combined = canon_body.trim_end().to_string();
                if !combined.is_empty() {
                    combined.push_str("\n\n");
                }
                combined.push_str(&format!(
                    "## Merged from \"{}\" ({})\n{}",
                    dup.title,
                    dup.path,
                    dup_body.trim()
                ));
                let next_raw = replace_note_body(&canon_raw, &combined);
                if next_raw != canon_raw {
                    atomic_write(&canon_abs, &next_raw)?;
                    log.log_update(
                        &canonical.path,
                        canon_raw,
                        next_raw,
                        "merge",
                        &format!("Merged duplicate \"{}\"", dup.title),
                    );
                }
            }
            let archive_dest = archive_relative(run_id, &dup.path);
            let Ok(archive_abs) = resolve_vault_file(vault, &archive_dest) else {
                continue;
            };
            atomic_write(&archive_abs, &dup_raw)?;
            std::fs::remove_file(&dup_abs)?;
            log.log_move(
                &dup.path,
                &archive_dest,
                dup_raw,
                "merge",
                &format!("Archived duplicate of \"{}\"", canonical.title),
            );
            merged_count += 1;
        }
    }
    if merged_count > 0 {
        sync_vault(conn, vault)?;
    }
    Ok(merged_count)
}

fn type_plural(note_type: &str) -> &'static str {
    match note_type {
        "fact" => "Facts",
        "correction" => "Corrections",
        "procedure" => "Procedures",
        "preference" => "Preferences",
        _ => "Notes",
    }
}

fn map_frontmatter(created: &str) -> String {
    serialize_frontmatter(&[
        ("type", Some("map".to_string())),
        ("scope", Some("global".to_string())),
        ("confidence", Some("0.9".to_string())),
        ("status", Some("active".to_string())),
        ("created", Some(created.to_string())),
        ("tags", Some("[map]".to_string())),
    ])
}

fn build_map_body(heading: &str, intro: &str, lines: &[String]) -> String {
    let mut out = format!("# {heading}\n\n{intro}\n");
    if lines.is_empty() {
        out.push_str("\n_No notes yet._\n");
    } else {
        out.push('\n');
        for l in lines {
            out.push_str(l);
            out.push('\n');
        }
    }
    out
}

fn write_map(
    vault: &Path,
    rel: &str,
    heading: &str,
    intro: &str,
    lines: &[String],
    existing_created: Option<String>,
    log: &mut ChangeLog,
) -> AppResult<()> {
    let abs = resolve_vault_file(vault, rel)?;
    let existing_raw = std::fs::read_to_string(&abs).ok();
    let created = existing_created.unwrap_or_else(now_iso);
    let frontmatter = map_frontmatter(&created);
    let body = build_map_body(heading, intro, lines);
    let full = format!("{frontmatter}\n{body}");
    match existing_raw {
        Some(raw) if raw == full => Ok(()),
        Some(raw) => {
            atomic_write(&abs, &full)?;
            log.log_update(rel, raw, full, "map", &format!("Updated {}", heading));
            Ok(())
        }
        None => {
            atomic_write(&abs, &full)?;
            log.log_create(rel, full, "map", &format!("Created {}", heading));
            Ok(())
        }
    }
}

fn maps_phase(conn: &Connection, vault: &Path, log: &mut ChangeLog) -> AppResult<usize> {
    sync_vault(conn, vault)?;
    let notes: Vec<BrainNoteRow> = active_notes_full(conn)?
        .into_iter()
        .filter(|n| !is_map_path(&n.path))
        .collect();
    // Existing generated maps (for preserving created timestamps).
    let existing_maps: HashMap<String, String> = active_notes_full(conn)?
        .into_iter()
        .filter(|n| is_map_path(&n.path))
        .map(|n| (n.path, n.created))
        .collect();
    let before_count = log.changes.len();

    // One map per type.
    for note_type in WRITABLE_TYPES {
        let plural = type_plural(note_type);
        let display = format!("{plural} Map");
        let rel = format!("Maps/Types/{}.md", sanitize_note_filename(&display));
        let mut group: Vec<&BrainNoteRow> = notes.iter().filter(|n| n.note_type == note_type).collect();
        group.sort_by(|a, b| a.title.to_lowercase().cmp(&b.title.to_lowercase()));
        let lines: Vec<String> = group
            .iter()
            .map(|n| {
                format!(
                    "- [[{}]] — `{}` (confidence {})",
                    n.title,
                    n.path,
                    format_confidence(n.confidence)
                )
            })
            .collect();
        write_map(
            vault,
            &rel,
            &display,
            &format!("All {} notes in the shared Brain.", note_type),
            &lines,
            existing_maps.get(&rel).cloned().or_else(|| group.first().map(|n| n.created.clone())),
            log,
        )?;
    }

    // One map per room (seeded rooms + any room slugs found in notes).
    let mut rooms: Vec<(String, String)> = list_rooms(conn)?
        .into_iter()
        .map(|r| (r.slug, r.name))
        .collect();
    let known: HashSet<String> = rooms.iter().map(|(s, _)| s.clone()).collect();
    for n in &notes {
        if let Some(room) = n.room.as_ref().filter(|r| !r.trim().is_empty()) {
            if !known.contains(room) {
                rooms.push((room.clone(), room.clone()));
            }
        }
    }
    for (slug, name) in rooms {
        let display = format!("{} Map", name);
        let rel = format!("Maps/Rooms/{}.md", sanitize_note_filename(&display));
        let mut group: Vec<&BrainNoteRow> = notes
            .iter()
            .filter(|n| n.room.as_deref().map(|r| r.eq_ignore_ascii_case(&slug)).unwrap_or(false))
            .collect();
        group.sort_by(|a, b| a.title.to_lowercase().cmp(&b.title.to_lowercase()));
        let lines: Vec<String> = group
            .iter()
            .map(|n| format!("- [[{}]] — `{}` ({})", n.title, n.path, n.note_type))
            .collect();
        write_map(
            vault,
            &rel,
            &display,
            &format!("Notes scoped to the {} room.", name),
            &lines,
            existing_maps.get(&rel).cloned(),
            log,
        )?;
    }
    sync_vault(conn, vault)?;
    Ok(log.changes.len().saturating_sub(before_count))
}

// ---------------------------------------------------------------------------
// Optional model plan
// ---------------------------------------------------------------------------

fn resolve_curator_provider(
    conn: &Connection,
    config: &EngineConfig,
) -> Option<(String, String, ProviderConfig)> {
    let settings = get_settings(conn, config);
    let row = match settings.curator_provider_id.as_deref().filter(|s| !s.is_empty()) {
        Some(pid) => get_provider(conn, pid).ok().flatten()?,
        None => list_providers(conn).ok()?.into_iter().find(|p| p.enabled)?,
    };
    let mut cfg = resolve_provider_config(&row);
    if let Some(m) = settings.curator_model.as_deref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        cfg.model = m.to_string();
    }
    if cfg.model.trim().is_empty() {
        return None;
    }
    let model = cfg.model.clone();
    Some((row.id, model, cfg))
}

fn parse_model_plan(text: &str) -> Result<Value, String> {
    let mut trimmed = text.trim();
    if trimmed.starts_with("```") {
        trimmed = trimmed.trim_start_matches("```");
        if let Some(nl) = trimmed.find('\n') {
            trimmed = &trimmed[nl + 1..];
        }
        trimmed = trimmed.trim_end_matches("```").trim();
    }
    let start = trimmed.find('{').ok_or_else(|| "no JSON object in model reply".to_string())?;
    let end = trimmed.rfind('}').ok_or_else(|| "no JSON object in model reply".to_string())?;
    if end <= start {
        return Err("no JSON object in model reply".to_string());
    }
    serde_json::from_str::<Value>(&trimmed[start..=end]).map_err(|e| format!("invalid model plan: {e}"))
}

fn build_model_prompt(notes: &[BrainNoteRow]) -> String {
    let items: Vec<Value> = notes
        .iter()
        .take(MAX_MODEL_NOTES)
        .map(|n| {
            json!({
                "path": n.path,
                "title": n.title,
                "type": n.note_type,
                "scope": n.scope,
                "room": n.room,
                "tags": n.tags,
                "excerpt": make_excerpt(&n.body, &[], 200),
            })
        })
        .collect();
    format!(
        "Available notes:\n{}\n\nReturn a JSON object with keys \"links\" and \"merges\".\n- links: [{{\"from\":\"<path>\",\"to\":\"<path>\"}}] for notes that clearly relate and should link.\n- merges: [{{\"keep\":\"<path>\",\"archive\":\"<path>\"}}] only for notes that are true duplicates or one fully supersedes the other.\nUse only paths listed above. Empty arrays are fine.",
        serde_json::to_string_pretty(&items).unwrap_or_else(|_| "[]".to_string())
    )
}

async fn request_model_plan(
    http: &reqwest::Client,
    cfg: &ProviderConfig,
    notes: &[BrainNoteRow],
) -> Result<Value, String> {
    let messages = vec![
        Msg::new(
            "system",
            "You are the Librarian for an Obsidian-compatible Markdown knowledge vault. You suggest conservative, non-destructive organization. Reply with strict JSON only, no prose.",
        ),
        Msg::new("user", build_model_prompt(notes)),
    ];
    let token = tokio_util::sync::CancellationToken::new();
    let mut noop = |_: &str| {};
    let fut = stream_chat(http, cfg, &messages, &[], &token, &mut noop);
    let resp = tokio::time::timeout(Duration::from_secs(MODEL_TIMEOUT_SECS), fut)
        .await
        .map_err(|_| format!("model plan timed out after {MODEL_TIMEOUT_SECS}s"))?
        .map_err(|e| e.message)?;
    parse_model_plan(&resp.text)
}

fn apply_model_plan(
    conn: &Connection,
    vault: &Path,
    run_id: &str,
    plan: &Value,
    log: &mut ChangeLog,
) -> AppResult<usize> {
    let mut applied = 0usize;

    // Merges first so links don't point at archived notes.
    if let Some(merges) = plan.get("merges").and_then(|v| v.as_array()) {
        let mut moved: HashSet<String> = HashSet::new();
        for m in merges.iter().take(MAX_MODEL_MERGES) {
            let keep_path = m.get("keep").and_then(|v| v.as_str()).unwrap_or("").trim();
            let archive_path = m.get("archive").and_then(|v| v.as_str()).unwrap_or("").trim();
            if keep_path.is_empty()
                || archive_path.is_empty()
                || keep_path == archive_path
                || is_map_path(keep_path)
                || is_map_path(archive_path)
                || moved.contains(keep_path)
                || moved.contains(archive_path)
            {
                continue;
            }
            let (Ok(keep_note), Ok(arch_note)) = (
                get_note(conn, keep_path).and_then(|n| {
                    n.map(|d| d.note)
                        .ok_or_else(|| AppError::not_found("keep note not found"))
                }),
                get_note(conn, archive_path).and_then(|n| {
                    n.map(|d| d.note)
                        .ok_or_else(|| AppError::not_found("archive note not found"))
                }),
            ) else {
                continue;
            };
            let (Ok(keep_abs), Ok(arch_abs)) = (
                resolve_vault_file(vault, keep_path),
                resolve_vault_file(vault, archive_path),
            ) else {
                continue;
            };
            let (Ok(keep_raw), Ok(arch_raw)) = (
                std::fs::read_to_string(&keep_abs),
                std::fs::read_to_string(&arch_abs),
            ) else {
                continue;
            };
            let (_, keep_body) = parse_frontmatter(&keep_raw);
            let (_, arch_body) = parse_frontmatter(&arch_raw);
            let keep_key = normalize_body_key(&keep_body);
            let arch_key = normalize_body_key(&arch_body);
            if !arch_key.is_empty() && arch_key != keep_key && !keep_key.contains(&arch_key) {
                let mut combined = keep_body.trim_end().to_string();
                if !combined.is_empty() {
                    combined.push_str("\n\n");
                }
                combined.push_str(&format!(
                    "## Merged from \"{}\" ({})\n{}",
                    arch_note.title,
                    arch_note.path,
                    arch_body.trim()
                ));
                let next_raw = replace_note_body(&keep_raw, &combined);
                if next_raw != keep_raw {
                    atomic_write(&keep_abs, &next_raw)?;
                    log.log_update(
                        keep_path,
                        keep_raw,
                        next_raw,
                        "model_merge",
                        &format!("Model merged \"{}\"", arch_note.title),
                    );
                }
            }
            let dest = archive_relative(run_id, archive_path);
            let Ok(dest_abs) = resolve_vault_file(vault, &dest) else {
                continue;
            };
            atomic_write(&dest_abs, &arch_raw)?;
            std::fs::remove_file(&arch_abs)?;
            log.log_move(
                archive_path,
                &dest,
                arch_raw,
                "model_merge",
                &format!("Archived duplicate of \"{}\" (model)", keep_note.title),
            );
            moved.insert(archive_path.to_string());
            applied += 1;
        }
        if applied > 0 {
            sync_vault(conn, vault)?;
        }
    }

    // Links
    if let Some(links) = plan.get("links").and_then(|v| v.as_array()) {
        let active: HashMap<String, BrainNoteRow> = active_notes_full(conn)?
            .into_iter()
            .filter(|n| !is_map_path(&n.path))
            .map(|n| (n.path.clone(), n))
            .collect();
        let mut link_count = 0usize;
        for l in links.iter().take(MAX_MODEL_LINKS) {
            let from = l.get("from").and_then(|v| v.as_str()).unwrap_or("").trim();
            let to = l.get("to").and_then(|v| v.as_str()).unwrap_or("").trim();
            if from.is_empty() || to.is_empty() || from == to {
                continue;
            }
            let (Some(from_note), Some(to_note)) = (active.get(from), active.get(to)) else {
                continue;
            };
            let Ok(abs) = resolve_vault_file(vault, from) else {
                continue;
            };
            let Ok(raw) = std::fs::read_to_string(&abs) else {
                continue;
            };
            let (_, body) = parse_frontmatter(&raw);
            let next_body = add_related_links(&body, std::slice::from_ref(&to_note.title), &from_note.title);
            if next_body == body {
                continue;
            }
            let next_raw = replace_note_body(&raw, &next_body);
            if next_raw == raw {
                continue;
            }
            atomic_write(&abs, &next_raw)?;
            log.log_update(
                from,
                raw,
                next_raw,
                "model_link",
                &format!("Linked to \"{}\" (model)", to_note.title),
            );
            applied += 1;
            link_count += 1;
        }
        if link_count > 0 {
            sync_vault(conn, vault)?;
        }
    }
    Ok(applied)
}

// ---------------------------------------------------------------------------
// Run orchestration
// ---------------------------------------------------------------------------

struct RunningGuard(Arc<AppState>);
impl Drop for RunningGuard {
    fn drop(&mut self) {
        self.0.curator_running.store(false, Ordering::SeqCst);
    }
}

async fn organize_work(
    state: &Arc<AppState>,
    run_id: &str,
    log: &mut ChangeLog,
    model_enabled: bool,
    cfg: Option<ProviderConfig>,
) -> AppResult<String> {
    // Phase 1: deterministic normalization + links + duplicate merge.
    let (mut notes_for_model, mut provider_note): (Vec<BrainNoteRow>, Option<String>) = {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::internal("db unavailable"))?;
        let settings = get_settings(&conn, &state.config);
        let vault = std::path::PathBuf::from(&settings.vault_path);
        std::fs::create_dir_all(&vault)?;
        sync_vault(&conn, &vault)?;
        normalize_phase(&conn, &vault, log)?;
        sync_vault(&conn, &vault)?;
        merge_duplicates_phase(&conn, &vault, run_id, log)?;
        let notes: Vec<BrainNoteRow> = active_notes_full(&conn)?
            .into_iter()
            .filter(|n| !is_map_path(&n.path))
            .collect();
        (notes, None)
    };

    // Phase 2: optional model plan (outside the DB lock).
    if model_enabled {
        if let Some(cfg) = cfg {
            if !notes_for_model.is_empty() {
                let result = request_model_plan(&state.http, &cfg, &notes_for_model).await;
                {
                    let conn = state
                        .db
                        .lock()
                        .map_err(|_| AppError::internal("db unavailable"))?;
                    let settings = get_settings(&conn, &state.config);
                    let vault = std::path::PathBuf::from(&settings.vault_path);
                    match result {
                        Ok(plan) => {
                            let applied = apply_model_plan(&conn, &vault, run_id, &plan, log)?;
                            provider_note = Some(format!("Model suggested {applied} change(s)."));
                        }
                        Err(e) => {
                            provider_note = Some(format!("Model suggestions skipped: {e}"));
                        }
                    }
                    sync_vault(&conn, &vault)?;
                }
            } else {
                provider_note = Some("Model suggestions skipped: no notes.".to_string());
            }
        } else {
            provider_note = Some("No curator model configured; deterministic organizer used.".to_string());
        }
    }
    notes_for_model.clear();

    // Phase 3: maps + final sync.
    {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::internal("db unavailable"))?;
        let settings = get_settings(&conn, &state.config);
        let vault = std::path::PathBuf::from(&settings.vault_path);
        maps_phase(&conn, &vault, log)?;
        sync_vault(&conn, &vault)?;
    }

    let updates = log.changes.iter().filter(|c| c.action == "update").count();
    let creates = log.changes.iter().filter(|c| c.action == "create").count();
    let moves = log.changes.iter().filter(|c| c.action == "move").count();
    let mut summary = if log.changes.is_empty() {
        "Vault already organized; nothing to change.".to_string()
    } else {
        format!(
            "Organized vault: {} update(s), {} new file(s), {} archived duplicate(s).",
            updates, creates, moves
        )
    };
    if let Some(n) = provider_note {
        summary.push(' ');
        summary.push_str(&n);
    }
    Ok(summary)
}

/// Run the curator now (manual or auto). Returns the completed/failed run row.
pub async fn organize_now(state: Arc<AppState>, trigger: &str) -> AppResult<CuratorRunRow> {
    if state
        .curator_running
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err(AppError::conflict("curator is already running"));
    }
    let _guard = RunningGuard(state.clone());

    let resolved = {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::internal("db unavailable"))?;
        resolve_curator_provider(&conn, &state.config)
    };
    let (provider_id, model_label, cfg) = match resolved {
        Some((pid, model, cfg)) => (Some(pid), Some(model), Some(cfg)),
        None => (None, None, None),
    };

    let run = {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::internal("db unavailable"))?;
        create_curator_run(
            &conn,
            trigger,
            provider_id.as_deref(),
            model_label.as_deref(),
        )?
    };

    let mut log = ChangeLog::default();
    let outcome = organize_work(&state, &run.id, &mut log, true, cfg).await;
    let finished = {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::internal("db unavailable"))?;
        let changes_json = serde_json::to_value(&log.changes)?;
        match outcome {
            Ok(summary) => {
                finish_curator_run(&conn, &run.id, "completed", Some(&summary), &changes_json)?
            }
            Err(e) => {
                let summary = format!("Curator failed: {}", e.message);
                finish_curator_run(&conn, &run.id, "failed", Some(&summary), &changes_json)?
            }
        }
    };
    let finished = finished.ok_or_else(|| AppError::internal("curator run vanished"))?;
    state
        .events
        .emit(OfficeEvent::new("brain.curator.completed").status(finished.status.clone()));
    Ok(finished)
}

/// Undo a completed run: restore snapshots, remove created files, move archived
/// files back, then reindex the vault.
pub fn undo_curator_run(state: &AppState, run_id: &str) -> AppResult<CuratorRunRow> {
    let (run, vault) = {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::internal("db unavailable"))?;
        let Some(run) = get_curator_run(&conn, run_id)? else {
            return Err(AppError::not_found("curator run not found"));
        };
        if run.status != "completed" {
            return Err(AppError::conflict("only completed curator runs can be undone"));
        }
        if run.undone_at.is_some() {
            return Err(AppError::conflict("curator run already undone"));
        }
        let settings = get_settings(&conn, &state.config);
        (run, std::path::PathBuf::from(settings.vault_path))
    };
    let changes: Vec<CuratorChange> = serde_json::from_value(run.changes.clone())
        .map_err(|e| AppError::internal(format!("invalid curator snapshot: {e}")))?;

    for change in changes.iter().rev() {
        match change.action.as_str() {
            "update" => {
                let before = change
                    .before
                    .as_ref()
                    .ok_or_else(|| AppError::internal("snapshot missing previous content"))?;
                let abs = resolve_vault_file(&vault, &change.path)?;
                atomic_write(&abs, before)?;
            }
            "create" => {
                let abs = resolve_vault_file(&vault, &change.path)?;
                if abs.exists() {
                    std::fs::remove_file(&abs)?;
                }
            }
            "move" => {
                let before = change
                    .before
                    .as_ref()
                    .ok_or_else(|| AppError::internal("snapshot missing moved content"))?;
                let src = resolve_vault_file(&vault, &change.path)?;
                atomic_write(&src, before)?;
                if let Some(dest_rel) = &change.to {
                    let dest = resolve_vault_file(&vault, dest_rel)?;
                    if dest.exists() {
                        std::fs::remove_file(&dest)?;
                    }
                }
            }
            _ => {}
        }
    }

    let updated = {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::internal("db unavailable"))?;
        reindex_vault(&conn, &vault)?;
        set_curator_undone(&conn, run_id)?;
        get_curator_run(&conn, run_id)?
    };
    state
        .events
        .emit(OfficeEvent::new("brain.curator.undone").status("completed"));
    state.events.emit(OfficeEvent::new("brain.vault.changed"));
    updated.ok_or_else(|| AppError::internal("curator run vanished"))
}

/// Count non-map notes created since the last completed curator run.
pub fn pending_note_count(conn: &Connection) -> AppResult<i64> {
    let last_finished: Option<String> = conn
        .query_row(
            "SELECT finished_at FROM brain_curator_runs WHERE status = 'completed' AND finished_at IS NOT NULL ORDER BY finished_at DESC, rowid DESC LIMIT 1",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let count = match last_finished {
        Some(ts) => conn.query_row(
            "SELECT COUNT(*) FROM brain_notes WHERE status = 'active' AND type != 'map' AND path NOT LIKE 'Maps/%' AND created > ?",
            params![ts],
            |r| r.get::<_, i64>(0),
        )?,
        None => conn.query_row(
            "SELECT COUNT(*) FROM brain_notes WHERE status = 'active' AND type != 'map' AND path NOT LIKE 'Maps/%'",
            [],
            |r| r.get::<_, i64>(0),
        )?,
    };
    Ok(count)
}

/// Fire-and-forget auto curation once the configured threshold is reached.
pub fn trigger_auto_curate(state: Arc<AppState>) {
    tokio::spawn(async move {
        if state.curator_running.load(Ordering::SeqCst) {
            return;
        }
        let should_run = {
            let Ok(conn) = state.db.lock() else { return };
            let settings = get_settings(&conn, &state.config);
            if !settings.curator_enabled {
                return;
            }
            let threshold = settings.curator_threshold.max(1);
            match pending_note_count(&conn) {
                Ok(n) => n >= threshold,
                Err(_) => false,
            }
        };
        if should_run {
            let _ = organize_now(state, "auto").await;
        }
    });
}

/// Payload for GET /api/brain/curator.
pub fn curator_status(state: &AppState) -> AppResult<Value> {
    let conn = state
        .db
        .lock()
        .map_err(|_| AppError::internal("db unavailable"))?;
    let settings = get_settings(&conn, &state.config);
    let runs = list_curator_runs(&conn, 10)?;
    let last_run = runs.first().cloned();
    Ok(json!({
        "enabled": settings.curator_enabled,
        "threshold": settings.curator_threshold,
        "providerId": settings.curator_provider_id,
        "model": settings.curator_model,
        "running": state.curator_running.load(Ordering::SeqCst),
        "pendingNotes": pending_note_count(&conn).unwrap_or(0),
        "lastRun": last_run,
        "runs": runs,
    }))
}

#[allow(dead_code)]
pub fn related_for_probe(state: &AppState, title: &str) -> Vec<String> {
    let Ok(conn) = state.db.lock() else { return Vec::new() };
    let settings = get_settings(&conn, &state.config);
    let vault = std::path::PathBuf::from(settings.vault_path);
    let _ = sync_vault(&conn, &vault);
    search_notes(
        &conn,
        title,
        SearchOpts {
            limit: Some(5),
            ..Default::default()
        },
    )
    .map(|notes| notes.into_iter().map(|n| n.title).collect())
    .unwrap_or_default()
}
