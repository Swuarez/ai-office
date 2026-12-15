# AI Office — Rust Cutover + M4–M7 Design

Date: 2026-12-15
Status: Approved direction (user directive: migrate off Next/Node sidecar, build M4–M6 on the new stack, polish UI/UX, automate).

## Architecture

```
Tauri window ──► http://127.0.0.1:<ephemeral>
                    │
                    ▼
        ai-office-engine (Rust, in-process in Tauri)
        ├── Axum HTTP API + SSE (/api/events)
        ├── embedded frontend assets (rust-embed, dist/)
        ├── SQLite (rusqlite bundled + FTS5/WAL)
        ├── Orchestrator (tokio tasks, provider streaming, tools, MCP)
        ├── Approval gate + ask_user + workspace sandbox
        ├── Brain vault sync, FTS5 search, notes, polling watcher
        └── Librarian curator (non-destructive, logged, undoable)
```

- **One Rust crate** `engine/` (lib + `ai-office-server` bin) owns backend domains. Tauri depends on it as a path crate, binds an ephemeral localhost port, serves the embedded SPA + API, and navigates the window to it. No Node runtime, sidecar exe, or resources are shipped.
- **Frontend**: React 19 + TypeScript + Vite (`src/`), R3F/three for Office + Brain scenes. Dev: Vite on `:1420` proxies `/api` to `127.0.0.1:47821`. Prod: served from Rust.
- **Data dir**: `AI_OFFICE_DATA_DIR` env, else platform data dir for the server binary (`data/` for repo dev), DB `ai-office.db`, defaults for vault (`brain-vault/` in repo dev, `Documents/AI Office/brain-vault` in desktop) and workspace (`workspace/`). Env overrides `AI_OFFICE_DB`, `AI_OFFICE_VAULT`, `AI_OFFICE_WORKSPACE`.
- Existing users' Next-era SQLite schema is migrated forward (same table names/columns; new tables added).

## API parity (M0–M3)

Same routes and JSON shapes as the Next handlers: settings, providers (+test), rooms, agents (+skills/mcp-tools), skills, MCP servers (+connect/toggle), tasks (create/list/detail/cancel/followup), Brain (graph/notes/note/reindex), events SSE, health. IDs/timestamps preserve camelCase JSON.

## M4 — Approvals, questions, sandbox

- Risk classifier by tool: `file_list/file_read/web_fetch/brain_read/brain_write/task_note` = read (auto); `file_write` = write; `shell_run` = exec; `ask_user` = interaction (pauses); unknown = approval.
- Approval row: id, task, agent, tool, arguments, risk, status (`pending/approved/rejected`), created/resolved. Task enters `waiting_approval`; approving executes the tool and resumes; rejecting returns a tool error result so the agent can adapt. Remembered rule = tool + room (optional) auto-approves same tool in that room.
- `ask_user`: task enters `waiting_input`, stores question, UI surfaces question card; answer endpoint appends answer to transcript and resumes loop.
- Workspace tools: `file_write` and `shell_run` (PowerShell `powershell -NoProfile -NonInteractive -Command` on Windows, `sh -c` elsewhere), both confined to workspace (path canonicalization/traversal rejection; shell cwd inside workspace).
- UI: Approvals view lists pending/history with task/room context and approve/reject/remember; Room task detail shows approval/question cards and answer input.

## M5 — Librarian

- Curator settings: auto-run every N new notes (default 10), model/provider override optional; runs via provider adapter; deterministic fallback organizer when no model is configured.
- Pass: normalize frontmatter, add missing links between related notes, merge duplicate/similar notes (never delete content: merged body archived into `_archive/`), rebuild/update `Maps/` notes (one per room, one per type), archive superseded notes, log before/after file snapshots.
- `brain_curator_runs` stores status, summary, change list with content snapshots; undo restores all touched files from snapshots, removes newly created files, and reindexes. Never destructive: archive moves, not deletes.
- UI: Brain view Curator panel with "Organize now", status/last run, change list, Undo.

## M6 — 3D office live events

- Rust emits structured office events over SSE: `task.created`, `task.updated`, `task.event` (status/tool_call/tool_result), `note.deposited` (agent walks to Brain), `note.retrieved`, `task.done`.
- Frontend Office overview: hub + three pods + Brain hologram, live agent robots (shared rigged GLB) walking paths on real task/note events (idle/work/walk/break), deposit animation token from room to Brain on `brain_write`; room view shows live agent roster/task board and links to overview.
- If webgl/model fails, fallback cards keep functionality.

## M7 — Polish + automation

- Skill-guided UI/UX pass: clearer hierarchy, consistent tokens, improved empty/loading/error states, keyboard/focus accessibility, motion transitions, cost/token meter, connection/status badge, reindex/recovery controls, responsive layout.
- Duplicate Customize nav entry removed (single destination in primary sidebar; footer removed).
- Developer automation: `npm run verify` (frontend tests + tsc + Vite build + cargo test/check), `npm run dev:all` launcher, `npm run smoke` (boots backend, health + core API flow), GitHub Actions CI workflow (no release/installer). Product automation includes Brain watcher, auto-curator threshold, crash/restart requeue, remembered approval rules.

## Non-goals / guardrails

- No installer build and no release publish without fresh explicit approval.
- Single-user local app; API binds 127.0.0.1 only.
