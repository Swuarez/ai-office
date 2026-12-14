# AI Office — Design

Date: 2026-12-13
Status: Draft — awaiting approval
Author: brainstorming session (user + agent)

## 1. Intent and the why

A single-user, local **web app** that behaves like a small AI company living in a Three.js office. Three themed rooms — Developers/Coding, Content/Social, Research — each staffed by configurable agents. The user drops tasks; agents claim and execute them with real tools (MCP servers and built-ins), post results, and deposit what they learned into a shared **Brain** in the middle of the office — a real Obsidian-compatible Markdown vault organized by an AI curator. The office is not theater: the 3D agents walk, work, and take breaks as a visual mirror of real task state.

The why: delegate real work (code, content, research) to a coordinated team that accumulates knowledge instead of a single chat window that forgets everything.

## 2. Goals

- Drop a task into a room; agents execute it with tools; results appear on the task.
- Three rooms with their own agents, tasks, and goal statements.
- Central Brain: a real Obsidian-compatible Markdown vault; agents retrieve before acting and deposit notes after; instant filing, AI curation, graph and note browser in-app; openable in Obsidian at any time.
- Agent CRUD: name, role, avatar, system prompt, model, provider, skills, MCP tool allowlist.
- Skills registry: reusable prompt + tool bundle, equippable per agent.
- MCP support: register stdio and HTTP servers, discover tools, assign per agent.
- Provider layer: Anthropic-compatible and OpenAI-compatible (covers OpenRouter, Groq, LM Studio, Ollama), per-agent model choice.
- 3D office: isometric overview (3 pods around the Brain) and room interiors; low-poly agents animated by real events.
- Safe-by-default permissions: reads auto-run; writes/commands/spending require approval via a queue.
- Fully local: SQLite + local files + user's API keys. No accounts, no cloud.

## 3. Non-goals

- Multi-user accounts, auth, billing, cloud deployment.
- Fully autonomous agent loops running without tasks from the user (v1; scheduling is future).
- Voice, mobile, native desktop wrapper.
- Autonomous logins or scraping behind paywalls. Research agents work on public pages plus MCP servers the user explicitly connects.

## 4. Anti-goals

- A Brain that becomes a noisy note dump — prevented by typed entries, confidence, scoping, and a Librarian consolidation pass.
- Decorative 3D disconnected from state — every animation is driven by task/brain events.
- Vendor lock-in — one internal message format, adapters per provider.
- Unreviewed side effects — no file writes, shell commands, or spend without approval.

## 5. Constraints

- Windows local dev machine; app runs in a browser, started with one command.
- Single Next.js process; SQLite via better-sqlite3; SSE for server→client events.
- Model keys are server-side only; never shipped to the browser.
- MCP stdio servers are local processes the user explicitly registers.

## 6. Approaches considered

| Decision | Options | Chosen | Why |
|---|---|---|---|
| Stack | A: one TypeScript app (Next.js + R3F + SQLite + MCP TS SDK) · B: Python engine + TS UI · C: TS app with 2D office first | **A** | One runtime, one repo, one command; user explicitly wants a Three.js web app, not a desktop app |
| Office view | Pods around Brain · Flat floor · Full interiors | **Pods around Brain** for overview + **low-poly room interiors** | Matches reference screenshot; interiors built model-by-model with user approval |
| Permissions | Safe default · workspace auto · full auto | **Safe default** | User chose |
| Memory retrieval | Embeddings vs SQLite FTS5 | **FTS5 v1**, embeddings as pluggable adapter later | Zero extra deps, offline, good enough for scoped retrieval; upgrade path preserved |
| Orchestration | LangGraph/CrewAI vs custom loop | **Custom loop** | One runtime, full control, small surface; libraries add abstraction without solving our specific Brain/approval flow |

Memory design inputs from prior art: Mem0 (add/update/delete memory ops), Letta/MemGPT (memory blocks + self-editing), Zep (temporal knowledge graph), LangGraph store (namespaced long-term memory). Our design takes: **write path + retrieval path + consolidation + scoping** — the common core of all four.

