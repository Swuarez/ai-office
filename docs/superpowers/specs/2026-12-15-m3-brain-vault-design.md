# AI Office M3 — Brain Vault Design

Date: 2026-12-15
Status: Approved (user directive: "Study, Research and Plan and start building")
Author: brainstorming session (user + agent)

## Intent and why

Agents currently forget everything between tasks. M3 gives the office a shared,
durable **Brain**: a real Obsidian-compatible Markdown vault on disk, indexed in
SQLite with FTS5. Agents retrieve relevant notes before acting (`brain_read` +
automatic ambient context) and file durable learnings after acting
(`brain_write`). The Brain view becomes a live vault browser: Brain Atlas
(hologram + note nodes), a force-directed graph, and a searchable notes list
with rendered Markdown, backlinks, and editing.

## Goals

- Vault is the source of truth: plain `.md` files with YAML frontmatter, `[[wikilinks]]`, `#tags`; SQLite is only a rebuildable index.
- Instant filing: `brain_write` writes a note file immediately with generated/unique title, typed frontmatter, source task, auto-links to obvious matches.
- Retrieval: FTS5 search ranked by relevance × confidence × recency, scope/room/type/tag filters; `brain_read` returns excerpts or a full note by path.
- Ambient context: each task run injects top global/room/own-agent notes matching its title + description into the system prompt.
- External edits: recursive file watcher (debounced) reindexes Obsidian edits; "Reindex vault" button forces a full rebuild.
- Brain UI per approved mock: Atlas nodes projected onto the 3D hologram by region, region counts + dim toggles, note peek card; plus Graph and Notes modes for the spec's force graph / search / filters / note view with backlinks and editing. ⌘K palette searches notes.
- Walk-to-brain event wiring: `brain.note.created`, `brain.note.updated`, `brain.reindexed`, `brain.vault.changed` office events; Brain view refreshes via SSE.

## Non-goals

- Librarian curation, Maps generation, merge/archive, curator log (M5). `map` type is recognized and displayed in Cerebellum; the table `brain_curator_runs` waits for M5.
- Embeddings/vector retrieval (FTS5 only, per master spec).
- Approval gates for brain tools (both are read-risk/auto per master spec).
- Note creation/deletion/rename UI (agents create via `brain_write`; users can create/delete files in Obsidian; manual *editing* of existing indexed notes is in scope). Title renames = filename renames, out of scope for UI.
- Sidebar "Brain folders" counts (deferred polish; Brain view + palette cover navigation).

## Constraints

- `node:sqlite` FTS5 available (`tokenize='porter unicode61'`, verified on Node 26 SQLite 3.54.1).
- Single Next.js process; SSE office events; vault path from settings (`AI_OFFICE_VAULT` / default `brain-vault` in dev, `Documents\AI Office\brain-vault` on desktop).
- Vault folder is gitignored user data; never shipped in the repo.
- Vault file writes must be atomic (temp file + rename) and confined to the vault folder.
- Vault sync must not create the vault folder during read-only paths that run in tests (e.g. orchestrator ambient retrieval); only the service init / note writes create folders.

## Approaches considered

| Decision | Options | Chosen | Why |
|---|---|---|---|
| Source of truth | A: Markdown files canonical + SQLite index · B: SQLite canonical + Markdown export | **A** | Master spec mandate; Obsidian must work on the same folder. Index is fully rebuildable (`reindexVault`). |
| Search | A: FTS5 external-content vs standalone table | **Standalone `brain_fts(path UNINDEXED, title, body, tags)`** | `node:sqlite` has FTS5; standalone table avoids sync triggers and makes rebuild trivial. |
| Watch | A: `fs.watch` recursive + debounce · B: chokidar dep · C: polling | **A** | Zero dependencies; works on Windows/macOS/modern Linux; fallback is manual Reindex button. Skip in test env. |
| Ranking | A: raw bm25 · B: bm25 minus edge × confidence × recency | **B** in JS over top FTS candidates | Confidence/recency matter for memory quality; JS re-rank is testable and cheap for local vaults. |
| Brain UI | A: Atlas only · B: Graph only · C: three modes (Atlas / Graph / Notes) sharing one selected-note panel | **C** | Approved mock demands the hologram Atlas; spec demands force-directed graph + note browser/backlinks/search/edit. Shared note panel + peek avoids duplicating views. |
| Atlas rendering | A: R3F spheres + labels · B: SVG overlay projected each frame (mock approach) | **B** | Matches approved mock exactly (DOM labels, hover CSS, click); projection math ported from `design-mock/index.html`. Display capped at 120 notes (highest degree/confidence) for DOM/perf; stats show true totals. |
| Force graph | A: d3-force dep · B: own deterministic SVG force loop | **B** | No new dependency; ≤120 displayed nodes makes a simple repulsion/spring loop instant and deterministic. |
| Markdown render | A: react-markdown dep · B: small React-element renderer | **B** | Avoid dependency for headings/lists/code/emphasis/wikilinks/tags; React elements avoid raw HTML injection. |
| Save | A: full form · B: v1 saves only note body (frontmatter preserved verbatim) | **B** | Users edit Markdown body incl. inline tags/links; frontmatter edits happen in Obsidian. Preserves unknown Obsidian keys. |

