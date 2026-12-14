# AI Office M1 — Rooms, Tasks, Agent Loop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rooms with task boards where a seeded agent claims a task, runs the provider/tool loop with four read-only built-in tools, and posts results — with live SSE updates in the UI.

**Architecture:** New SQLite tables (`rooms`, `agents`, `tasks`, `task_events`) seeded idempotently at DB open. `lib/tools/` implements built-ins behind one `ToolDef`/`ToolResult` contract; `lib/orchestrator.ts` runs the spec §7.2 loop against a `ProviderAdapter` (extended in M1 with a `tools` option and correct tool-call wire formats); REST + one SSE endpoint expose state; the room page is a client component refetching on SSE events.

**Tech Stack:** Existing M0 stack (Next.js 16, React 19, better-sqlite3) + `@mozilla/readability` + `linkedom` for `web_fetch` extraction. Vitest.

**Spec:** `docs/superpowers/specs/2026-12-13-ai-office-design.md` (§7.2 lifecycle/loop/guards, §7.8 room workspace, §7.9 data model, §7.10 built-in tools, §10 M1) + M0 plan rulings (adapter `opts.signal`, secret hygiene).

**Scope:** M1 only. Agent CRUD/skills/MCP = M2 (M1 seeds one default agent per room, read-only display). Brain tools = M3 (loop's Brain retrieve/deposit steps are skipped in M1 — no `brain_*` calls yet). Approvals, `file_write`, `shell_run`, `ask_user` = M4 (M1 statuses `waiting_*` unused). 3D = M6 (board is 2D UI only).

## Global Constraints

- Task states: `queued → assigned → working → done | failed | cancelled` (M1 subset of spec §7.2; `waiting_approval|waiting_input` arrive M4). One active task per agent; optional `agentId` at creation, else first idle agent in the room claims.
- Guards (spec §7.2): max steps per task = `maxStepsPerTask` setting (default 12); max tool calls per step = 8 (M1 pin); per-step provider timeout 120s.
- M1 tools only: `file_list`, `file_read`, `web_fetch`, `task_note` — all risk `read` (auto-run). All file paths confined to the workspace folder; traversal outside is a tool error returned to the agent.
- `web_fetch` decisions (user, 2026-12-14): plain usual fetch — GET, identifying UA `AI-Office/0.1`, 15s timeout, 512KB body cap, HTML → readable text; **no** robots.txt, **no** headless browser, **no** search. Only anti-hammering basics: per-run URL cache (same URL fetched once per task run) + one retry honoring `Retry-After` on 429 (delay capped 5s). Unsupported content types (PDF/binary) → tool error.
- Keys server-side only (M0 rule carries over): task events/transcripts are served only to the local browser UI; provider keys never appear in any payload.
- Model keys/providers from M0: agent `provider_id` nullable in M1; loop resolves agent's provider → its `default_model`; no provider configured → task `failed` with a clear error event, never a hang/crash.

## Review Focus

- Agent loop spinning forever on tool errors → step cap + per-step tool cap must terminate the run as `failed` with the reason on the task. Pinned by test in Task 5.
- Path traversal (`../`, absolute paths, symlinked escapes) via `file_read`/`file_list` → must return tool error, never file contents. Pinned by tests in Task 3.
- `web_fetch` to link-local/metadata or private-range IP-literal hosts (e.g. `169.254.169.254`, `127.0.0.1`, `192.168.x`) chosen by the agent → must be refused before any request. Hostname/DNS-rebinding residual risk accepted for M1 local app, noted here deliberately. Pinned by test in Task 3.
- Provider stream dying mid-loop (network reset, timeout) → task ends `failed` with error event; no zombie `working` tasks, agent frees up and claims next queued task. Pinned by test in Task 5.
- Double-run of the same task (double POST / follow-up races) → runner guard ensures one active run per task; second trigger is a no-op or 409. Pinned by test in Task 5.

## File Structure

- `lib/db.ts` (modify) — append `rooms`, `agents`, `tasks`, `task_events` DDL; call `ensureSeed`.
- `lib/seed.ts` — idempotent seed: 3 rooms, 1 agent per room.
- `lib/rooms.ts` — room list/get-by-slug queries.
- `lib/agents.ts` — agent list-by-room query, idle check helpers.
- `lib/tasks/store.ts` — task CRUD, status transitions, event append/list, claim logic.
- `lib/tools/types.ts` — `ToolDef`, `ToolContext`, `ToolResult`, error helper.
- `lib/tools/files.ts` — workspace confinement + `file_list`/`file_read`.
- `lib/tools/web.ts` — `web_fetch` (polite plain fetch + readability).
- `lib/tools/task-note.ts` — `task_note` (appends event via store).
- `lib/tools/index.ts` — `M1_TOOLS: ToolDef[]` registry.
- `lib/providers/types.ts` (modify) — `streamChat` opts gains `tools?: ToolDefLike[]`.
- `lib/providers/openai-compatible.ts` / `anthropic.ts` (modify) — tool wire formats in/out; `message_start` usage (Anthropic); `stream_options.include_usage` (OpenAI); `listModels` error wrapping.
- `lib/events.ts` — in-process SSE hub (`emit`, `subscribe`).
- `lib/orchestrator.ts` — `runTask` loop, assignment/claim, cancel registry.
- `app/api/rooms/route.ts`, `app/api/agents/route.ts`, `app/api/tasks/route.ts`, `app/api/tasks/[id]/route.ts`, `app/api/tasks/[id]/followup/route.ts`, `app/api/tasks/[id]/cancel/route.ts`, `app/api/events/route.ts`.
- `app/page.tsx` (modify) — room cards. `app/rooms/[slug]/page.tsx` — room workspace.
- `tests/seed.test.ts`, `tests/tools.test.ts`, `tests/tools-web.test.ts`, `tests/wire-format.test.ts`, `tests/orchestrator.test.ts`, `tests/api-m1.test.ts`.

---

### Task 1: Schema, seed, rooms/agents stores

**Files:**
- Modify: `lib/db.ts` (append DDL to `MIGRATIONS`; call `ensureSeed(db)` after migrations in `openDb`)
- Create: `lib/seed.ts`, `lib/rooms.ts`, `lib/agents.ts`
- Test: `tests/seed.test.ts`

**Interfaces:**
- Produces tables:
  - `rooms(id TEXT PK, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL, goal TEXT, created_at TEXT, updated_at TEXT)`
  - `agents(id TEXT PK, room_id TEXT NOT NULL REFERENCES rooms(id), name TEXT NOT NULL, role TEXT, system_prompt TEXT, provider_id TEXT, model TEXT, color TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT, updated_at TEXT)` — `provider_id`/`model` nullable in M1 (CRUD in M2).
  - `tasks(id TEXT PK, room_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT, status TEXT NOT NULL, assigned_agent_id TEXT, result TEXT, error TEXT, steps_used INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER, output_tokens INTEGER, created_at TEXT, updated_at TEXT)`
  - `task_events(id INTEGER PK AUTOINCREMENT, task_id TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)` — `content` is JSON text; kinds: `note|tool_call|tool_result|status|error|usage`.
- Seed data (idempotent by slug/name, `INSERT OR IGNORE` semantics): rooms `coding`/"Coding"/"Ship working software: code, fixes, and reviews.", `content`/"Content"/"Produce publishable content and social posts.", `research`/"Research"/"Answer questions with sourced evidence." Agents: Coding→`Dev` (role "Developer", color `#8CC4F2`), Content→`Creator` (role "Content writer", `#F7B894`), Research→`Researcher` (role "Researcher", `#8CE0BD`), each with a 2–3 sentence default `system_prompt` (read before answering; concise; cite URLs for web claims).
- Produces: `ensureSeed(db)`, `listRooms(db): RoomRow[]`, `getRoomBySlug(db, slug)`, `listAgentsByRoom(db, roomId)`, `getAgent(db, id)`.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from "vitest";
import { openDb } from "../lib/db";
import { listRooms, getRoomBySlug } from "../lib/rooms";
import { listAgentsByRoom } from "../lib/agents";

describe("seed", () => {
  it("creates 3 rooms with 1 agent each, idempotent across reopens", () => {
    const a = openDb(":memory:");
    expect(listRooms(a).map(r => r.slug)).toEqual(["coding", "content", "research"]);
    expect(listAgentsByRoom(a, getRoomBySlug(a, "coding")!.id)).toHaveLength(1);
    a.close();
  });
  it("reopening a file db does not duplicate seeds", () => {
    const p = join(mkdtempSync(join(tmpdir(), "aoff-seed-")), "db.sqlite");
    openDb(p).close();
    const db = openDb(p);
    expect(listRooms(db)).toHaveLength(3);
    db.close();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- tests/seed.test.ts`
Expected: FAIL (no rooms table / module not found).

- [ ] **Step 3: Implement**

Append the four `CREATE TABLE IF NOT EXISTS` statements to `MIGRATIONS` in `lib/db.ts`; add `ensureSeed(db)` call at end of `openDb`. Implement `lib/seed.ts` (UUIDs via `randomUUID`, ISO timestamps, `INSERT OR IGNORE` on slug for rooms; agents inserted only if room has none). Implement `lib/rooms.ts`/`lib/agents.ts` row-mapping queries.

- [ ] **Step 4: Run tests**

Run: `npm test`
Expected: PASS (prior suites unaffected — note: existing tests use `:memory:`/temp DBs and now also seed; assertions there must still pass).

- [ ] **Step 5: Commit**

```bash
git add lib/db.ts lib/seed.ts lib/rooms.ts lib/agents.ts tests/seed.test.ts
git commit -m "feat: rooms/agents/tasks schema + idempotent seed"
```

### Task 2: Tasks store + claim logic

**Files:**
- Create: `lib/tasks/store.ts`
- Test: `tests/tasks.test.ts`

**Interfaces:**
- Consumes: Task 1 tables, `lib/agents.ts` `getAgent`.
- Produces:
  - `createTask(db, {roomId, title, description?, agentId?}): TaskRow` — status `queued`, or `assigned` if `agentId` given and that agent has no active (`assigned|working`) task; 8-max-active not needed M1 (one per agent enforced here: explicit agentId busy → still `queued` with `assigned_agent_id` preset? **Pin:** explicit agentId sets `assigned_agent_id` regardless; status `assigned` only if idle, else `queued` (claimed later by that agent). No agentId → `assigned_agent_id` null until claim.
  - `claimNextTask(db, agentId): TaskRow | undefined` — oldest `queued` task for the agent's room with (`assigned_agent_id` IS NULL OR = agentId), sets `assigned`+`assigned_agent_id`; returns it. Agent must be idle (no `assigned|working` task) else undefined.
  - `setTaskStatus(db, id, status, patch?)`, `appendEvent(db, taskId, kind, payload: unknown)`, `listEvents(db, taskId, afterId?)`, `listTasksByRoom(db, roomId)`, `getTask(db, id)`, `countActiveByRoom`.
  - `TaskRow` TS type mirroring columns (camelCase).

- [ ] **Step 1: Write the failing test**

Covers: create→queued (no agent), create with idle agent→assigned, create with busy agent→queued preset; claimNext picks oldest matching, refuses when agent busy (has working task), skips tasks preset to another agent; events append/list order; status transitions persist.

- [ ] **Step 2: Run test, verify RED.** Expected: FAIL (module not found).

- [ ] **Step 3: Implement `lib/tasks/store.ts`** per contract. All transitions in single statements/transactions where multi-row.

- [ ] **Step 4: Run tests.** Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/tasks/store.ts tests/tasks.test.ts
git commit -m "feat: tasks store with claim logic"
```

### Task 3: Built-in tools (`file_list`, `file_read`, `web_fetch`, `task_note`)

**Files:**
- Create: `lib/tools/types.ts`, `lib/tools/files.ts`, `lib/tools/web.ts`, `lib/tools/task-note.ts`, `lib/tools/index.ts`
- Modify: `package.json` (add `@mozilla/readability`, `linkedom`)
- Test: `tests/tools.test.ts`, `tests/tools-web.test.ts`

**Interfaces:**
- Produces:
  - `type ToolDef = { name: string; description: string; parameters: Record<string, unknown>; execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> }`
  - `type ToolContext = { workspacePath: string; taskId: string; db: Db; urlCache: Map<string, string>; signal?: AbortSignal }`
  - `type ToolResult = { content: string; isError?: boolean }` — expected failures (missing file, traversal, unsupported type, HTTP error) return `{content, isError:true}`, never throw. Only programmer errors throw.
  - `resolveInsideWorkspace(workspacePath, rel): string` — throws `Error("path outside workspace")` on escape (absolute paths outside, `..` traversal incl. after normalization); symlinks: resolve realpath when target exists and re-check prefix.
  - `file_list {path?: string = ".", glob?: string}` — entries `name/` for dirs, one per line, sorted; cap 500 entries with truncation note. Glob via `node:fs` recursive walk + simple matcher (no new dep: implement `*`/`**`/`?` minimatch-lite or use `fs.glob` Node 26 `globSync` — prefer `node:fs` `globSync` if available, fallback walk).
  - `file_read {path, offset?: number = 1, limit?: number = 2000}` — line-based; returns `N|line` numbered lines; caps: 2000 lines, 100KB returned (note when truncated); binary-ish (NUL in first 8KB) → tool error.
  - `web_fetch {url}` — per Global Constraints: GET with UA `AI-Office/0.1`, `AbortSignal.timeout(15000)` combined with ctx.signal; refuse non-http(s), refuse IP-literal hosts in private/link-local/loopback ranges and `localhost` (tool error, no request made); per-run cache hit returns cached text with prefix `(cached)`; read body via reader with 512KB cap (cancel stream past cap); `content-type` html → Readability+linkedom text; `text/plain|text/markdown` passthrough; other types → tool error; 429/503 → one retry after `Retry-After` seconds (parse int or HTTP-date, cap 5s) else tool error with status; other non-2xx → tool error with status + 200-char snippet. Fetch errors (DNS/refused) → tool error with message.
  - `task_note {text}` — `appendEvent(db, taskId, "note", {text})` + returns `{content: "note recorded"}`.
  - `M1_TOOLS` in `index.ts` = the four defs with JSON-Schema `parameters`.

- [ ] **Step 1: Write failing tests**

`tools.test.ts`: temp workspace fixture file tree; `file_read` lines/offset/limit/truncation; `file_list` glob; traversal `../outside`, absolute outside path, symlink escape → `isError` content matches /outside workspace/; `task_note` appends event. `tools-web.test.ts` (mocked `fetch`): html → extracted text (no tags); text/plain passthrough; 429 → Retry-After retry succeeds second call; second fetch same URL hits cache (fetch called once); >512KB body truncated/cancelled; `http://169.254.169.254/` and `http://127.0.0.1:11434/` refused with zero fetch calls; `application/pdf` → tool error.

- [ ] **Step 2: Run tests, verify RED.** Expected: FAIL (modules/deps missing).

- [ ] **Step 3: Implement** per contract; `npm install @mozilla/readability linkedom`.

- [ ] **Step 4: Run tests.** Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/tools package.json package-lock.json tests/tools.test.ts tests/tools-web.test.ts
git commit -m "feat: built-in tools (files, plain web_fetch, task_note)"
```

### Task 4: Provider tool-calling wire format (+ M0 minors #6/#7/#8)

**Files:**
- Modify: `lib/providers/types.ts`, `lib/providers/openai-compatible.ts`, `lib/providers/anthropic.ts`, `lib/providers/test.ts` (pass no tools — unchanged behavior)
- Test: `tests/wire-format.test.ts`

**Interfaces:**
- `streamChat(cfg, messages, opts?: {signal?, tools?: {name, description, parameters}[]})` — opts extension is additive (M0 ruling).
- Outgoing: OpenAI body gains `tools: [{type:"function", function:{name, description, parameters}}]` and `stream_options:{include_usage:true}` when tools present or always — **pin: always** (usage needed by loop cost accounting; risk: exotic compat servers rejecting unknown fields accepted, documented in code comment). Anthropic body gains `tools: [{name, description, input_schema: parameters}]`.
- Incoming: existing `tool_call` stream events reused (OpenAI `delta.tool_calls`, Anthropic `tool_use` blocks — already accumulated in M0).
- History mapping fixes: Anthropic `role:"tool"` Msg → user message `content:[{type:"tool_result", tool_use_id: toolResultId, content, is_error}]` (group consecutive tool msgs under one user message); OpenAI tool msgs already correct (`role:"tool", tool_call_id`) — verify `content` non-empty (empty string allowed by API).
- Anthropic usage: capture `input_tokens` from `message_start` (`json.message.usage`), `output_tokens` from `message_delta` (M0 minor #7).
- `listModels` both adapters: wrap parse/shape errors in `ProviderError`; guard `Array.isArray(json?.data)` (M0 minor #6). No timeout added (still no caller burden — loop never calls it M1).

- [ ] **Step 1: Write failing tests** (mocked fetch capturing request bodies):
  - OpenAI: tools present in body; `stream_options.include_usage === true`; tool result msg maps to `{role:"tool", tool_call_id}`.
  - Anthropic: `tools` with `input_schema`; tool result msg becomes `tool_result` block with `tool_use_id` + `is_error`; `message_start` usage yields `done.usage.inputTokens`; `listModels` on malformed JSON rejects `ProviderError`.

- [ ] **Step 2: Run tests, verify RED.** Expected: FAIL (no tools in body, usage missing inputTokens, raw SyntaxError).

- [ ] **Step 3: Implement** per contract in both adapters + types.

- [ ] **Step 4: Run tests.** Expected: PASS (M0 provider tests still green — canned streams must now include real `message_start` shape where asserted).

- [ ] **Step 5: Commit**

```bash
git add lib/providers tests/wire-format.test.ts
git commit -m "feat: provider tool-calling wire formats + usage fixes"
```

### Task 5: Orchestrator loop + SSE hub

**Files:**
- Create: `lib/events.ts`, `lib/orchestrator.ts`
- Test: `tests/orchestrator.test.ts`

**Interfaces:**
- Consumes: Task 2 store, Task 3 `M1_TOOLS`, Task 4 adapter opts, settings (`maxStepsPerTask`, `workspacePath`).
- Produces:
  - `lib/events.ts`: `emitOfficeEvent(e: {type: string; roomId?: string; taskId?: string})`, `subscribeOfficeEvents(fn): unsubscribe` — in-process Set of listeners.
  - `runTask(db, taskId, deps?: {adapterFor?: (cfg) => ProviderAdapter}): Promise<void>` — the loop:
    1. Guard: in-process `runningTasks` Set; if present, return immediately (no-op). Add/remove in finally. Register `AbortController` in `runningControllers` map (for cancel).
    2. Load task+agent+room; resolve provider: agent.provider_id row else first enabled provider; model = agent.model ?? provider.default_model. Missing → status `failed`, error event `No provider configured — add one in Settings.`, emit, then `claimNextTask` for that agent (it is idle now), return.
    3. Claim path: caller (API) sets `assigned`; `runTask` sets `working` (+status event) at start. (Tasks in `queued` are started by `kickRoom` — see below.)
    4. Messages: `[{system: agentPrompt}, {user: title + "\n\n" + description}]`; follow-up runs: insert digest user msg `Previous run transcript:\n<events rendered, tool results truncated 500c>`.
    5. Loop step < maxSteps: `streamChat(cfg, messages, {signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120000)]), tools: M1_TOOLS})` — collect text (append `text` event? M1: accumulate final text only, plus emit nothing per-token) and toolCalls. If controller aborted → status `cancelled`, event, cleanup, claim next, return.
    6. No toolCalls → final: status `done`, `result` = collected text, usage totals saved, events emitted, claim next for agent, return.
    7. ToolCalls (cap 8/step; excess → tool error result `too many tool calls in one step`): for each, append `tool_call` event, execute with ctx (workspace from settings, fresh per-run `urlCache`), append `tool_result` event (`isError` flag), push assistant toolCalls msg + tool result msgs to history. `task_note` events already persisted by the tool itself.
    8. Steps exhausted → `failed`, error `step limit reached (N)`, claim next.
    9. ProviderError/other throw → `failed`, error event with message, claim next. Never throws to caller.
  - `kickRoom(db, roomId, deps?)`: for each idle seeded-enabled agent in room, `claimNextTask` → if task claimed, `void runTask(...)` (fire-and-forget). Called after task creation, follow-up, cancel, and every run completion (agent freed).
  - `cancelTask(db, taskId)`: if `queued|assigned` → set `cancelled` directly (+event). If `working` → abort controller; loop notices at next step boundary (streamChat signal aborts promptly) and finalizes `cancelled`.
  - All status transitions emit office events `{type:"task.updated", roomId, taskId}`; event appends emit `{type:"task.event", ...}`.

- [ ] **Step 1: Write failing tests** (fake adapter via `deps.adapterFor`, in-memory DB):
  - Happy path: fake adapter first yields tool_call `file_list`, then final text → task `done`, result persisted, events contain tool_call+tool_result, agent idle after.
  - Step cap: fake adapter always demands a tool → after 12 steps task `failed` /step limit/.
  - Provider throws mid-loop → `failed`, error event, next queued task for same agent claimed and run (status leaves queued).
  - No provider configured → `failed` with clear error, no hang.
  - Double `runTask` concurrent → adapter call count proves single run.
  - Cancel while working → status `cancelled`.
  - Follow-up: done task, `runTask` again with digest — fake adapter receives prior context (assert second-run messages contain first result text).

- [ ] **Step 2: Run tests, verify RED.** Expected: FAIL (modules missing).

- [ ] **Step 3: Implement** per contract. Keep loop code in one function with small helpers; no classes.

- [ ] **Step 4: Run tests.** Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/events.ts lib/orchestrator.ts tests/orchestrator.test.ts
git commit -m "feat: orchestrator loop, claim/cancel, SSE hub"
```

### Task 6: API routes (rooms, agents, tasks, SSE)

**Files:**
- Create: `app/api/rooms/route.ts`, `app/api/agents/route.ts`, `app/api/tasks/route.ts`, `app/api/tasks/[id]/route.ts`, `app/api/tasks/[id]/followup/route.ts`, `app/api/tasks/[id]/cancel/route.ts`, `app/api/events/route.ts`
- Test: `tests/api-m1.test.ts`

**Interfaces:**
- Consumes: Tasks 1–5.
- Routes (all open/close DB per request, M0 pattern):
  - `GET /api/rooms` → `{rooms: [{id, slug, name, goal, agents: [{id,name,role,color,status}], openTaskCount, activeTaskCount}]}` — agent `status` derived: `working` if assigned a `working` task else `idle` (M1 simplification of spec agent states; full state machine animates in M6).
  - `GET /api/agents?room=<slug>` → `{agents: [...]}` (same public shape, no prompt/provider internals leaked beyond name/role/color/status).
  - `POST /api/tasks {roomSlug, title, description?, agentId?}` → validate title non-empty, room exists (400s); creates task, `kickRoom`, 201 task public shape.
  - `GET /api/tasks?room=<slug>` → tasks newest-first (public shape: id/title/description/status/agent/result/error/steps/timestamps; events NOT included).
  - `GET /api/tasks/[id]` → `{task, events: [{id, kind, content(parsed), createdAt}]}`; 404 unknown.
  - `POST /api/tasks/[id]/followup {text}` → only from `done|failed|cancelled` (else 409); appends `note` event kind `followup` with text, resets status `queued`, clears error (keeps result), `kickRoom`; returns task.
  - `POST /api/tasks/[id]/cancel` → `cancelTask`; returns task (working tasks finalize async — response may still show `working`; UI refetches on SSE).
  - `GET /api/events` SSE: headers `text/event-stream`, no-cache; subscribes via `subscribeOfficeEvents`, sends `event: office\ndata: <json>`; initial `: connected` comment; unsubscribe + `req.signal` abort cleanup on disconnect. (No `?room` filter in M1 — clients filter; payloads are tiny.)

- [ ] **Step 1: Write failing tests**: POST task (no provider in DB) → 201 then task soon `failed`/"No provider configured" via GET detail (runner is async — poll with timeout in test or await `kickRoom` completion seam: tests may call `runTask` directly instead of relying on fire-and-forget timing; route test asserts 201 + queued/assigned shape, orchestrator tests cover completion). Followup on working task → 409. Blank title → 400. Unknown room → 400. GET rooms returns 3 seeded with agents. Cancel queued task → `cancelled`.

- [ ] **Step 2: Run tests, verify RED.** Expected: FAIL (404 routes).

- [ ] **Step 3: Implement** routes per contract.

- [ ] **Step 4: Run tests.** Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add app/api tests/api-m1.test.ts
git commit -m "feat: M1 API routes + SSE events endpoint"
```

### Task 7: Room workspace UI

**Files:**
- Modify: `app/page.tsx` (room cards with live counts, link to `/rooms/[slug]`)
- Create: `app/rooms/[slug]/page.tsx`

**Interfaces:**
- Consumes: Task 6 API + SSE.
- Home: fetch `/api/rooms`; cards show name, goal, agents (name+status dot), open/active counts; link `/rooms/<slug>`.
- Room page (client): header (room name, goal, back link); left column agent roster (color dot, name, role, Working/Idle); main column: new-task form (title, description, optional agent select from room agents), task list grouped simply (Active section: queued/assigned/working; History: done/failed/cancelled) with status chips; selecting a task shows detail panel: title/description, status, transcript (events rendered: note text, tool call `name(args)`, tool result truncated with error styling, status/error lines), result block, error block, follow-up textarea+button (terminal tasks only), Cancel button (queued/assigned/working only).
- Live behavior: `EventSource("/api/events")` → on any office event, refetch rooms/tasks/detail as relevant (simple: refetch all visible data; M1 scale fine). Cleanup on unmount. No polling fallback (SSE is local, reliable).
- Unknown slug → `notFound()`.

- [ ] **Step 1: Implement** pages per contract (single client component file for room page; keep components inline in the file).

- [ ] **Step 2: Verify in browser**

Run: `npm run dev`; open `/`, click Coding room.
Expected: room page renders seeded agent; create a task (no provider configured) → task appears, transitions to failed with "No provider configured" in detail; add a dummy provider in Settings, create another task → transcript shows the 401 tool/provider error path ending failed (or done if a real key is configured by hand). SSE: starting a second task updates the list without manual refresh.

- [ ] **Step 3: Commit**

```bash
git add app/page.tsx app/rooms
git commit -m "feat: room workspace UI with live task board"
```

### Task 8: Validation polish (M0 minor #5) + M1 verification gate

**Files:**
- Modify: `app/api/providers/route.ts`, `app/api/settings/route.ts` (trim checks)
- Test: extend `tests/api.test.ts`

**Interfaces:**
- `POST /api/providers`: `name`/`defaultModel` trimmed non-empty (400 otherwise), stored trimmed; empty-string `baseURL` → `null`.
- `PUT /api/settings`: paths stored trimmed (blank-after-trim still 400 as before); `maxStepsPerTask` must be a positive integer (`Number.isInteger`).

- [ ] **Step 1: Write failing tests** for the three behaviors above.

- [ ] **Step 2: Run tests, verify RED.**

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run tests + build**

Run: `npm test && npm run build`
Expected: all PASS; build green.

- [ ] **Step 5: Smoke**: `npm run start` (background); curl: GET `/api/rooms` (3 rooms), POST task to coding (201), GET task detail (events present, eventually failed/no-provider), GET `/api/events` receives headers + initial comment (curl -N with short timeout acceptable). Stop server.

- [ ] **Step 6: Commit**

```bash
git add app/api/providers/route.ts app/api/settings/route.ts tests/api.test.ts
git commit -m "feat: input validation polish + M1 verification"
```

---

## Self-Review Notes

- Spec coverage: §10 M1 → Tasks 1–8. §7.2 lifecycle/guards → Tasks 2+5 (waiting_* deferred M4 per phasing, noted in Scope). §7.8 room workspace → Task 7 (roster/board/detail; Brain feed + approvals panels are M3/M4 screens). §7.9 tables added exactly `rooms, agents, tasks, task_events` (rest deferred). §7.10 tools → Task 3 (M1 four only, per user decision + phasing). §7.1 provider layer → Task 4 wire formats. M0 minors folded: #5 (Task 8), #6/#7/#8 (Task 4). #9/#12/#13 remain deferred (noted in M0 ledger).
- Step scan: each task ends with its own RED→GREEN tests; Task 7 browser verification has concrete expected states (no-provider failure path is deterministic without real keys).
- Type consistency: `TaskRow`, `ToolDef`, `ToolContext`, `ToolResult`, `runTask(db, taskId, deps?)`, `kickRoom`, `cancelTask`, office event shape `{type, roomId, taskId}` used identically across Tasks 2–7.
- Deliberate simplifications to re-check at implementation: follow-up context = transcript digest (not full message replay); agent status derived from active task; SSE unfiltered broadcast.


