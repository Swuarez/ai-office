import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { Db } from "../db";
import { emitOfficeEvent } from "../events";
import {
  extractWikilinks,
  isSafeVaultPath,
  normalizeVaultPath,
  replaceNoteBody,
  sanitizeNoteFilename,
  serializeFrontmatter,
  SCOPES,
  titleFromContent,
  vaultRelativePath,
  WRITABLE_TYPES,
  type NoteScope,
  type NoteType,
} from "./format";
import { getNote, searchNotes, syncVault, type BrainNoteDetail } from "./store";

export type BrainActor = {
  room?: string | null;
  agent?: string | null;
  taskId?: string | null;
  roomId?: string | null;
};

export type CreateBrainNoteInput = {
  type: string;
  content: string;
  title?: string | null;
  confidence?: number;
  scope?: string | null;
  links?: string[];
};

export type CreateBrainNoteResult = {
  path: string;
  title: string;
  related: string[];
};

/** Real path of `p`, tolerating missing trailing segments (resolves nearest existing ancestor). */
function realPathOfPossiblyMissing(p: string): string {
  const abs = resolve(p);
  const missing: string[] = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    missing.unshift(basename(cur));
    cur = parent;
  }
  let found: string;
  try {
    found = realpathSync(cur);
  } catch {
    found = cur;
  }
  return missing.length ? join(found, ...missing) : found;
}

/**
 * Resolve a vault-relative .md path inside the vault folder. Rejects unsafe
 * syntax and any symlink/junction escape (existing target or nearest ancestor).
 */
export function resolveVaultFile(vaultPath: string, rel: string): string {
  if (!isSafeVaultPath(rel)) {
    throw new Error(`invalid vault path: ${rel}`);
  }
  const norm = normalizeVaultPath(rel);
  const vaultReal = realPathOfPossiblyMissing(vaultPath);
  const candidate = resolve(vaultReal, norm);
  if (candidate !== vaultReal && !candidate.startsWith(vaultReal + sep)) {
    throw new Error(`invalid vault path: ${rel}`);
  }
  const realCandidate = realPathOfPossiblyMissing(candidate);
  if (realCandidate !== vaultReal && !realCandidate.startsWith(vaultReal + sep)) {
    throw new Error(`vault path outside vault: ${rel}`);
  }
  return candidate;
}

