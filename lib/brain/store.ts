import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../db";
import {
  extractTags,
  extractWikilinks,
  normalizeScope,
  normalizeType,
  noteRegion,
  parseFrontmatter,
  type Frontmatter,
  type NoteScope,
  type NoteType,
  type RegionKey,
} from "./format";

export type BrainNoteRow = {
  path: string;
  title: string;
  type: NoteType;
  scope: NoteScope;
  room: string | null;
  agent: string | null;
  confidence: number;
  sourceTask: string | null;
  status: string;
  created: string;
  updatedAt: string;
  hash: string;
  tags: string[];
  body: string;
};

export type BrainNoteSummary = {
  path: string;
  title: string;
  type: NoteType;
  scope: NoteScope;
  room: string | null;
  agent: string | null;
  confidence: number;
  sourceTask: string | null;
  status: string;
  tags: string[];
  created: string;
  updatedAt: string;
  degree: number;
  excerpt: string;
};

export type BrainGraphNode = Omit<BrainNoteSummary, "excerpt" | "sourceTask">;

export type BrainGraph = {
  nodes: BrainGraphNode[];
  edges: { source: string; target: string }[];
  counts: Record<RegionKey, number>;
  totals: { notes: number; links: number };
};

export type BrainNoteDetail = {
  note: BrainNoteRow;
  outgoing: { title: string; path: string | null }[];
  backlinks: { path: string; title: string }[];
};

export type SyncResult = { notes: number; links: number; changed: number };

export type SearchScope = "all" | "ambient" | "global" | "room" | "agent";

export type SearchNotesOpts = {
  limit?: number;
  scope?: SearchScope;
  room?: string | null;
  agent?: string | null;
  type?: string;
  roomFilter?: string;
  tag?: string;
};

export type ListNotesFilter = {
  type?: string;
  roomFilter?: string;
  tag?: string;
  limit?: number;
};

type DbNote = {
  path: string;
  title: string;
  type: string;
  scope: string;
  room: string | null;
  agent: string | null;
  confidence: number;
  source_task: string | null;
  status: string;
  created: string;
  updated_at: string;
  hash: string;
  tags: string;
  body: string;
};

const MAX_NOTE_BYTES = 1_000_000;
const CANDIDATE_LIMIT = 200;

function parseTagsJson(raw: string): string[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function toNoteRow(r: DbNote): BrainNoteRow {
  return {
    path: r.path,
    title: r.title,
    type: normalizeType(r.type),
    scope: normalizeScope(r.scope),
    room: r.room,
    agent: r.agent,
    confidence: Number(r.confidence),
    sourceTask: r.source_task,
    status: r.status,
    created: r.created,
    updatedAt: r.updated_at,
    hash: r.hash,
    tags: parseTagsJson(r.tags),
    body: r.body,
  };
}

function scalar(fm: Frontmatter, key: string): string | null {
  const v = fm[key];
  if (typeof v === "string") return v.trim() || null;
  if (Array.isArray(v)) return v.length ? String(v[0]).trim() || null : null;
  return null;
}

export function ftsTokens(query: string): string[] {
  const matches = query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of matches) {
    if (!m || seen.has(m)) continue;
    seen.add(m);
    out.push(m);
    if (out.length >= 16) break;
  }
  return out;
}

/** Generated Related-link tails are navigation, not searchable note prose. */
function stripRelatedTail(body: string): string {
  const lines = body.split("\n");
  while (lines.length && /^Related:\s/.test(lines[lines.length - 1].trim())) lines.pop();
  return lines.join("\n").trimEnd();
}

export function makeExcerpt(body: string, terms: string[], maxLen = 220): string {
  const clean = stripRelatedTail(body).replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  const lower = clean.toLowerCase();
  let idx = -1;
  for (const term of terms) {
    if (!term) continue;
    const i = lower.indexOf(term.toLowerCase());
    if (i >= 0 && (idx === -1 || i < idx)) idx = i;
  }
  if (idx === -1) return clean.slice(0, Math.max(0, maxLen - 1)).trimEnd() + "…";
  let start = Math.max(0, idx - Math.floor(maxLen * 0.4));
  let end = Math.min(clean.length, start + maxLen);
  start = Math.max(0, end - maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < clean.length ? "…" : "";
  return prefix + clean.slice(start, end).trim() + suffix;
}

function recencyFactor(created: string, now: number): number {
  const t = Date.parse(created);
  if (Number.isNaN(t)) return 0.5;
  const ageDays = Math.max(0, (now - t) / 86_400_000);
  return 0.5 + 0.5 * Math.exp(-ageDays / 60);
}

function walkVault(dir: string, relBase: string, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const rel = relBase ? `${relBase}/${e.name}` : e.name;
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) {
      if (e.name.startsWith(".") || e.name === "_archive") continue;
      walkVault(join(dir, e.name), rel, out);
    } else if (e.isFile()) {
      if (!/\.md$/i.test(e.name)) continue;
      out.push(rel);
    }
  }
}