## Architecture

### Vault layout and note format

Written by agents: `global/<Title>.md`, `rooms/<room>/<Title>.md`, `agents/<agent-slug>/<Title>.md`.
Read/indexed anywhere in vault except dot-folders and `_archive/` and non-`.md` files; files > 1 MB skipped; notes whose frontmatter `status` is not `active` are excluded. Notes without frontmatter (created in Obsidian) are indexed as `type: fact`, `scope: global`, `confidence: 0.5`, `status: active`, `created` = file mtime, title = filename. `Maps/` notes with `type: map` map to region `cerebellum`. Title = filename basename (no `.md`).

Frontmatter written by `brain_write` (in this order): `type`, `scope`, `room`, `agent`, `confidence`, `source_task`, `status`, `created` (optional fields omitted when null). Body is plain Markdown; related auto-links appended as a final `Related: [[A]], [[B]]` line. Tags are parsed from inline `#tag` plus optional frontmatter `tags` (inline/frontmatter list); written notes carry inline tags only (frontmatter stays spec-shaped).

Filename/title sanitization: Windows-illegal chars stripped, whitespace collapsed, leading/trailing dots/spaces trimmed, reserved device names (CON, PRN, AUX, NUL, COM1-9, LPT1-9) suffixed, max 80 chars, fallback "Untitled note". Titles are globally unique across the vault; collisions append ` 2`, ` 3`, … so `[[Title]]` links stay unambiguous. Title for `brain_write` = explicit `title` or first non-empty content line with Markdown heading/list markers stripped, else "Untitled note".

### SQLite index (new tables in `lib/db.ts` MIGRATIONS)

- `brain_notes(path TEXT PRIMARY KEY, title TEXT NOT NULL, type TEXT NOT NULL, scope TEXT NOT NULL, room TEXT, agent TEXT, confidence REAL NOT NULL, source_task TEXT, status TEXT NOT NULL, created TEXT NOT NULL, updated_at TEXT NOT NULL, hash TEXT NOT NULL, tags TEXT NOT NULL, body TEXT NOT NULL)`
- `brain_links(from_path TEXT NOT NULL, to_title TEXT NOT NULL, to_path TEXT, PRIMARY KEY (from_path, to_title))` + `CREATE INDEX IF NOT EXISTS idx_brain_links_to ON brain_links(to_path)`
- `CREATE VIRTUAL TABLE IF NOT EXISTS brain_fts USING fts5(path UNINDEXED, title, body, tags, tokenize='porter unicode61')`

`hash` = sha256 of full file content; incremental `syncVault` only reparses changed/new files, deletes vanished/excluded paths, then rebuilds `brain_links` and resolves `to_path` case-insensitively against active note titles. `reindexVault` clears all three tables and forces a full sync. Missing vault folder = empty sync (no mkdir).

`brain_links` stores one row per (source note, unique link target title) as written (alias/heading stripped). Resolution is case-insensitive title match; unresolved links keep `to_path IS NULL` (shown in outgoing as unresolved; never become graph edges).

### Core modules