function atomicWrite(abs: string, content: string): void {
  const dir = dirname(abs);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(abs)}.${randomUUID()}.tmp`);
  writeFileSync(tmp, content, "utf8");
  try {
    renameSync(tmp, abs);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // temp file already gone
    }
    throw err;
  }
}

type ActiveTitle = { title: string; path: string };

function activeTitleMap(db: Db): Map<string, ActiveTitle> {
  const rows = db
    .prepare("SELECT title, path FROM brain_notes WHERE status = 'active' ORDER BY path")
    .all() as { title: string; path: string }[];
  const map = new Map<string, ActiveTitle>();
  for (const row of rows) {
    const key = row.title.toLowerCase();
    if (!map.has(key)) map.set(key, row);
  }
  return map;
}

function uniqueTitleAndPath(
  db: Db,
  vaultPath: string,
  scope: NoteScope,
  actor: BrainActor,
  baseTitle: string,
  titles: Map<string, ActiveTitle>,
): { title: string; relPath: string } {
  const base = sanitizeNoteFilename(baseTitle);
  const canonical = titles.get(base.toLowerCase())?.title ?? base;
  for (let n = 1; n <= 1000; n++) {
    let candidate: string;
    if (n === 1) {
      candidate = canonical;
    } else {
      const suffix = ` ${n}`;
      const trimmed = canonical.slice(0, Math.max(1, 80 - suffix.length)).trimEnd();
      candidate = sanitizeNoteFilename(`${trimmed}${suffix}`);
    }
    if (titles.has(candidate.toLowerCase())) continue;
    const relPath = vaultRelativePath(scope, actor, candidate);
    let exists = false;
    try {
      exists = existsSync(resolveVaultFile(vaultPath, relPath));
    } catch {
      exists = false;
    }
    if (!exists) return { title: candidate, relPath };
  }
  throw new Error(`could not find a unique title for "${baseTitle}"`);
}

/**
 * File a new note immediately: validates, derives a unique Windows-safe title,
 * appends Related wikilinks (explicit + auto-matched), writes atomically,
 * syncs the index, and emits `brain.note.created`.
 */
export function createBrainNote(
  db: Db,
  vaultPath: string,
  input: CreateBrainNoteInput,
  actor: BrainActor = {},
): CreateBrainNoteResult {
  const rawType = typeof input.type === "string" ? input.type.trim().toLowerCase() : "";
  if (!(WRITABLE_TYPES as string[]).includes(rawType)) {
    throw new Error(`type must be one of ${WRITABLE_TYPES.join(", ")}`);
  }
  const type = rawType as NoteType;

  if (typeof input.content !== "string" || !input.content.trim()) {
    throw new Error("content is required");
  }

  let confidence = 0.7;
  if (input.confidence !== undefined) {
    if (typeof input.confidence !== "number" || !Number.isFinite(input.confidence)) {
      throw new Error("confidence must be a number between 0 and 1");
    }
    confidence = Math.min(1, Math.max(0, input.confidence));
  }

  const room = actor.room?.trim() || null;
  const agent = actor.agent?.trim() || null;

  let scope: NoteScope;
  if (input.scope === undefined || input.scope === null || input.scope === "") {
    scope = room ? "room" : "global";
  } else {
    const rawScope = typeof input.scope === "string" ? input.scope.trim().toLowerCase() : "";
    if (!(SCOPES as string[]).includes(rawScope)) {
      throw new Error(`scope must be one of ${SCOPES.join(", ")}`);
    }
    scope = rawScope as NoteScope;
  }
  if (scope === "room" && !room) throw new Error("room is required for room-scoped notes");
  if (scope === "agent" && !agent) throw new Error("agent is required for agent-scoped notes");

  if (input.links !== undefined) {
    if (!Array.isArray(input.links) || !input.links.every((l) => typeof l === "string")) {
      throw new Error("links must be an array of note titles");
    }
  }
  if (input.title !== undefined && input.title !== null && typeof input.title !== "string") {
    throw new Error("title must be a string");
  }

  // Make external edits / Obsidian notes visible before choosing a title or links.
  syncVault(db, vaultPath);
  const titles = activeTitleMap(db);

  const baseTitle = input.title?.trim() ? input.title : titleFromContent(input.content);
  const { title, relPath } = uniqueTitleAndPath(db, vaultPath, scope, actor, baseTitle, titles);

  const related: string[] = [];
  const seen = new Set<string>([title.toLowerCase(), ...extractWikilinks(input.content).map((l) => l.toLowerCase())]);
  const addRelated = (t: string): boolean => {
    const key = t.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    related.push(t);
    return true;
  };
  for (const wanted of (input.links ?? []).map((l) => l.trim().toLowerCase()).filter(Boolean)) {
    const hit = titles.get(wanted);
    if (hit) addRelated(hit.title);
  }
  let autoAdded = 0;
  for (const hit of searchNotes(db, title, { limit: 5 })) {
    if (autoAdded >= 3) break;
    if (addRelated(hit.title)) autoAdded++;
  }

  let body = input.content.replace(/\r\n?/g, "\n").trim();
  if (related.length) {
    body += `\n\nRelated: ${related.map((t) => `[[${t}]]`).join(", ")}`;
  }

  const created = new Date().toISOString();
  const frontmatter = serializeFrontmatter({
    type,
    scope,
    room,
    agent,
    confidence,
    source_task: actor.taskId?.trim() || null,
    status: "active",
    created,
  });
  const fileContent = `${frontmatter}\n${body}\n`;

  mkdirSync(vaultPath, { recursive: true });
  const abs = resolveVaultFile(vaultPath, relPath);
  atomicWrite(abs, fileContent);
  syncVault(db, vaultPath);

  emitOfficeEvent({
    type: "brain.note.created",
    roomId: actor.roomId ?? undefined,
    taskId: actor.taskId ?? undefined,
    path: relPath,
  });

  return { path: relPath, title, related };
}

/**
 * Replace the body of an indexed note, preserving the raw frontmatter block
 * verbatim, re-syncing the index and emitting `brain.note.updated`.
 */
export function updateNoteBody(
  db: Db,
  vaultPath: string,
  path: string,
  body: string,
): BrainNoteDetail {
  if (typeof body !== "string") throw new Error("body must be a string");
  syncVault(db, vaultPath);
  const norm = normalizeVaultPath(path);
  const existing = getNote(db, norm);
  if (!existing) throw new Error(`note not found: ${norm}`);
  const abs = resolveVaultFile(vaultPath, norm);
  let raw: string;
  try {
    raw = readFileSync(abs, "utf8");
  } catch {
    throw new Error(`note not found: ${norm}`);
  }
  const next = replaceNoteBody(raw, body);
  atomicWrite(abs, next);
  syncVault(db, vaultPath);
  const updated = getNote(db, norm);
  if (!updated) throw new Error(`note not found after update: ${norm}`);

  let roomId: string | undefined;
  if (updated.note.room) {
    const room = db.prepare("SELECT id FROM rooms WHERE slug = ?").get(updated.note.room) as
      | { id: string }
      | undefined;
    roomId = room?.id;
  }
  emitOfficeEvent({ type: "brain.note.updated", roomId, path: norm });
  return updated;
}