function computeDegrees(db: Db): Map<string, number> {
  const rows = db
    .prepare("SELECT from_path, to_path FROM brain_links WHERE to_path IS NOT NULL")
    .all() as { from_path: string; to_path: string }[];
  const outMap = new Map<string, Set<string>>();
  const inMap = new Map<string, Set<string>>();
  for (const r of rows) {
    if (r.from_path === r.to_path) continue;
    let o = outMap.get(r.from_path);
    if (!o) { o = new Set(); outMap.set(r.from_path, o); }
    o.add(r.to_path);
    let i = inMap.get(r.to_path);
    if (!i) { i = new Set(); inMap.set(r.to_path, i); }
    i.add(r.from_path);
  }
  const out = new Map<string, number>();
  for (const p of new Set([...outMap.keys(), ...inMap.keys()])) {
    out.set(p, (outMap.get(p)?.size ?? 0) + (inMap.get(p)?.size ?? 0));
  }
  return out;
}

function titleMap(db: Db): Map<string, string> {
  const rows = db.prepare("SELECT path, title FROM brain_notes ORDER BY path").all() as {
    path: string;
    title: string;
  }[];
  const m = new Map<string, string>();
  for (const r of rows) m.set(r.title.toLowerCase(), r.path);
  return m;
}

/**
 * Incrementally sync the SQLite index from the Markdown vault. Files are the
 * source of truth: changed/new files are re-parsed, vanished or excluded files
 * are removed, and the link table is rebuilt from active notes.
 */
export function syncVault(db: Db, vaultPath: string): SyncResult {
  let changed = 0;
  let notes = 0;
  let links = 0;

  const run = db.transaction(() => {
    const files: string[] = [];
    if (existsSync(vaultPath)) walkVault(vaultPath, "", files);

    const existingRows = db.prepare("SELECT path, hash FROM brain_notes").all() as {
      path: string;
      hash: string;
    }[];
    const existing = new Map(existingRows.map((r) => [r.path, r.hash]));
    const activePaths = new Set<string>();

    const upsertNote = db.prepare(
      `INSERT INTO brain_notes(path, title, type, scope, room, agent, confidence, source_task, status, created, updated_at, hash, tags, body)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET
         title = excluded.title, type = excluded.type, scope = excluded.scope,
         room = excluded.room, agent = excluded.agent, confidence = excluded.confidence,
         source_task = excluded.source_task, status = excluded.status, created = excluded.created,
         updated_at = excluded.updated_at, hash = excluded.hash, tags = excluded.tags, body = excluded.body`,
    );
    const deleteFts = db.prepare("DELETE FROM brain_fts WHERE path = ?");
    const insertFts = db.prepare("INSERT INTO brain_fts(path, title, body, tags) VALUES (?, ?, ?, ?)");
    const deleteNote = db.prepare("DELETE FROM brain_notes WHERE path = ?");

    for (const rel of files) {
      const abs = join(vaultPath, rel);
      let stat;
      try {
        stat = statSync(abs);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size > MAX_NOTE_BYTES) continue;

      let content: string;
      try {
        content = readFileSync(abs, "utf8");
      } catch {
        continue;
      }
      const hash = createHash("sha256").update(content).digest("hex");
      if (existing.get(rel) === hash) {
        activePaths.add(rel);
        notes++;
        continue; // unchanged since last index
      }

      const { frontmatter: fm, body } = parseFrontmatter(content);
      const statusRaw = (scalar(fm, "status") ?? "active").toLowerCase();
      if (statusRaw !== "active") continue; // excluded; existing row removed below

      const title = (rel.split("/").pop() ?? rel).replace(/\.md$/i, "");
      const type = normalizeType(scalar(fm, "type"));
      const scope = normalizeScope(scalar(fm, "scope"));
      const room = scalar(fm, "room");
      const agent = scalar(fm, "agent");
      const confRaw = scalar(fm, "confidence");
      const confNum = confRaw === null ? NaN : Number(confRaw);
      const confidence = Number.isFinite(confNum) ? Math.min(1, Math.max(0, confNum)) : 0.5;
      const createdRaw = scalar(fm, "created");
      const created = createdRaw && !Number.isNaN(Date.parse(createdRaw)) ? createdRaw : stat.mtime.toISOString();
      const sourceTask = scalar(fm, "source_task");
      const fmTags = Array.isArray(fm.tags) ? fm.tags : typeof fm.tags === "string" && fm.tags.trim() ? [fm.tags] : [];
      const tags = extractTags(body, fmTags);
      const storedBody = body.replace(/\s+$/, "");
      const updatedAt = stat.mtime.toISOString();

      upsertNote.run(rel, title, type, scope, room, agent, confidence, sourceTask, "active", created, updatedAt, hash, JSON.stringify(tags), storedBody);
      deleteFts.run(rel);
      insertFts.run(rel, title, stripRelatedTail(storedBody), tags.join(" "));
      activePaths.add(rel);
      notes++;
      changed++;
    }

    for (const oldPath of existing.keys()) {
      if (activePaths.has(oldPath)) continue;
      deleteFts.run(oldPath);
      deleteNote.run(oldPath);
      changed++;
    }

    // Rebuild links from scratch so title renames / deletes re-resolve cleanly.
    db.prepare("DELETE FROM brain_links").run();
    const linkRows = db.prepare("SELECT path, title, body FROM brain_notes ORDER BY path").all() as {
      path: string;
      title: string;
      body: string;
    }[];
    const byTitle = new Map<string, string>();
    for (const r of linkRows) byTitle.set(r.title.toLowerCase(), r.path);
    const insertLink = db.prepare("INSERT OR IGNORE INTO brain_links(from_path, to_title, to_path) VALUES (?, ?, ?)");
    for (const r of linkRows) {
      for (const target of extractWikilinks(r.body)) {
        const toPath = byTitle.get(target.toLowerCase()) ?? null;
        insertLink.run(r.path, target, toPath);
        links++;
      }
    }
  });
  run();

  return { notes, links, changed };
}

