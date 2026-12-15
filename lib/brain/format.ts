// Pure helpers for the Brain vault note format: YAML-subset frontmatter,
// wikilinks, inline tags, title/filename derivation, and vault path safety.
// No fs or DB access here so this module is safe for both server and tests.

export type NoteType = "fact" | "correction" | "procedure" | "preference" | "map";
export type NoteScope = "global" | "room" | "agent";
export type RegionKey = "frontal" | "parietal" | "temporal" | "occipital" | "cerebellum";

export const NOTE_TYPES: NoteType[] = ["fact", "correction", "procedure", "preference", "map"];
/** Types agents may create via brain_write (maps are curator-owned, M5). */
export const WRITABLE_TYPES: NoteType[] = ["fact", "correction", "procedure", "preference"];
export const SCOPES: NoteScope[] = ["global", "room", "agent"];

export const TYPE_REGION: Record<NoteType, RegionKey> = {
  fact: "frontal",
  procedure: "parietal",
  preference: "temporal",
  correction: "occipital",
  map: "cerebellum",
};

export function normalizeType(v: unknown): NoteType {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  return (NOTE_TYPES as string[]).includes(s) ? (s as NoteType) : "fact";
}

export function normalizeScope(v: unknown): NoteScope {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  return (SCOPES as string[]).includes(s) ? (s as NoteScope) : "global";
}

export function noteRegion(type: string): RegionKey {
  return TYPE_REGION[normalizeType(type)];
}

export type FrontmatterValue = string | string[];
export type Frontmatter = Record<string, FrontmatterValue>;

function normalizeNewlines(s: string): string {
  return s.replace(/\r\n?/g, "\n");
}

/**
 * Split a markdown document into its raw frontmatter block (including both
 * `---` delimiter lines and their trailing line break, verbatim) and the body
 * after it. A document without a properly closed leading block has raw=null.
 */
export function splitFrontmatterRaw(source: string): { raw: string | null; body: string } {
  const s = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  const open = /^---[ \t]*\r?\n/.exec(s);
  if (!open) return { raw: null, body: source };
  let pos = open[0].length;
  while (pos <= s.length) {
    let nl = s.indexOf("\n", pos);
    const lineEnd = nl === -1 ? s.length : nl;
    let line = s.slice(pos, lineEnd);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (/^---[ \t]*$/.test(line)) {
      const after = nl === -1 ? s.length : nl + 1;
      return { raw: s.slice(0, after), body: s.slice(after) };
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return { raw: null, body: source };
}

function unquote(v: string): string {
  const t = v.trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
    return t.slice(1, -1);
  }
  return t;
}

function parseInlineList(v: string): string[] {
  const inner = v.trim().slice(1, -1).trim();
  if (!inner) return [];
  return inner.split(",").map((p) => unquote(p)).filter((p) => p.length > 0);
}

function parseFrontmatterBlock(raw: string): Frontmatter {
  const lines = normalizeNewlines(raw).split("\n");
  // Drop the opening delimiter and the closing delimiter line.
  let closeIdx = lines.length - 1;
  while (closeIdx > 0 && !/^---[ \t]*$/.test(lines[closeIdx])) closeIdx--;
  const content = lines.slice(1, closeIdx);
  const fm: Frontmatter = {};
  let listKey: string | null = null;
  for (const rawLine of content) {
    const line = rawLine;
    if (listKey !== null) {
      const item = /^\s+-\s+(.*)$/.exec(line) ?? /^-\s+(.*)$/.exec(line);
      if (item) {
        const val = unquote(item[1]);
        if (val) (fm[listKey] as string[]).push(val);
        continue;
      }
      if (line.trim() === "") continue;
      listKey = null;
    }
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue; // tolerate garbage lines
    const key = m[1];
    const rawVal = m[2].trim();
    if (rawVal === "") {
      fm[key] = [];
      listKey = key;
    } else if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
      fm[key] = parseInlineList(rawVal);
    } else {
      fm[key] = unquote(rawVal);
    }
  }
  return fm;
}

export function parseFrontmatter(source: string): { frontmatter: Frontmatter; body: string } {
  const { raw, body: rawBody } = splitFrontmatterRaw(source);
  if (raw === null) {
    return { frontmatter: {}, body: normalizeNewlines(source) };
  }
  const frontmatter = parseFrontmatterBlock(raw);
  const body = normalizeNewlines(rawBody).replace(/^\n+/, "");
  return { frontmatter, body };
}

export function serializeFrontmatter(
  fields: Record<string, string | number | string[] | null | undefined>,
): string {
  const lines = ["---"];
  for (const [key, value] of Object.entries(fields)) {
    if (value === null || value === undefined) continue;
    if (Array.isArray(value)) {
      lines.push(`${key}: [${value.map((v) => String(v)).join(", ")}]`);
    } else {
      lines.push(`${key}: ${String(value)}`);
    }
  }
  lines.push("---");
  return lines.join("\n") + "\n";
}

