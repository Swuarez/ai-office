# AI Office M3 — Brain Vault Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A real Obsidian-compatible Brain vault on disk with an FTS5 index, instant filing/retrieval tools, ambient Brain context in every task run, a watcher/Reindex service, and the live Brain UI (Atlas nodes on the hologram, force-directed graph, notes browser with rendered Markdown, backlinks, editing, and ⌘K note search).

**Architecture:** Markdown files are canonical; `lib/brain/format.ts` parses/serializes them, `lib/brain/store.ts` maintains `brain_notes` / `brain_links` / `brain_fts` incrementally, `lib/brain/notes.ts` writes files atomically and auto-links, `lib/brain/watcher.ts` keeps the index fresh. Tools and the orchestrator consume the store; `/api/brain/*` routes feed the ported Brain view and palette.

**Tech Stack:** Existing Next.js 16 + React 19 + TypeScript + `node:sqlite` (FTS5 verified working with `porter unicode61`) + R3F/three + vitest. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-15-m3-brain-vault-design.md` (master: `docs/superpowers/specs/2026-12-13-ai-office-design.md` §7.5, §7.10, §10 M3)

## Global Constraints

- No new npm dependencies.
- Vault is source of truth; SQLite index is rebuildable (`reindexVault` clears + full sync).
- Frontmatter written by agents in order: `type, scope, room, agent, confidence, source_task, status, created`; report confidence clamped 0–1; titles = filename basename, globally unique (` 2`, ` 3` suffix on collision); filename sanitized for Windows.
- Vault scans skip dot-directories, `_archive/`, non-`.md`, files > 1 MB, and notes with frontmatter `status` ≠ `active`. Missing vault dir → empty sync (no mkdir). Plain notes without frontmatter index as `fact`/`global`/confidence 0.5/`active`, created = file mtime.
- FTS query tokens are `[\p{L}\p{N}_]+` quoted and joined with OR; empty token list → no results; never throw on punctuation/operator input.
- Ranking: score = bm25 relevance × confidence × recency (`0.5 + 0.5 * exp(-ageDays/60)`), computed in JS over up to 200 FTS candidates.
- File writes atomic (temp + rename) and confined to vault realpath; API rejects unsafe paths with 400; unknown note 404.
- Tools `brain_read` / `brain_write` auto-run and are appended to `M1_TOOLS`; skill allowlist UI lists them.
- Watcher: debounced recursive `fs.watch`, unref'd; disabled when `AI_OFFICE_NO_WATCH=1`, `VITEST`, or `NODE_ENV=test`; emits `brain.vault.changed` when a watcher sync reports `changed > 0`.
- `instrumentation.ts` skips Brain service init when `NEXT_PHASE === "phase-production-build"`.
- Existing tests (116) stay green; new tests use temp dirs and `:memory:` DBs, never write project `brain-vault/`.

## Review Focus

1. Malformed or Obsidian-edited Markdown (no/partial/broken frontmatter, CRLF, missing vault dir) must still index or degrade gracefully without crashing sync/API. Test in Task 1.
2. Path traversal / absolute / Windows-reserved title / duplicate title on write and edit must never escape the vault or create ambiguous wikilinks. Tests in Task 1 (sanitize) and Task 2 (create collision/reserved, update traversal).
3. FTS operator/quotes input (`"login" AND (test)* OR -x`) must not throw SQL errors and should match tokenized words. Test in Task 1.
4. Non-active, `_archive/`, non-md, dot-dir, >1 MB files must never appear in search/list/graph, and external deletion/rename must remove stale index rows. Test in Task 1.
5. Ambient Brain context must include only global + current room + own agent notes (never another room's room-scoped note) and never create the vault folder in tests. Test in Task 2.

## File Structure

- `lib/db.ts` — add 3 Brain migrations (`brain_notes`, `brain_links` + index, `brain_fts` virtual table).
- `lib/brain/format.ts` (new) — pure parsing/serialization/path safety helpers.
- `lib/brain/store.ts` (new) — sync/reindex, FTS search, list/detail/graph, excerpts.
- `lib/brain/notes.ts` (new) — `createBrainNote`, `updateNoteBody`, `resolveVaultFile`; atomic writes + auto-links + events.
- `lib/brain/watcher.ts` (new) — `ensureBrainService`, `stopBrainService`.
- `lib/tools/brain.ts` (new) — `brainReadTool`, `brainWriteTool`; `lib/tools/index.ts` append both.
- `lib/events.ts` — `OfficeEvent.path?`.
- `lib/orchestrator.ts` — ambient Brain context block.
- `instrumentation.ts` — start Brain service at server start.
- `app/api/brain/graph/route.ts`, `app/api/brain/notes/route.ts`, `app/api/brain/note/route.ts`, `app/api/brain/reindex/route.ts` (new).
- `components/views/brain-ui.ts`, `BrainScene.tsx` (rewrite), `BrainGraph.tsx`, `MarkdownView.tsx`, `BrainView.tsx` (rewrite); `components/views/CustomizeView.tsx` (tool list); `components/shell/SearchPalette.tsx`, `AppShell.tsx`; `app/globals.css`.
- Tests: `tests/brain-format.test.ts`, `tests/brain-vault.test.ts`, `tests/brain-tools.test.ts`, `tests/brain-api.test.ts`.

---

### Task 1: Note format + vault index + FTS search

**Files:** Modify `lib/db.ts`; create `lib/brain/format.ts`, `lib/brain/store.ts`; tests `tests/brain-format.test.ts`, `tests/brain-vault.test.ts`.

**Interfaces (produces):**
- format: `NoteType`, `NoteScope`, `RegionKey`, `NOTE_TYPES`, `WRITABLE_TYPES`, `normalizeType`, `normalizeScope`, `noteRegion(type): RegionKey`, `parseFrontmatter(source): {frontmatter: Record<string,string|string[]>, body: string}`, `splitFrontmatterRaw(source): {raw: string|null, body: string}`, `replaceNoteBody(source, body): string`, `serializeFrontmatter(fields): string`, `extractWikilinks(body): string[]`, `extractTags(body, fmTags?): string[]`, `titleFromContent(content): string`, `sanitizeNoteFilename(title): string`, `normalizeVaultPath(rel): string`, `isSafeVaultPath(rel): boolean`, `vaultRelativePath(scope, ctx, title): string`.
- store: `BrainNoteRow`, `BrainNoteSummary`, `BrainGraphNode`, `BrainGraph`, `BrainLink`, `BrainNoteDetail`, `SyncResult`, `syncVault(db, vaultPath): SyncResult`, `reindexVault(db, vaultPath): SyncResult`, `searchNotes(db, query, opts?): BrainNoteSummary[]`, `listNotes(db, filter?): BrainNoteSummary[]`, `getNote(db, path): BrainNoteDetail | undefined`, `getGraph(db): BrainGraph`, `makeExcerpt(body, terms, maxLen?): string`, `ftsTokens(query): string[]`.

**Tests:** format round-trip/CRLF/no-frontmatter/block tags; wikilink alias+heading, fenced code ignored; tags inline+fm; title derivation; sanitation (`a/b:c*?`, `.hidden`, `CON`, long, empty); path safety; sync indexing/exclusions/incremental/external edit/delete/reindex; plain Obsidian note defaults; malformed frontmatter; FTS punctuation safety; confidence/recency ranking; scope/room/agent/ambient filters; backlinks + unresolved outgoing; graph counts/edges; excerpt.

- [x] Step 1: RED tests. Step 2: run RED. Step 3: implement format + migrations + store. Step 4: GREEN (`npx vitest run tests/brain-format.test.ts tests/brain-vault.test.ts`). Step 5: commit `feat: brain vault format, index, and FTS search`.

### Task 2: Brain tools + note writing/editing + ambient context

**Files:** Create `lib/brain/notes.ts`, `lib/tools/brain.ts`; modify `lib/tools/index.ts`, `lib/orchestrator.ts`, `lib/events.ts`; tests `tests/brain-tools.test.ts` (extends orchestrator coverage).

**Interfaces:**
- notes: `createBrainNote(db, vaultPath, input: {type, content, title?, confidence?, scope?, links?}, actor: {room?: string|null, agent?: string|null, taskId?: string|null}): {path, title, related: string[]}`; `updateNoteBody(db, vaultPath, path, body): BrainNoteDetail`; `resolveVaultFile(vaultPath, rel): string` (throws on escape). Errors are `Error` with readable messages.
- tools: `brainReadTool`, `brainWriteTool` appended to `M1_TOOLS`; `ToolContext` unchanged (room/agent/taskId derived from `getTask`+`getAgent`+`getRoom`).
- events: `OfficeEvent.path?: string`; `createBrainNote` emits `brain.note.created` (`roomId`, `taskId`, `path`), `updateNoteBody` emits `brain.note.updated` (`roomId`, `path`).
- orchestrator: system prompt gains `## Brain context (relevant notes from the shared vault)` block when `searchNotes(db, title + description, {scope: "ambient", room: room?.slug, agent: agent.name, limit: 5})` returns notes; lines `- <title> [<type>, confidence <x>] — <excerpt> (path: <path>)`; no fs/vault creation in orchestrator.