- `lib/brain/format.ts` (pure, no fs): frontmatter parse/serialize, raw-frontmatter body replacement, wikilink/tag extraction (fenced code excluded), title derivation, filename sanitizer, vault-relative path builder, and path safety helpers (`normalizeVaultPath`, `isSafeVaultPath`).
- `lib/brain/store.ts`: DB types + `syncVault`, `reindexVault`, `searchNotes`, `listNotes`, `getNote`, `getGraph`, `makeExcerpt`, `ftsTokens`. FTS queries tokenize input to alphanumerics and quote each token joined by `OR` (immune to FTS syntax injection); empty token list returns no results.
- `lib/brain/notes.ts`: `createBrainNote(db, vaultPath, input, actor)` — validates type/scope, derives scope default `room` when actor has a room else `global`, clamps confidence, unique title, auto-links (explicit `links` to existing titles + top 3 FTS matches of the title, minus already-linked), atomic write, sync, emit `brain.note.created`. `updateNoteBody(db, vaultPath, path, body)` — indexed note only, preserves raw frontmatter, atomic write, sync, emit `brain.note.updated`. Both return updated data; errors carry user-readable messages for tool/API mapping.
- `lib/brain/watcher.ts`: `ensureBrainService(db)` — compares settings `vaultPath` with active path; creates vault dir, syncs, starts debounced recursive `fs.watch` (unref'd) unless disabled (`AI_OFFICE_NO_WATCH=1`, `VITEST`, `NODE_ENV=test`); restarts on path change. Watcher-triggered sync with `changed > 0` emits `brain.vault.changed`. `stopBrainService()` for cleanup.
- `lib/tools/brain.ts`: `brainReadTool` (`brain_read`: optional `id` for full note; otherwise `query`, `scope: all|global|room|agent` default all, `limit` default 5) and `brainWriteTool` (`brain_write`: required `type` in fact|correction|procedure|preference and `content`; optional `confidence` 0–1 default 0.7, `scope` enum default room, `title`, `links: string[]`). Auto-run. Added to `M1_TOOLS`; skill allowlist UI lists them.
- `lib/orchestrator.ts`: after skills/room goal, query ambient Brain context (`searchNotes` with `scope: "ambient"` = global + current room + own agent, limit 5) from task title/description and append a `## Brain context (relevant notes from the shared vault)` block (title, type, confidence, excerpt, path) to the system prompt when non-empty. Read-only against DB (no vault folder creation in tests).
- `lib/events.ts`: `OfficeEvent` gains optional `path?: string`. Event types: `brain.note.created`, `brain.note.updated`, `brain.reindexed`, `brain.vault.changed` (with `roomId`/`taskId`/`path` where available).
- `instrumentation.ts`: at server start also calls `ensureBrainService(db)` (skipped during `phase-production-build`; errors logged, never block startup).

### API routes (`app/api/brain/`)

All call `ensureBrainService(getDb())` first; JSON errors `{error}` with 400 (bad input/path), 404 (unknown note), 500 caught.

- `GET /api/brain/graph` → `{vaultPath, nodes, edges, counts, totals}`; node = summary fields + `degree`; `edges` = resolved links among active notes as `{source, target}` paths; `counts` keyed by region (`frontal|parietal|temporal|occipital|cerebellum`) using type→region; `totals = {notes, links: edges.length}`.
- `GET /api/brain/notes?q&type&room&tag&limit` → `{notes: BrainNoteSummary[]}`; with `q` uses ranked FTS search (default limit 20, max 100); without `q` lists by updated desc (default 50, max 200). `room` filters provenance room slug.
- `GET /api/brain/note?path=` → `{note, outgoing: {title, path|null}[], backlinks: {path, title}[]}`.
- `PATCH /api/brain/note?path=` body `{body: string}` → updated detail (same shape).
- `POST /api/brain/reindex` → `SyncResult {notes, links, changed}`; emits `brain.reindexed`.

Path safety: `isSafeVaultPath` rejects backslash escapes to absolute paths, `..`/`.` segments, leading-dot segments, empty segments, non-`.md`. fs access resolves under vault realpath and rejects symlink/junction escapes (`resolveVaultFile` helper in notes.ts) — mirroring `tools/files.ts`.

### UI (`components/views/`, `components/shell/`, `app/globals.css`)

- `BrainView.tsx` owns data (`/api/brain/graph`, `/api/brain/note`, `/api/brain/notes`), modes `atlas | graph | notes`, selected note + detail, note panel (open/edit), dimmed regions, Notes filters, SSE refresh on `brain.*` events, initial `noteRequest` prop from AppShell/palette.
  - Topbar crumb style switched to three mode buttons: Atlas / Graph / Notes (same `.seg.crumb` look as mock).
  - Region panel: real counts per region, toggles dim nodes/edges in Atlas and Graph. Hidden in Notes mode.
  - Peek card (mock `.notepeek`, bottom-left) in Atlas/Graph when a note is selected: meta line, title, excerpt, tag chips, filed-by/source line, "Open note" button (double-click node opens too).
  - Stats bottom-right (mock `.officestats`): `N notes · M links` + vault path + Reindex button (Notes mode toolbar also has Reindex + search input + type/room/tag filters).
  - Note panel overlay: rendered Markdown body, meta, tags, outgoing links (resolved clickable, unresolved plain), backlinks (clickable), source task, Edit → textarea + Save/Cancel → `PATCH`. Wikilink clicks navigate within panel. Errors shown inline.
  - Empty states: when vault empty show vault path + guidance (agents file via `brain_write`; edit files in Obsidian; open in Obsidian).
- `BrainScene.tsx`: hologram GLB rig (existing) + region-projected SVG note nodes/real link edges ported from mock projection math. Top 120 notes by degree/confidence displayed; top 6 hubs always labelled, others on hover; click selects, double-click opens; selected ring; dimmed regions opacity .1; behind-brain opacity .18; edges opacity .15 when dimmed/behind. Reduced-motion: static rotation, no bob.
- `BrainGraph.tsx`: deterministic force-directed SVG layout (repulsion + link springs + centering, ~120 iterations) over same capped node set; real edges; same color/label/select/dim/selected behavior.
- `MarkdownView.tsx`: safe React renderer for headings, fenced code, inline code, bold/italic, bullet/ordered lists, blockquotes, paragraphs, http(s) autolinks, `[[wikilinks]]` (clickable when resolved), `#tags` chips.
- `brain-ui.ts`: shared client types (`BrainSummary`, region meta incl. colors/labels/type mapping, room name map helpers).
- `SearchPalette.tsx`: debounced `/api/brain/notes?q=&limit=5` when query non-empty → "Brain notes" group; selecting calls new `onOpenNote(path)` prop. Placeholder "Search tasks, notes, agents, rooms…".
- `AppShell.tsx`: `openNote(path)` sets view brain + `noteRequest {path, nonce}` + URL `?tab=brain&note=<path>`; initial `note` URL param seeds request; navigating away clears request. Passes `noteRequest` to BrainView and `onOpenNote` to palette.
- `CustomizeView.tsx`: built-in skill tool allowlist checkboxes gain `brain_read`, `brain_write`.
- `app/globals.css`: port needed mock CSS (`.bnode`, `.nlbl`, `.glowpulse`/`pulseGlow`, `.notepeek`, graph/panel overlays, editor textarea) consistent with existing tokens.

## Testing strategy

- Unit: format parse/serialize round-trip, tags/wikilinks/code-fence exclusion, title derivation, filename sanitization (Windows illegal/reserved), path safety, FTS query sanitization, ranking confidence/recency, sync incremental/external-edit/delete/archive-skip/plain-Obsidian-note, reindex, link resolution/backlinks, graph counts/edges.
- Tool/orchestrator: `brain_write` creates vault file + index + auto-links + unique titles + office event; `brain_read` excerpt/full-note/scope filtering; ambient context injection via fake adapter (captures system message; other room notes excluded); bad args → tool errors, no writes.
- API: route handlers against temp DB + temp vault (`AI_OFFICE_DB`, `AI_OFFICE_VAULT`, VITEST disables watcher): graph/notes/note/patch/reindex shapes, filters, traversal rejection 400, unknown 404, body edit reindexes and preserves frontmatter.
- Browser pass (dev server + demo vault env): all Brain modes with real notes, select/peek/open/edit/reindex, palette note search, existing six tabs still render with no console errors.

## Material trade-offs / calls

- Index excludes non-active statuses and `_archive/` outright (simpler than index-then-filter; unhiding requires status edit + reindex, which the watcher does automatically).
- UI displays at most 120 notes in Atlas/Graph for layout/perf; store/search/API are uncapped. Real vaults beyond 120 still list all notes in Notes mode.
- Manual editing saves body only; title rename/delete happen in Obsidian (keeps filename = title invariant and avoids rename cascades through wikilinks).
- Brain vault dir is created at server startup (service init), not during read-only unit paths.
- No new npm dependencies (no chokidar, d3-force, or Markdown library).
