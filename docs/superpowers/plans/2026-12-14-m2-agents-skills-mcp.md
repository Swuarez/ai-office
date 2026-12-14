# AI Office M2 — Agents, Skills, MCP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Full agent CRUD, a skills registry equippable per agent, and MCP server management (stdio + HTTP) whose tools become available to assigned agents inside the existing orchestrator loop.

**Architecture:** New tables (`skills`, `agent_skills`, `mcp_servers`, `mcp_tool_assignments`). Stores in `lib/agents.ts` (extend), `lib/skills.ts`, `lib/mcp/store.ts`; connections in `lib/mcp/manager.ts` (official SDK Client, lazy connect + in-process cache, tool discovery cached to DB). Orchestrator resolves per-run tools as: built-ins (filtered by equipped skills' allowlists when non-empty) + assigned MCP tools; unknown/non-built-in calls route to the manager.

**Tech Stack:** M1 stack + `@modelcontextprotocol/sdk` (check current API via Context7 before coding Task 3).

**Spec:** `docs/superpowers/specs/2026-12-13-ai-office-design.md` (§7.3 MCP, §7.4 Skills, §7.8 Settings, §7.9 tables, §10 M2)

**Scope:** M2 only. Brain tools M3, approvals/risk classifier over MCP tools M4 (M2 executes explicitly-connected+assigned MCP tools directly). Mock UI port is a separate later plan — M2 Settings UI stays functional-minimal on the existing page.

## Global Constraints

- Agent fields editable: name, role, color (`#rrggbb`), systemPrompt, providerId, model, enabled. Delete refuses with 409 while the agent has an active (`assigned|working`) task; otherwise tasks' `assigned_agent_id` is nulled.
- Skills: `{id, name (unique), description, prompt, toolAllowlist: string[], defaultModel?}`. Equipping appends skill prompts to the agent system prompt (name order) and, when any equipped skill has a non-empty allowlist, restricts built-ins to the union of allowlists.
- MCP: transports `stdio` (command+args+env JSON) and `http` (URL). Tool names namespaced `${serverName}.${toolName}` in model-facing specs. Unassigned tools invisible. Discovery results cached in `mcp_servers.tools_cache`; connection failures recorded in `last_error` and surfaced in Settings + as a task `note` event when a run needed that server.
- Keys/env for MCP stdio servers are server-side only (never in API responses — `env` values masked to presence in public shape).

## Review Focus

- MCP stdio server process leaking/hanging: connections cached in-process; a hung server must not hang the task run — discovery/call wrapped with a 10s timeout (`AbortSignal.timeout`), failure → tool error result. Pinned by test in Task 3.
- Agent deletion orphaning active tasks (FK) → 409 guard. Pinned by test in Task 1.
- Skill equip with non-existent skill ids → 400, no partial writes. Pinned by test in Task 2.
- MCP tool named with dots colliding with namespace parsing → split on first dot only; server names validated to `[a-z0-9-]` at creation. Pinned by test in Task 3.

## File Structure

- `lib/db.ts` (modify) — append 4 tables.
- `lib/agents.ts` (extend) — create/update/delete agent, skill+MCP assignment setters live in their stores.
- `lib/skills.ts` — skill CRUD + equip/list.
- `lib/mcp/store.ts` — server CRUD, assignments, tools cache.
- `lib/mcp/manager.ts` — SDK connect (stdio/http), discovery, call routing, `getAgentMcpSpecs`, `callAssignedTool`.
- `lib/orchestrator.ts` (modify) — per-run tool resolution (skills filter + MCP specs), execution routing, unavailable-server note events, `deps.mcpCall` test seam.
- Routes: `app/api/agents/route.ts` (POST), `app/api/agents/[id]/route.ts` (GET/PATCH/DELETE), `app/api/agents/[id]/skills/route.ts` (PUT), `app/api/agents/[id]/mcp-tools/route.ts` (PUT), `app/api/skills/route.ts` (GET/POST), `app/api/skills/[id]/route.ts` (PATCH/DELETE), `app/api/mcp/servers/route.ts` (GET/POST), `app/api/mcp/servers/[id]/route.ts` (DELETE), `app/api/mcp/servers/[id]/connect/route.ts` (POST), `app/api/mcp/servers/[id]/toggle/route.ts` (POST).
- `app/settings/page.tsx` (extend) — Agents / Skills / MCP sections.
- Tests: `tests/agents-crud.test.ts`, `tests/skills.test.ts`, `tests/mcp.test.ts`, `tests/api-m2.test.ts`.

---

### Task 1: Agent CRUD

**Files:** Modify `lib/agents.ts`, `lib/db.ts`; create `app/api/agents/[id]/route.ts`; modify `app/api/agents/route.ts` (POST); Test `tests/agents-crud.test.ts`.

**Interfaces:**
- Store: `createAgent(db, {roomId, name, role?, color?, systemPrompt?, providerId?, model?}): AgentRow`; `updateAgent(db, id, patch): AgentRow | undefined`; `deleteAgent(db, id): "deleted" | "notfound" | "busy"`.
- Validation (route layer): name trimmed non-empty; room exists; color matches `/^#[0-9a-f]{6}$/i` when provided; providerId exists when provided.
- `GET /api/agents/[id]` → public agent + `skillIds` + `mcpTools` (populated in Tasks 2–3; shape pinned now: `{agent, skillIds: string[], mcpTools: {serverId, serverName, toolName}[]}`).

- [ ] Step 1: RED tests (create/list/get/patch/delete; 409 on delete busy; 400s). Step 2: run RED. Step 3: implement. Step 4: GREEN. Step 5: commit `feat: agent CRUD`.

### Task 2: Skills registry + wiring

**Files:** Create `lib/skills.ts`, `app/api/skills/route.ts`, `app/api/skills/[id]/route.ts`, `app/api/agents/[id]/skills/route.ts`; modify `lib/orchestrator.ts`, `lib/db.ts`; Test `tests/skills.test.ts`.

**Interfaces:**
- Store: `createSkill`, `listSkills`, `getSkill`, `updateSkill`, `deleteSkill` (cascades `agent_skills`), `setAgentSkills(db, agentId, skillIds): string[]` (validates all exist, throws `Error("unknown skill")` → route 400), `listSkillsForAgent(db, agentId): SkillRow[]`.
- Orchestrator: system prompt = agent prompt + equipped skill prompts (`\n\n## Skill: <name>\n<prompt>` in name order). Built-in filter: union of non-empty allowlists; empty union → all built-ins.

- [ ] Step 1: RED tests (CRUD, equip validation, prompt composition via fake adapter capture, builtin filtering). Step 2: RED. Step 3: implement. Step 4: GREEN. Step 5: commit `feat: skills registry + equip wiring`.

### Task 3: MCP manager + orchestrator routing

**Files:** Create `lib/mcp/store.ts`, `lib/mcp/manager.ts`, routes under `app/api/mcp/servers/**` + `app/api/agents/[id]/mcp-tools/route.ts`; modify `lib/orchestrator.ts`, `lib/db.ts`, `package.json` (SDK dep); Test `tests/mcp.test.ts`, extend `tests/orchestrator.test.ts`.

**Interfaces:**
- Store: `createMcpServer(db, {name, transport, command?, args?, url?, env?})`, `listMcpServers`, `getMcpServer`, `deleteMcpServer` (cascades assignments), `setServerEnabled`, `cacheServerTools(db, id, tools, error?)`, `setAgentMcpTools(db, agentId, list)`, `getAgentMcpTools(db, agentId)`.
- Manager: `connectAndCache(db, serverId, transportOverride?)` (SDK `Client`, `StdioClientTransport`/`StreamableHTTPClientTransport`; timeout 10s; caches `tools_cache` + `last_error`; connections kept in-process map), `getAgentMcpSpecs(db, agentId)` (connects lazily per assigned enabled server; failures skipped + returned warnings), `callAssignedTool(db, agentId, namespaced, args, signal?)` (validates assignment; 10s timeout; maps SDK content items to text; errors → `{content, isError:true}`).
- Orchestrator: specs = filtered built-ins + MCP specs; execution: built-in names → local, others → `deps.mcpCall ?? callAssignedTool`. Unavailable assigned server → one `note` event per run: `MCP server <name> unavailable: <error>`.

- [ ] Step 1: RED tests (store CRUD/name validation; manager list+call via SDK InMemoryTransport linked pair; callAssignedTool rejects unassigned tool; orchestrator routing with injected `deps.mcpCall`; unavailable-server note event). Step 2: RED. Step 3: implement (Context7-check SDK API first). Step 4: GREEN. Step 5: commit `feat: MCP manager + tool routing`.

### Task 4: Settings UI sections

**Files:** Modify `app/settings/page.tsx` only.

**Interfaces:** Sections under existing page: Agents (list + edit form: name, role, color swatches from palette, prompt, provider select, model, enabled; delete with confirm), Skills (list + create/edit form incl. tool allowlist checkboxes for the 4 built-ins), MCP servers (list + add form transport-conditional, Connect/Test button showing discovered tools or error, enable toggle, per-agent tool assignment checkboxes in the agent edit form). All via Task 1–3 APIs; API key/env values write-only.

- [ ] Step 1: Implement. Step 2: Browser-verify against `npm run dev` (create agent → equip skill → add in-memory? MCP needs a real server: verify with a tiny stdio MCP server script if time permits, else verify Connect error surfacing with a bogus command). Step 3: commit `feat: settings sections for agents/skills/MCP`.

### Task 5: Verification gate

- [ ] Step 1: `npm test && npm run build` green. Step 2: smoke `npm run start`: create agent via API, equip skill, run task with fake provider? (No-provider path deterministic: task fails with clear error — assert agent prompt composition only via unit tests.) Step 3: commit fixes if needed. Step 4: `git push origin main`.

---
