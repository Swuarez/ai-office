# AI Office Desktop (Tauri) + UI Port Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship AI Office as one Windows installer (Tauri shell + Node SEA sidecar) that auto-updates from GitHub Releases, with the approved mock design as the real UI.

**Architecture:** P0 removes the only native dependency (better-sqlite3 → `node:sqlite`) and adds data-dir resolution + `/api/health`. P1 ports `design-mock/` into the Next app (shell, Office 3D, restyled views) with zero API changes. P2 bundles the Next standalone server as a Node SEA executable sidecar spawned by a minimal Tauri 2 shell. P3 wires tauri-plugin-updater (minisign-signed GitHub Releases) + Actions workflow. P4 verifies install/update/uninstall — publishing needs separate explicit user approval (repo rule).

**Tech Stack:** Existing Next.js 16/React 19 app; `node:sqlite` (Node 26 built-in); esbuild + Node SEA (`postject`); Tauri 2 (Rust) + `@tauri-apps/plugin-updater` + `plugin-dialog`; three.js + `@react-three/fiber` for Office/Brain views; GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-14-desktop-tauri-design.md` (approved 2026-12-14; builder-check decisions recorded there)

## Global Constraints

- No server behavior/contract changes except: `/api/health`, data-dir resolution (`AI_OFFICE_DATA_DIR`), and the better-sqlite3→`node:sqlite` swap (identical `Db` surface for callers).
- **Never build an installer or publish a release without explicit user approval in that conversation** (repo AGENTS.md) — P4 publish step is gated; local unsigned test builds for verification are fine.
- Updater private key (minisign) lives only in GitHub secrets + user backup — never commit it. Public key embedded in `tauri.conf.json`.
- Repo `Swuarez/ai-office` goes **public** before first release (updater endpoint is unauthenticated).
- Desktop defaults: fresh DB in Tauri `app_data_dir()`; vault default `Documents\AI Office\brain-vault`; workspace `<data>/workspace`. Web dev (`npm run dev`) behavior unchanged.
- Performance budget (spec §8): lazy 3D chunks, DPR cap 1.5, pause 3D loops when tab hidden.

## Review Focus

- SEA sidecar fails to boot standalone (asset paths/`__dirname` assumptions in Next standalone) → blank window. Pinned by P2 smoke (built exe loads `/` + `/api/settings`).
- `node:sqlite` transaction semantics differ (no helper) → shim must roll back on throw; concurrent routes are single-process sync, safe. Pinned by existing DB/store tests staying green.
- Updater accepts unsigned/tampered artifacts if pubkey misconfigured → verify signature check fails on a deliberately corrupted `latest.json` artifact in P4 drill (local stub server).
- Close-while-working kills sidecar mid-write → SQLite WAL + requeue-on-kick already handle it; verify no DB corruption after hard kill in P4.
- WebView2 missing on older Windows 10 → installer bundles Evergreen bootstrapper decision recorded in P2 (size test).

## File Structure

- `lib/db.ts` (rewrite driver) — `node:sqlite` DatabaseSync + `transaction` shim + `AI_OFFICE_DATA_DIR` resolution + `getDb()` singleton (unchanged API).
- `lib/settings.ts` (modify) — defaults resolve under data dir / desktop vault path.
- `lib/orchestrator.ts` (modify) — export `runningTaskCount()` for `/api/health`.
- `app/api/health/route.ts` — `{ok: true, activeTasks: number}`.
- `components/shell/AppShell.tsx` — sidebar + view switcher + stack + ask pill + ⌘K palette host.
- `components/shell/Sidebar.tsx`, `components/shell/SearchPalette.tsx`, `components/shell/AssistantStack.tsx`, `components/shell/AskBar.tsx`.
- `components/views/OfficeView.tsx` (R3F scene), `components/views/RoomsView.tsx`, `components/views/BrainView.tsx`, `components/views/AgentsView.tsx`, `components/views/ApprovalsView.tsx`, `components/views/CustomizeView.tsx` (moved settings sections).
- `app/page.tsx` — renders `<AppShell initial="office"/>`; `app/rooms/[slug]/page.tsx` + `app/settings/page.tsx` become redirects/deep-link shims into shell views.
- `public/3d/office/*.glb` — copied runtime assets (hub, pad, brain, 3 rooms).
- `scripts/build-sidecar.mjs` — esbuild bundle + SEA injection + resources assembly (`dist-sidecar/`).
- `src-tauri/` — Tauri 2 app (Cargo, tauri.conf.json, src/main.rs, updater+dialog plugins).
- `.github/workflows/release.yml` — tag-triggered build/sign/publish.
- Tests: existing suites (P0), `tests/health.test.ts`, `tests/datadir.test.ts`.

---

### Task 1 (P0): node:sqlite migration

**Files:** Modify `lib/db.ts`; delete deps `better-sqlite3`, `@types/better-sqlite3` (package.json); adapt `tests/db.test.ts` pragma assertions.

**Interfaces:**
- `Db` type = `DatabaseSync` augmented with `transaction<T>(fn: () => T): () => T`-style helper matching current call sites: `db.transaction(() => {...})()` executes fn in BEGIN IMMEDIATE…COMMIT, ROLLBACK on throw. Implement as wrapper function `withTransaction(db, fn)` assigned onto the instance in `openDb` (structural type export `Db = DatabaseSync & { transaction: … }`).
- `pragma` calls in app code: only `openDb` uses pragmas (WAL + busy_timeout) — switch to `db.exec("PRAGMA journal_mode=WAL")` / `PRAGMA busy_timeout=5000`. Tests: replace `db.pragma(...)` with `db.prepare("PRAGMA journal_mode").get()` assertions.
- Statement API differences to absorb in `openDb` only: `.prepare(sql).run(...)` returns `{changes, lastInsertRowid}` (same), `.get()`/`.all()` same. `db.exec` for DDL same.

- [ ] Step 1: Run full suite (baseline green). Step 2: Rewrite `lib/db.ts` driver section; `npm rm better-sqlite3 @types/better-sqlite3`. Step 3: Adapt `tests/db.test.ts` pragma assertions. Step 4: `npm test` all green + `grep -rn better-sqlite3 lib app tests` empty. Step 5: commit `refactor: node:sqlite, drop better-sqlite3`.

### Task 2 (P0): Data-dir resolution + /api/health

**Files:** Modify `lib/db.ts` (`dbPath`), `lib/settings.ts` (defaults), `lib/orchestrator.ts` (export `runningTaskCount`), create `app/api/health/route.ts`; Test `tests/datadir.test.ts`, `tests/health.test.ts`.

**Interfaces:**
- `dataDir(): string` = `process.env.AI_OFFICE_DATA_DIR?.trim() || process.cwd()`.
- `dbPath()`: `AI_OFFICE_DB` override, else `AI_OFFICE_DATA_DIR` set ? `<dir>/ai-office.db` : `<cwd>/data/ai-office.db` (dev behavior unchanged).
- Settings defaults: vault = `AI_OFFICE_VAULT` env, else `AI_OFFICE_DATA_DIR` set ? `<Documents>/AI Office/brain-vault` : `<cwd>/brain-vault`. Documents path: `join(homedir(), "Documents", "AI Office", "brain-vault")`. Workspace = `<dataDir>/workspace` (cwd-based in dev as today).
- `/api/health` GET → `{ ok: true, activeTasks: number }` (from orchestrator running set size; export `runningTaskCount()`).

- [ ] Step 1: RED tests (env combinations for dbPath/settings defaults; health handler shape with stubbed count via orchestrator export). Step 2: RED. Step 3: implement. Step 4: GREEN. Step 5: commit `feat: data-dir resolution + health endpoint`.

### Task 3 (P1): App shell (sidebar, ⌘K palette, ask pill, assistant stack)

**Files:** Create `components/shell/AppShell.tsx`, `Sidebar.tsx`, `SearchPalette.tsx`, `AssistantStack.tsx`, `AskBar.tsx`; modify `app/layout.tsx`, `app/globals.css` (mock tokens), `app/page.tsx` (renders shell); `app/rooms/[slug]/page.tsx` + `app/settings/page.tsx` become thin shells with initial view (keep fetching logic moving to views in Task 4/6 — this task only restructures chrome).

**Interfaces:**
- `AppShell({initialView?, initialRoomSlug?})` — client component owning view state (`office|rooms|brain|agents|approvals|customize`), sidebar nav (6 tabs, active white pill), SSE subscription feeding AssistantStack (working tasks from `/api/rooms` + last tool events), AskBar (submit → POST /api/tasks to current room or `coding`, switch to Rooms view + select task), ⌘K/Ctrl+K + Esc palette overlay (searches tasks/agents/rooms via existing APIs: `/api/tasks?room=` per room not needed — palette fetches `/api/rooms` + `/api/agents?room=` per room + tasks lists; results navigate to views).
- View components register via children slots or registry map in AppShell.
- Design tokens ported from `design-mock/index.html` CSS vars into `globals.css`; sidebar/sections markup mirrors mock (Rooms counts, Brain folders counts from… Brain folders derive from vault stats — M3; until then show rooms only + Brain folders section hidden? **Pin:** mock sidebar Brain-folders section omitted until M3 (counts would be fake). Pinned section shows pinned=none hint.

- [ ] Step 1: Build shell components + palette + askbar (no view content yet — placeholder panels). Step 2: Browser-verify shell renders, ⌘K opens/closes, ask pill creates task (via existing API) and lands on Rooms placeholder. Step 3: commit `feat: app shell port (sidebar, palette, ask bar)`.

### Task 4 (P1): Office 3D view + Rooms view

**Files:** Copy GLBs to `public/3d/office/` (hub_deck, brain_pad_v1, brain_hologram_v1, room_coding, room_content, room_research); create `components/views/OfficeView.tsx`, `components/views/RoomsView.tsx`; install `three @react-three/fiber` (+ `@types/three` dev); modify `app/page.tsx` wiring.

**Interfaces:**
- OfficeView: `next/dynamic` (ssr:false) R3F Canvas; scene = hub + pad + brain (scale 1.425, yaw −90°, bottom 1.28) + 3 pods at spec §7.7 placements; slow camera drift (pause when `document.hidden`); pod chips overlay (HTML) with open counts from `/api/rooms`; loading fallback = mock-style spinner card.
- RoomsView: existing room page logic (board, create form, detail transcript, follow-up/cancel, SSE refetch) restyled to mock; room switcher from sidebar room rows / segment tabs.

- [ ] Step 1: Copy assets + install three deps. Step 2: Implement OfficeView; verify in browser (scene renders, chips roughly aligned, no console errors). Step 3: Restyle RoomsView; verify task create/detail/follow-up still work. Step 4: commit `feat: Office 3D view + Rooms board port`.

### Task 5 (P1): Brain, Agents, Approvals, Customize views

**Files:** Create `components/views/BrainView.tsx`, `AgentsView.tsx`, `ApprovalsView.tsx`, `CustomizeView.tsx` (settings sections moved from `app/settings/page.tsx`); modify `app/settings/page.tsx` → redirect shim to `/?tab=customize`; `app/rooms/[slug]` deep links map to `/?tab=rooms&room=<slug>` (shim page with `redirect()`).

**Interfaces:**
- BrainView: Brain Atlas-style — brain GLB rotating (reuse Office scene loader pattern, separate small canvas) + region legend (Frontal=facts, Parietal=procedures, Temporal=preferences, Occipital=corrections, Cerebellum=Maps) + empty-vault state card ("Notes land here from M3 — open the vault folder in Obsidian"). Node projection arrives with M3 data.
- AgentsView: orb (CSS dotted sphere like mock) + Now/Done cards + roster over existing APIs (`/api/rooms`, `/api/agents/[id]`).
- ApprovalsView: empty state ("Approval queue arrives in M4") + recent-activity list derived from SSE/task events? **Pin:** static empty state only in P1 (no fake data).
- CustomizeView: moved settings sections (Workspace/Providers/Agents/Skills/MCP) + About block (version + Check for updates button — wired in Task 9; stub disabled until updater exists).

- [ ] Step 1: Implement views. Step 2: Browser-verify all six tabs; settings flows (provider add/test, agent edit) still work inside Customize. Step 3: commit `feat: Brain/Agents/Approvals/Customize views port`.

### Task 6 (P2): SEA sidecar build

**Files:** Modify `next.config.ts` (`output: "standalone"`); create `scripts/build-sidecar.mjs`, `scripts/sea-config.json` (generated by script); `package.json` scripts: `build:sidecar`.

**Interfaces:**
- `npm run build:sidecar` → `dist-sidecar/ai-office-server.exe` + `dist-sidecar/resources/` (`.next` static, `public/`, copied `node.exe` for MCP PATH).
- Method: `next build` (standalone) → esbuild bundle `dist-sidecar/server.bundle.cjs` (entry = standalone `server.js` shim the script generates: sets `process.env.PORT`/`HOSTNAME=127.0.0.1`, requires next start) → copy `process.execPath` (node binary) to `ai-office-server.exe` → `postject` inject SEA blob (devDep `postject`, invoked via npx in script).
- SPA fallback: Next standalone handles all routes; no extra static server.

- [ ] Step 1: Spike: standalone build boots via `node .next/standalone/server.js` (curl `/api/health`). Step 2: Implement script + SEA injection. Step 3: Smoke: run `dist-sidecar/ai-office-server.exe` with `PORT=4317 AI_OFFICE_DATA_DIR=<tmp>`; curl `/api/health` + `/` 200. Step 4: commit `build: Node SEA sidecar bundling`.

### Task 7 (P2): Tauri shell

**Files:** Create `src-tauri/` (`cargo init` via `npx tauri init` or hand-written Cargo.toml/tauri.conf.json/build.rs/src/main.rs, icons), modify root `.gitignore` (src-tauri/target), `package.json` (`@tauri-apps/cli` devDep, `tauri` scripts).

**Interfaces:**
- `tauri.conf.json`: bundle.active, nsis installer, `externalBin: ["ai-office-server"]` (sidecar naming per-platform), resources: `../dist-sidecar/resources/**` + bundled `node.exe` dir; updater endpoints placeholder filled in Task 8; window 1280×800, title “AI Office”.
- `main.rs`: free-port pick → spawn sidecar (`PORT`, `AI_OFFICE_DATA_DIR`=app_data_dir, `AI_OFFICE_VAULT`=`<Documents>/AI Office/brain-vault`, PATH prepend resource node dir) → poll `/api/health` ≤30s → navigate webview to `http://127.0.0.1:<port>`. Close requested: GET `/api/health`; if `activeTasks>0` → dialog confirm (“N tasks are running. Quit anyway? They resume next launch.”) via plugin-dialog; kill sidecar child on exit.
- Dev mode: `npm run tauri:dev` runs sidecar built by Task 6 script (documented in README).

- [ ] Step 1: Scaffold Tauri app. Step 2: Implement spawn/health/load/kill + close-warn. Step 3: `npm run tauri:build` (unsigned local) → install smoke: launch installed app, Office view renders, data under AppData, vault default under Documents. Step 4: commit `feat: Tauri shell with sidecar lifecycle`.

### Task 8 (P3): Auto-update + GitHub Actions release workflow

**Files:** Modify `src-tauri/tauri.conf.json` (updater plugin + pubkey + endpoints), `src-tauri/Cargo.toml` (`tauri-plugin-updater`, `tauri-plugin-dialog`), `src-tauri/src/main.rs` (check on startup + About button event), `components/views/CustomizeView.tsx` (About block wiring), create `.github/workflows/release.yml`, `docs/releasing.md` (key backup + release steps).

**Interfaces:**
- Updater JS: `@tauri-apps/plugin-updater` `check()` on startup (silent, after 5s), prompt via dialog when available; About → “Check for updates” manual.
- Minisign: generate keypair (`tauri signer generate`) — **user runs this locally or approves CI generation; private key → GitHub secret `TAURI_SIGNING_PRIVATE_KEY` + user backup file outside repo; pubkey in tauri.conf.**
- Workflow `release.yml`: on tag `v*` (and `workflow_dispatch` for dry runs): checkout → setup Node 26 + Rust → `npm ci` → `npm run build:sidecar` → `tauri-apps/tauri-action` build+sign+publish release with installer + `latest.json`. Repo must be public before first tagged release (user flips visibility — explicit step, confirmed at execution time).

- [ ] Step 1: Wire updater plugin + pubkey placeholder → real key (user-present step). Step 2: Workflow file. Step 3: Dry-run dispatch (unsigned updater artifacts, no publish) verifying workflow green. Step 4: commit `feat: auto-update wiring + release workflow`.

### Task 9 (P4): Verification — install/update/uninstall drill

**Files:** `docs/releasing.md` (drill checklist/results).

- [ ] Step 1: Build v0.1.0 locally (unsigned), install on this machine, launch: data in AppData, vault in Documents, Office 3D renders, create task (no provider → clean failure), close-warn works.
- [ ] Step 2: **Gate: explicit user approval to publish.** Flip repo public (user or approved `gh` command), tag v0.1.0 → Actions publishes release.
- [ ] Step 3: Install v0.1.0 from release on clean user profile; bump to v0.1.1 (one-line version change), publish, verify in-app update prompt appears and applies; DB data survives update.
- [ ] Step 4: Uninstall → app files gone, AppData DB + vault retained (documented behavior). Record results in `docs/releasing.md`. Step 5: commit `docs: release drill results`.

---

## Self-Review Notes

- Spec coverage: design doc §6 architecture → Tasks 6–8; §7 UI port → Tasks 3–5; §8 budgets → Task 4 (lazy 3D, DPR) + Task 6 (size); §9 phasing P0–P4 → Tasks 1–9. Builder-check decisions (public repo, fresh AppData DB, Documents vault, warn-quit-resume, bundled node.exe) are in Global Constraints + Tasks 2/7/8.
- Step scan: each task ends with a runnable verification (tests, browser check, exe smoke, install drill). Task 9 Step 2 is the explicit publish gate per repo AGENTS.md rule.
- Type consistency: `runTask`/`getDb()`/`dbPath()` unchanged signatures (P0 is internal); `/api/health` shape `{ok, activeTasks}` used by Task 7 poller verbatim.
- Proportion: plan ≈ 1.5× design doc; P1 (three tasks) is the long pole — UI port code volume lives in the mock + existing pages being moved, not new logic.