/** Replace only the body, preserving the raw frontmatter block verbatim. */
export function replaceNoteBody(source: string, body: string): string {
  const { raw } = splitFrontmatterRaw(source);
  const newBody = normalizeNewlines(body).replace(/\s+$/, "");
  const out = newBody ? `${newBody}\n` : "";
  if (raw === null) return out;
  const separator = raw.endsWith("\n") ? "\n" : "\r\n";
  return out ? `${raw}${separator}${out}` : `${raw}`;
}

function forEachOutsideCodeFence(body: string, fn: (line: string) => void): void {
  let inFence = false;
  let fenceMarker = "";
  for (const line of normalizeNewlines(body).split("\n")) {
    const m = /^\s*(```+|~~~+)/.exec(line);
    if (m) {
      const marker = m[1][0];
      if (!inFence) {
        inFence = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        inFence = false;
        fenceMarker = "";
      }
      continue;
    }
    if (!inFence) fn(line);
  }
}

/** Unique wikilink targets in first-seen order; alias/heading stripped; code fences ignored. */
export function extractWikilinks(body: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  forEachOutsideCodeFence(body, (line) => {
    const re = /\[\[([^\[\]]+?)\]\]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      const target = m[1].split("|")[0].split("#")[0].trim();
      if (!target || seen.has(target)) continue;
      seen.add(target);
      out.push(target);
    }
  });
  return out;
}

/** Inline #tags (outside code fences/inline code) followed by frontmatter tags; lower-cased, unique. */
export function extractTags(body: string, fmTags?: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const t = raw.replace(/^#/, "").trim().toLowerCase();
    if (!t || seen.has(t)) return;
    seen.add(t);
    out.push(t);
  };
  forEachOutsideCodeFence(body, (line) => {
    const cleaned = line.replace(/`[^`]*`/g, " ");
    const re = /(^|[\s(,;])#([\p{L}_][\p{L}\p{N}_/-]*)/gu;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cleaned)) !== null) add(m[2]);
  });
  for (const t of fmTags ?? []) {
    if (typeof t === "string") add(t);
  }
  return out;
}

/** First meaningful content line with common Markdown markers stripped; max 80 chars. */
export function titleFromContent(content: string): string {
  for (const rawLine of normalizeNewlines(content).split("\n")) {
    let s = rawLine.trim();
    if (!s) continue;
    s = s.replace(/^#{1,6}\s+/, "");
    s = s.replace(/^>\s+/, "");
    s = s.replace(/^([-*+]|\d+[.)])\s+/, "");
    s = s.replace(/[*`]/g, "").replace(/^_+|_+$/g, "");
    s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
    s = s.replace(/\s+/g, " ").trim();
    if (!s) continue;
    return s.slice(0, 80).trim() || "Untitled note";
  }
  return "Untitled note";
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Windows-safe note title/filename base (no extension). */
export function sanitizeNoteFilename(title: string): string {
  let s = title
    .normalize("NFC")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/[<>:"/\\|?*]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[. ]+|[. ]+$/g, "");
  if (s.length > 80) s = s.slice(0, 80);
  s = s.replace(/^[. ]+|[. ]+$/g, "");
  if (!s) return "Untitled note";
  if (WINDOWS_RESERVED.test(s)) s += "_";
  return s;
}

export function normalizeVaultPath(rel: string): string {
  return rel.replace(/\\/g, "/").replace(/^\.\/+/, "");
}

/** Safe vault-relative .md path (normalized forward slashes): no escapes, abs, dot dirs, colons. */
export function isSafeVaultPath(rel: string): boolean {
  if (typeof rel !== "string" || rel.length === 0) return false;
  if (/[\x00-\x1f\x7f]/.test(rel)) return false;
  // Reject absolute paths and drive letters before normalization can blur them.
  if (rel.startsWith("/") || rel.startsWith("\\") || /^[A-Za-z]:/.test(rel)) return false;
  const p = normalizeVaultPath(rel);
  if (p.includes("\\")) return false;
  if (!/\.md$/i.test(p)) return false;
  const segs = p.split("/");
  for (const seg of segs) {
    if (!seg || seg === "." || seg === "..") return false;
    if (seg.startsWith(".")) return false;
    if (seg.includes(":")) return false;
  }
  return true;
}

/** Vault-relative path for a new note created by an agent. */
export function vaultRelativePath(
  scope: NoteScope,
  ctx: { room?: string | null; agent?: string | null },
  title: string,
): string {
  const file = `${sanitizeNoteFilename(title)}.md`;
  if (scope === "room") {
    const room = ctx.room?.trim();
    if (!room) throw new Error("room is required for room-scoped notes");
    return `rooms/${sanitizeNoteFilename(room)}/${file}`;
  }
  if (scope === "agent") {
    const agent = ctx.agent?.trim();
    if (!agent) throw new Error("agent is required for agent-scoped notes");
    return `agents/${sanitizeNoteFilename(agent)}/${file}`;
  }
  return `global/${file}`;
}