export function reindexVault(db: Db, vaultPath: string): SyncResult {
  db.prepare("DELETE FROM brain_links").run();
  db.prepare("DELETE FROM brain_fts").run();
  db.prepare("DELETE FROM brain_notes").run();
  return syncVault(db, vaultPath);
}

function rowToSummary(r: DbNote, degree: number, excerpt: string): BrainNoteSummary {
  const row = toNoteRow(r);
  return {
    path: row.path,
    title: row.title,
    type: row.type,
    scope: row.scope,
    room: row.room,
    agent: row.agent,
    confidence: row.confidence,
    sourceTask: row.sourceTask,
    status: row.status,
    tags: row.tags,
    created: row.created,
    updatedAt: row.updatedAt,
    degree,
    excerpt,
  };
}

export function searchNotes(db: Db, query: string, opts: SearchNotesOpts = {}): BrainNoteSummary[] {
  const tokens = ftsTokens(query);
  if (tokens.length === 0) return [];
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 10)));
  const scope = opts.scope ?? "all";
  const room = opts.room?.toLowerCase() ?? null;
  const agent = opts.agent?.toLowerCase() ?? null;
  const typeFilter = opts.type?.trim().toLowerCase() || null;
  const roomFilter = opts.roomFilter?.trim().toLowerCase() || null;
  const tagFilter = opts.tag?.trim().toLowerCase() || null;

  const match = tokens.map((t) => `"${t}"`).join(" OR ");
  let rows: (DbNote & { rank: number })[];
  try {
    rows = db
      .prepare(
        `SELECT n.*, bm25(brain_fts, 0.0, 5.0, 1.0, 3.0) AS rank
         FROM brain_fts JOIN brain_notes n ON n.path = brain_fts.path
         WHERE brain_fts MATCH ? AND n.status = 'active'
         ORDER BY rank LIMIT ${CANDIDATE_LIMIT}`,
      )
      .all(match) as (DbNote & { rank: number })[];
  } catch {
    return [];
  }

  const now = Date.now();
  const filtered = rows.filter((r) => {
    const rScope = normalizeScope(r.scope);
    if (scope === "global") {
      if (rScope !== "global") return false;
    } else if (scope === "room") {
      if (rScope !== "room" || !room || (r.room ?? "").toLowerCase() !== room) return false;
    } else if (scope === "agent") {
      if (rScope !== "agent" || !agent || (r.agent ?? "").toLowerCase() !== agent) return false;
    } else if (scope === "ambient") {
      const isGlobal = rScope === "global";
      const isRoom = rScope === "room" && !!room && (r.room ?? "").toLowerCase() === room;
      const isAgent = rScope === "agent" && !!agent && (r.agent ?? "").toLowerCase() === agent;
      if (!isGlobal && !isRoom && !isAgent) return false;
    }
    if (typeFilter && normalizeType(r.type) !== typeFilter) return false;
    if (roomFilter && (r.room ?? "").toLowerCase() !== roomFilter) return false;
    if (tagFilter && !parseTagsJson(r.tags).includes(tagFilter)) return false;
    return true;
  });

  const scored = filtered
    .map((r) => {
      const rel = Math.max(1e-6, -Number(r.rank));
      const score = rel * Number(r.confidence) * recencyFactor(r.created, now);
      return { r, score };
    })
    .sort((a, b) => b.score - a.score || a.r.title.localeCompare(b.r.title));

  const degrees = computeDegrees(db);
  return scored.slice(0, limit).map(({ r }) =>
    rowToSummary(r, degrees.get(r.path) ?? 0, makeExcerpt(r.body, tokens)),
  );
}