## 7. Architecture

```
Browser (React + React Three Fiber)
   │  SSE events / REST mutations
Next.js server (single process)
   ├── Orchestrator (task loop, per-agent state machines)
   ├── Provider adapters ── Anthropic · OpenAI-compatible (base_url configurable)
   ├── MCP manager (stdio + HTTP, tool discovery, per-agent allowlists)
   ├── Skills registry
   ├── Approval gate (risk classifier → queue)
   ├── Brain service (write, FTS5 retrieve, consolidate)
   └── SQLite (better-sqlite3 + FTS5)
```

### 7.1 Provider layer

- Internal message format: `{role, content, toolCalls?, toolResults?}`.
- `ProviderAdapter` interface: `streamChat({model, messages, tools, temperature})` → text deltas + tool calls; `listModels?()`.
- Adapters: `anthropic` (Messages API + tool use), `openai_compatible` (Chat Completions + tools; `baseURL` covers OpenRouter/Groq/LM Studio/Ollama).
- Model selection per agent; manual model id always allowed; optional "fetch models" button.
- Keys stored locally (settings table or `.env` override), server-only.

### 7.2 Orchestrator and task lifecycle

Task states: `queued → assigned → working → waiting_approval | waiting_input → done | failed | cancelled`.

Assignment: user may target a specific agent at task creation; otherwise the first idle agent in the room claims it. One active task per agent. A task waiting for approval or an answer keeps its agent `blocked` (it may need to adapt); other agents keep working.

Clarification: agents can call `ask_user` mid-task. The task pauses in `waiting_input`, a question card appears in the room, and your answer resumes the run with the answer in context.

Follow-ups: task detail is a transcript plus an input box. Follow-ups are allowed on `done`, `failed`, and `cancelled` tasks; each follow-up starts a new run with the task's prior events as context and its own step/token budget.

Loop per task:
1. Retrieve Brain context (FTS5 query from title + description, scoped global/room).
2. Build system prompt: agent prompt + equipped skills + Brain context.
3. Call provider; execute tool calls; repeat until final answer or step cap.
4. Deposit Brain notes via `brain_write` — filed instantly into the vault; the office shows the agent walking to the Brain to deposit them.
5. Post summary to task; emit office events for animation.

Guards: max steps per task (default 12), max tool calls per step, per-task token budget setting; failures surfaced on the task card.

### 7.3 MCP manager

- Registry rows: name, transport (`stdio` | `http`), command/args or URL, env, enabled.
- Uses official MCP TS SDK; connects on demand, caches tool list, tool names namespaced `server.tool`.
- Per-agent allowlist (JSON). Unassigned tools are invisible to the agent.
- Connection errors surface on the settings page and as task warnings.

### 7.4 Skills

`{id, name, description, prompt, toolAllowlist[], defaultModel?}`. Equipping a skill appends its prompt and extends the agent's allowed tools (intersection with MCP assignments + built-ins).

### 7.5 Brain — Obsidian-compatible knowledge vault

The Brain is a real folder of Markdown notes on disk (`D:\AI APP\brain-vault` by default; path configurable in Settings), compatible with Obsidian. **The vault is the source of truth; SQLite is only an index** for fast search and retrieval.

**Note format.** One note per memory. YAML frontmatter carries the metadata; the body is plain Markdown with `[[wikilinks]]` and tags:

```markdown
---
type: fact | correction | procedure | preference
scope: global | room | agent
room: coding | content | research
agent: <creator>
confidence: 0.0–1.0
source_task: <task-id>
status: active | merged | archived
created: <date>
---
Body text. Links: [[Related Note]]. #tag
```

**Layout.** Notes live in room/scope folders; `Maps/` holds curator-maintained index notes (one per room and per type); `_archive/` holds superseded notes. The curator may move notes, but **frontmatter and links are the stable contract**, so Obsidian works regardless of folder moves.

**Instant filing.** When an agent calls `brain_write`, a note is created immediately with a generated title, type, scope, source task, and links to obvious matches. Nothing waits on the curator.