**Tests:** create global/room/agent notes (folders, frontmatter, title uniqueness ` 2`, reserved/illegal title sanitation, auto-links appended `Related: [[...]]`, explicit links validated, invalid type/scope errors, confidence clamp); update body preserves raw frontmatter, rejects traversal/unknown path; `brain_read` result/scope/full-by-id/limit/errors; `brain_write` success/errors/event; orchestrator ambient context injected via fake adapter captures system prompt, excludes other room note, and skips block when vault empty; external file not in index is synced when brain tool runs? (tools sync read/write).

- [x] Step 1: RED tests. Step 2: run RED. Step 3: implement notes/watcher-less tools/orchestrator/events. Step 4: GREEN. Step 5: commit `feat: brain tools, note filing, ambient brain context`.

### Task 3: Brain API routes + watcher service + startup wiring

**Files:** Create `lib/brain/watcher.ts`, `app/api/brain/graph/route.ts`, `app/api/brain/notes/route.ts`, `app/api/brain/note/route.ts`, `app/api/brain/reindex/route.ts`; modify `instrumentation.ts`; test `tests/brain-api.test.ts`.

**Interfaces:**
- watcher: `ensureBrainService(db): {vaultPath: string}`; `stopBrainService(): void`.
- routes (all `ensureBrainService(getDb())` first, errors `{error}`): graph shape `{vaultPath, nodes, edges, counts, totals}`; notes `{notes}` (q→search default 20/max 100; no q→list default 50/max 200; filters type/room/tag); note GET `{note, outgoing, backlinks}` 400 unsafe path / 404 unknown; note PATCH `{body}` → detail, 400 invalid, 404 unknown; reindex POST → SyncResult + emit `brain.reindexed`.
- instrumentation: after `kickAllRooms`, `ensureBrainService(db)` in its own try/catch, skipped when `NEXT_PHASE === "phase-production-build"`.