export function listNotes(db: Db, filter: ListNotesFilter = {}): BrainNoteSummary[] {
  const limit = Math.max(1, Math.min(1000, Math.floor(filter.limit ?? 100)));
  const typeFilter = filter.type?.trim().toLowerCase() || null;
  const roomFilter = filter.roomFilter?.trim().toLowerCase() || null;
  const tagFilter = filter.tag?.trim().toLowerCase() || null;
  const rows = db
    .prepare("SELECT * FROM brain_notes WHERE status = 'active' ORDER BY updated_at DESC, title ASC")
    .all() as DbNote[];
  const degrees = computeDegrees(db);
  const out: BrainNoteSummary[] = [];
  for (const r of rows) {
    if (typeFilter && normalizeType(r.type) !== typeFilter) continue;
    if (roomFilter && (r.room ?? "").toLowerCase() !== roomFilter) continue;
    if (tagFilter && !parseTagsJson(r.tags).includes(tagFilter)) continue;
    out.push(rowToSummary(r, degrees.get(r.path) ?? 0, makeExcerpt(r.body, [], 180)));
    if (out.length >= limit) break;
  }
  return out;
}

export function getNote(db: Db, path: string): BrainNoteDetail | undefined {
  const row = db.prepare("SELECT * FROM brain_notes WHERE path = ?").get(path) as DbNote | undefined;
  if (!row) return undefined;
  const outgoingRows = db
    .prepare("SELECT to_title AS title, to_path AS path FROM brain_links WHERE from_path = ? ORDER BY rowid")
    .all(path) as { title: string; path: string | null }[];
  const backlinkRows = db
    .prepare(
      `SELECT DISTINCT n.path AS path, n.title AS title
       FROM brain_links l JOIN brain_notes n ON n.path = l.from_path
       WHERE l.to_path = ? AND l.from_path != ?
       ORDER BY n.title`,
    )
    .all(path, path) as { path: string; title: string }[];
  return {
    note: toNoteRow(row),
    outgoing: outgoingRows.map((o) => ({ title: o.title, path: o.path })),
    backlinks: backlinkRows.map((b) => ({ path: b.path, title: b.title })),
  };
}

export function getGraph(db: Db): BrainGraph {
  const rows = db
    .prepare("SELECT * FROM brain_notes WHERE status = 'active' ORDER BY title, path")
    .all() as DbNote[];
  const degrees = computeDegrees(db);
  const nodes: BrainGraphNode[] = rows.map((r) => {
    const row = toNoteRow(r);
    return {
      path: row.path,
      title: row.title,
      type: row.type,
      scope: row.scope,
      room: row.room,
      agent: row.agent,
      confidence: row.confidence,
      status: row.status,
      tags: row.tags,
      created: row.created,
      updatedAt: row.updatedAt,
      degree: degrees.get(row.path) ?? 0,
    };
  });
  const nodePaths = new Set(rows.map((r) => r.path));
  const linkRows = db
    .prepare("SELECT from_path, to_path FROM brain_links WHERE to_path IS NOT NULL ORDER BY from_path, to_path")
    .all() as { from_path: string; to_path: string }[];
  const seen = new Set<string>();
  const edges: { source: string; target: string }[] = [];
  for (const l of linkRows) {
    if (l.from_path === l.to_path) continue;
    if (!nodePaths.has(l.from_path) || !nodePaths.has(l.to_path)) continue;
    const key = `${l.from_path}\u0000${l.to_path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ source: l.from_path, target: l.to_path });
  }
  const counts: Record<RegionKey, number> = { frontal: 0, parietal: 0, temporal: 0, occipital: 0, cerebellum: 0 };
  for (const r of rows) counts[noteRegion(r.type)]++;
  return { nodes, edges, counts, totals: { notes: nodes.length, links: edges.length } };
}

/** Case-insensitive lookup of active note titles → paths (used for validating explicit links). */
export function activeTitleIndex(db: Db): Map<string, string> {
  return titleMap(db);
}