**Retrieval.** The index stores title, body, frontmatter, links, and tags in SQLite FTS5. Agents receive the top N notes ranked by relevance × confidence × recency, with excerpts and `brain_read` access to full notes. Edits made in Obsidian are picked up by a file watcher and reindexed; a "Reindex vault" button forces a rebuild.

**AI curator — the Librarian.** A Brain-resident agent with its own configured model and budget. It runs after N new notes (default 10), on demand ("Organize now"), or when idle. It dedupes and merges notes, normalizes frontmatter, adds `[[links]]`, maintains Maps, splits oversized notes, retitles vague ones, and moves superseded notes to `_archive/`. Changes **auto-apply**, but **it never deletes content**, and every pass is logged as a reversible change list with one-click undo.

**Compatibility.** Standard Markdown, wikilinks, tags, and YAML frontmatter only — no proprietary syntax. Open the same folder in Obsidian at any time to browse, edit, or use Obsidian's own graph.

**View.** Force-directed graph of the vault, note view with rendered Markdown, backlinks and outgoing links, search and filters by room/type/tag, curator activity log, and manual note editing.

### 7.6 Approvals

Risk classifier: `read` (search, fetch, file read) auto-runs; `write`, `exec`, `spend`, unknown → approval.
Approval row: task, agent, tool, args, risk, status. Task pauses; UI shows an approval card; accept executes, reject returns a tool error to the agent so it can adapt. Optional remembered rule per tool (`always allow this tool in this room`).

### 7.7 3D office