**Tests:** API against temp `AI_OFFICE_DB` + `AI_OFFICE_VAULT` (VITEST disables watcher): graph empty then populated after reindex; notes q/filters; PATCH edit reindexes & searchable & preserves frontmatter; traversal path 400; unknown 404; reindex endpoint counts + `brain.reindexed` event; settings vaultPath change picked up by `ensureBrainService` (write settings via `setSettings`, call ensureBrainService, new dir indexed) — without watcher.

- [x] Step 1: RED tests. Step 2: run RED. Step 3: implement watcher + routes + instrumentation. Step 4: GREEN. Step 5: commit `feat: brain API routes, vault watcher, startup service`.

### Task 4: Brain UI — Atlas nodes, Graph, Notes browser, note panel, palette search

**Files:** Create `components/views/brain-ui.ts`, `components/views/BrainGraph.tsx`, `components/views/MarkdownView.tsx`; rewrite `components/views/BrainScene.tsx`, `components/views/BrainView.tsx`; modify `components/shell/SearchPalette.tsx`, `components/shell/AppShell.tsx`, `components/views/CustomizeView.tsx`, `app/globals.css`.

**Interfaces:**
- `BrainView` props: `{noteRequest?: {path: string; nonce: number} | null}`.
- `SearchPalette` new prop `onOpenNote(path: string)`; debounced fetch `/api/brain/notes?q=&limit=5` when open & query non-empty; rows group `Brain notes`.
- `AppShell`: `openNote(path)` sets view brain, `noteRequest {path, nonce}`, URL `?tab=brain&note=<path>`; initial URL `note` seeds request; `go()` to non-brain clears request; placeholder updated.
- `BrainScene` (Atlas): props `{nodes, edges, dimmed, selectedPath, onSelect, onOpenNote}`; hologram + SVG projected note nodes/edges (top 120 by degree/confidence; 6 hubs labelled; click select, double-click open; dim/behind/selected states; reduced motion static). `BrainGraph`: deterministic force SVG. `MarkdownView`: safe React markdown + clickable wikilinks/tags.
- `BrainView`: modes Atlas/Graph/Notes; region panel counts & dims; peek card; stats + Reindex; Notes search/type/room/tag filters; note panel with rendered Markdown, outgoing/backlinks navigation, Edit textarea Save/Cancel; SSE refresh on `brain.*`; empty states; errors.
- Customize built-in tool allowlist adds `brain_read`, `brain_write`.

**Verification:** `npm run build` + `npm run tsc` typecheck (build covers). Browser manual pass (demo vault via `AI_OFFICE_VAULT`, dev server): Atlas nodes/peek/open, Graph nodes/edges, Notes search/filter/edit/reindex persistence, palette note search navigation, region dim; all six tabs render, no console errors. No unit tests for R3F/SVG view.

- [x] Step 1: implement shared types + CSS + MarkdownView. Step 2: BrainScene Atlas rewrite + BrainGraph. Step 3: BrainView + AppShell + SearchPalette + Customize tool list. Step 4: build green; browser pass + fix findings (incl. shared global event bus/watcher across Next bundles; `tests/events.test.ts`). Step 5: commit `feat: Brain vault UI - atlas nodes, graph, notes, editing, palette search`.

### Task 5: Verification gate

- [x] Step 1: `npm test` all green + `npm run build` + `cargo check` untouched (desktop side unaffected). Step 2: browser smoke with demo vault (create via API/tool or seeded files), verify live watcher pick-up of external file edit (dev server, non-VITEST) and Reindex button. Step 3: clean demo artifacts (`renders/` temp vault is gitignored; stop dev server; leave `brain-vault/` default untouched/empty or remove test seed). Step 4: commit fixes, update master spec status notes if needed, push `origin main` if clean. Completed 2026-12-15: 161 tests passing, production build green, live watcher refresh + empty vault verified; shared process-wide event bus/watcher fix included.