- **Overview scene**: blackhole texture backdrop (dimmed, vignetted). A central **Brain** with three organic, rounded room platforms arranged around it — Coding upper-left, Content upper-right, Research bottom-center (room-to-position mapping editable). Each room connects to the Brain by its own visible **path/bridge**, forming the hub-and-spoke layout from the user's sketch. Camera orbits; clicking a room platform (or its path) enters the room view. Live agent dots and task-count badges sit on each platform.
- **Paths are walkable and meaningful**: on a Brain write, the agent lifts a glowing note token, walks its bridge to the Brain, deposits it (the brain pulses and the note sinks in), and returns to its desk. Significant Brain reads and summons use the same path, so the spokes show knowledge moving, not decoration.
- **Hub deck**: the shared floor — a 7.26 m Ø graphite tray deck with a 2.48 m dais beneath the Brain, a mint inlay ring, an edge light, and three 1.55 m walkable spokes at 135° / 45° / 270° (Coding / Content / Research). Smooth matte, low-poly. Source: `assets/3d/office/hub_deck.pipe` → `hub_deck.glb`, 4,300 tris, built in Sculta-Pipe.
- **Brain centerpiece — hologram**: a cyan particle brain cloud floating above a projector pad. The cloud is the Sketchfab "Brain hologram" asset (400,000 tris, ~1.2 M particle triangles across six meshes, two emissive passes), recolored so both passes stay in the palette (cyan `#00E5FF` + deep blue `#2E75FF`), emissive strength baked to 2.6. It is **not** a solid shell and has no neon-line gyri — the form comes entirely from particle density. Placed 2.11 w × 1.57 h × 2.30 d m (1.425× source scale), rotated −90° Y so the anatomical profile faces the camera, floating with its underside at 1.28 m and crown at 2.85 m. The projector is a 1.36 m square beveled black plinth with four corner nodes and an emissive pad (top at 0.654 m). A soft additive glow sprite (2.33 × 1.28 m, 0.30 opacity) sits under the brain so the projection appears to land there; there is **no beam cone** — an earlier cone and particle shaft were rejected for not matching the cloud's granular look. App animation: the asset's own 10 s 360° spin plus a slow hologram flicker on the glow. Source: `assets/3d/office/brain_hologram_v1.glb` (brain) + `brain_pad_v1.glb` (projector). The earlier solid `brain_v1.pipe` / `brain_v1.glb` neon-line brain is rejected and must not ship.
- **Room pods**: all three rooms share one shell — a 4.2 × 3.7 m pod (rim top 0.41 m, inner plate top 0.382 m = agent floor, hub spoke top 0.35 m) with a glass wall band (solid base 0.382–0.64 m, glass 0.64–1.42 m, cap 1.42–1.47 m), a 1.62 m door at the entry with a mint header sign, and a mint path from the door into the room. Each room sits **on its own pod at its spoke end**, centre 8.77 m from the hub centre, entry facing the Brain: Coding at (−6.20, −6.20) rotY 45°, Content at (6.20, −6.20) rotY −45°, Research at (0, 8.77) rotY 180° (glTF coordinates). Authored in Sculta with the entry at −Y, which exports as +Z in the GLB. Fit-outs: **Coding** — three desks with monitors, keyboards, mugs and PCs with mint LEDs, three chairs, bench with cushion, collab table with two stools, plant (5,808 tris). **Content** — acoustic-slat set wall with ON AIR sign and media console (mint underglow), interview stool, tripod camera with live monitor, podcast mic, key softbox and rim panel, edit desk with dual monitors, lounge couch/coffee table/rug/shelf, plant (9,740 tris). **Research** — bookcase wall with three rows of books, 1.8 m reading table with four padded chairs, laptop, papers, book stacks, mug and two brass lamps, reading nook (rug, armchair, floor lamp, side table), archive cabinet with drawers/knobs and a globe, floor plant (9,656 tris). Agents walk between stations inside each pod.
- **Agent state machine**: `idle → walk_to_desk → working ⇄ walk_to_brain (deposit/retrieve) → break → returning`; driven by SSE office events, never a fake loop.
- **Agent characters**: the approved robot — white shell head with a large black glass visor and two glowing arc eyes, white torso with a black chest plate, black shoulder caps, stub arms, stub legs with flat black soles. **No props, no fingers, no antenna.** 40,000 tris, 1.0 m tall, floor pivot, smooth shaded, one shared mesh.
- **Character materials**: one shared 2K texture set — base color, roughness, emissive (eye arcs). The white shell is pure in the texture, so each agent is tinted by multiplying the base color (a per-agent pastel); black panels and the eye glow are unaffected. One GLB, ~2.28 MB, shared geometry and textures across all agents.
- **Rig**: one shared pure-FK armature `ARM_AgentBot`, 10 deform bones — `root`, `hips`, `spine`, `head`, `arm.L/R`, `leg.L/R`, `foot.L/R` — no IK or control rig. Root motion stays in place; only hips/root Z bob is keyed. All four clips are 30 fps, sampled every frame, with endpoints duplicated for clean loops.
- **Animation clips**: `AN_AgentBot_Idle` 3.0 s (bob), `AN_AgentBot_Walk` 0.933 s (in-place waddle), `AN_AgentBot_Work` 2.0 s (working bounce), `AN_AgentBot_Break` 3.0 s (rest). For Brain deposits a glowing note token floats beside the agent rather than being held. One shared rig, per-agent tint.
- **Assets**: characters in Blender via MCP (rigging, animation); office environment in Sculta-Pipe (procedural modeling, GLB). Low-poly, smooth shaded, shared rig for agents; **one model at a time, user approves each** before integration. Character: `assets/3d/agent_robot_v1_rigged.blend` / `.glb` (40,000 tris, 10 joints, 4 clips). Hub: `assets/3d/office/hub_deck.pipe` / `.glb` (4,300 tris). Rooms (shared pod shell, own-pod placement per §7.7): `assets/3d/office/room_coding.pipe` / `.glb` (5,808 tris), `room_content.pipe` / `.glb` (9,740 tris), `room_research.pipe` / `.glb` (9,656 tris). Brain: `assets/3d/office/brain_hologram_v1.glb` (400,000 tris, 17 MB) + `brain_pad_v1.glb` (6.5 KB); both built with `tools/glb-check/glb-prune.js` and `bake-mats.js`.
- **Perf**: ≤16 agents visible, instanced props, DPR cap 1.5, no heavy postprocessing in v1.

### 7.8 UI screens

1. **Office overview** — the map (3 rooms + Brain), live status.
2. **Room workspace** — full swap: left agent roster; center task board + task detail (chat/tool log); right Brain feed + approvals + agent questions; blackhole-dimmed background; header with room goal and add-task.
3. **Brain** — Obsidian-style vault browser: force-directed graph, note view with backlinks, search/filters, curator activity log.
4. **Settings** — providers, models, MCP servers, skills, agents.
5. **Approvals badge** — global, visible from anywhere.

### 7.9 Data model (SQLite)

`rooms`, `agents`, `providers`, `skills`, `agent_skills`, `mcp_servers`, `mcp_tool_assignments`, `tasks`, `task_events`, `approvals`, `brain_notes` (index), `brain_links`, `brain_fts` (virtual), `brain_curator_runs`, `office_events`, `settings`. The Markdown files in `brain-vault/` are canonical; index tables are rebuilt from them.

### 7.10 Workspace and built-in tools

One shared workspace folder, set in Settings. All file tools are sandboxed to it; task uploads are copied into `workspace/uploads/<taskId>/`. Tasks may name an optional subfolder to focus work.

Built-in tools (names, inputs, risk):

| Tool | Input | Risk |
|---|---|---|
| `file_list` | path, glob? | read (auto) |
| `file_read` | path, offset/limit | read (auto) |
| `file_write` | path, content | write (approval) |
| `shell_run` | command, cwd (default workspace root) | exec (approval) |
| `web_fetch` | url, method GET | read (auto) |
| `brain_read` | query, scope, limit | read (auto) |
| `brain_write` | type, content, confidence, scope | read (auto) |
| `task_note` | text | read (auto) |
| `ask_user` | question | interaction (auto, pauses task) |

`shell_run` uses PowerShell on Windows; working directory always inside the workspace. Path traversal outside the workspace is rejected and surfaced as a tool error. Approval cards can be remembered per tool + room.

Research workflows: `web_fetch` returns readable text for HTML pages. PDF/binary parsing is not built in v1 — connect an MCP document tool if needed. Web search is expected via an MCP server (Brave, Tavily, Exa, etc.); the app ships no search API of its own.

## 8. What's left to the builder

- Exact Tailwind/shadcn component breakdown and visual polish details.
- Precise SQL column types, indexes, migrations tooling.
- Librarian prompt and curation rules (merge threshold, Map note format).
- Animation clip list and rig bone naming. (Resolved: see §7.7 — `AN_AgentBot_*`, 10 FK bones.)
- Obsidian compatibility checks (frontmatter, wikilinks, file watcher) plus round-trip tests.
- Keyboard shortcuts and small UX affordances.

## 9. Risks and mitigations

- **Token burn** from agent loops → step caps, per-task budget, visible cost per task later.
- **MCP server variance** → adapter isolation, clear error surfaces, disable toggle.
- **Brain quality drift** → typed frontmatter + confidence + Maps + the Librarian + review UI.
- **Vault/index drift** → file watcher, content hashes, one-click reindex; files remain the source of truth.
- **Curator churn** → non-destructive rules, `_archive/` instead of delete, logged reversible passes.
- **3D scope creep** → placeholder primitives until each approved model lands.
- **Local file safety** → workspace sandbox path + write approvals.

## 10. Phasing

- **M0** Skeleton: Next.js app, SQLite, settings, provider test call.
- **M1** Rooms + tasks + one agent loop with tools.
- **M2** Agent CRUD, skills, MCP manager.
- **M3** Brain vault: Markdown notes on disk, index, instant filing, search + graph UI, walk-to-brain event wiring.
- **M4** Approvals, ask-user questions, workspace sandbox.
- **M5** Librarian: AI curation pass, Maps, links, merge, curator log.
- **M6** 3D office: overview + room scenes with placeholders, then approved low-poly models one by one; deposit animation.
- **M7** Polish: streaming UI, cost meter, reindex/recovery tools.

---

**Approval gate**: nothing gets built until this document is approved.
