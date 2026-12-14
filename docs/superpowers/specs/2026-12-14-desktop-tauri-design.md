# AI Office — Desktop (Tauri) + UI Port Design

Date: 2026-12-14
Status: Draft — builder check done, decisions recorded below; awaiting user approval
Supersedes: spec §3 non-goal "native desktop wrapper" and §5 "runs in a browser" (user decision, 2026-12-14). All other spec sections stand.

## 1. Intent and the why

Ship AI Office as **one Windows installer** that auto-updates from GitHub Releases, with the approved mock design (astrocortex reference: floating sidebar shell, particle/3D Office, Brain Atlas-style Brain view, ⌘K search popup) as the real UI. The current Next.js web app (M0–M2 done) becomes the payload inside a small native shell.

## 2. Goals

- One `.exe` NSIS installer (per-user, no admin), Start-menu/desktop shortcuts, clean uninstall.
- Auto-update: on startup (and on demand) check GitHub Releases; signed updates via Tauri updater (minisign); restart-to-apply prompt.
- Performance: small shell footprint, fast cold start, 3D/scene work lazy-loaded, no jank in boards.
- Looks: the approved mock (`design-mock/index.html`) becomes the real UI — same tokens, layout, motion language.
- Zero change to existing server behavior/contracts (orchestrator, tools, MCP, DB schema) beyond data-dir resolution.

## 3. Non-goals

- macOS/Linux builds (Windows first; Tauri makes later ports cheap).
- Code-signing certificate purchase (unsigned → SmartScreen “More info → Run anyway”; revisit if distributing beyond the user).
- Rewriting the backend in Rust.
- Multi-user/auth (unchanged from spec).

## 4. Constraints

- Existing codebase is Next.js 16 + better-sqlite3 + MCP SDK on Node 26 (Windows). Preserve it; packaging adapts to it, not vice versa — except the `node:sqlite` migration below.
- **Installer/release approval rule (repo AGENTS.md): never build an installer or publish a release without the user's explicit approval in that conversation.** This design + plan approval covers planning; the actual release build/publish step needs a fresh explicit go.
- GitHub repo: `Swuarez/ai-office` — **to be made public** (user decision 2026-12-14) so the updater endpoint works unauthenticated. Releases from tags `v*`. (Current state: private; flipping visibility is a P3 step, explicit user action.)
- Secrets: updater private key lives only in GitHub Actions secrets + user's local backup, never in git.

## 5. Approaches considered

| Approach | Tradeoff | Verdict |
|---|---|---|
| **A. Electron + Next standalone server** | Reuses Node code as-is; electron-builder NSIS + electron-updater/GitHub. ~150–200 MB installer, Chromium overhead, better-sqlite3 needs Electron-ABI rebuilds. | Rejected: heavier; user picked B. |
| **B. Tauri 2 shell + Node SEA sidecar (chosen)** | ~10–20 MB installer, native webview, fastest shell. Cost: bundling the Next server as a Node SEA single executable; native addons are the known pain — solved by dropping better-sqlite3 (below). Tauri updater + minisign (free signing for updates). | **Chosen by user.** |
| C. Launcher script + browser | Fails the one-installer/auto-update requirement. | Rejected. |

### Key enabling decision: `node:sqlite` instead of better-sqlite3

Node 26 ships `node:sqlite` built in — **no native addon**, so the SEA sidecar is a single self-contained exe with zero extraction hacks. `lib/db.ts` is the only file that touches the driver: adapt `prepare/get/all/run`, `pragma` (via `exec("PRAGMA …")`), and `transaction` (BEGIN/COMMIT/ROLLBACK via exec). All callers keep the same `Db` surface (define a minimal structural type). Risk: `node:sqlite` was experimental in Node 22–23; in Node 24+/26 it is stable API. Single-process local DB usage matches our access pattern exactly.

## 6. Architecture

```
┌─ Tauri shell (Rust, ~shell only) ──────────────────┐
│  Webview (system WebView2)                          │
│    └─ http://127.0.0.1:<port>  (sidecar server)     │
│  Spawns sidecar, health-checks, opens window        │
│  Updater: tauri-plugin-updater ← GitHub Releases    │
└──────────────┬──────────────────────────────────────┘
               │ env: AI_OFFICE_DATA_DIR, PORT
┌─ ai-office-server.exe (Node SEA sidecar) ───────────┐
│  Next.js standalone server (existing app wiring)    │
│  node:sqlite DB in <data>/ai-office.db              │
│  brain-vault/ + workspace/ under data dir by default│
└─────────────────────────────────────────────────────┘
```

- **Sidecar lifecycle:** Tauri picks a free localhost port, spawns `ai-office-server.exe` with `PORT` + `AI_OFFICE_DATA_DIR`, polls `GET /api/health` (new tiny route) until 200 (timeout 30s → error dialog with log tail), then loads the webview. On exit, Tauri kills the sidecar (Windows job object / `kill` on exit handler).
- **Data dir:** Tauri `app_data_dir()` → injected as `AI_OFFICE_DATA_DIR`. `dbPath()`/settings defaults resolve under it when set (web dev keeps cwd behavior). Desktop first launch = **fresh DB** (`<data>/ai-office.db`); dev data untouched. **Vault default (desktop):** `Documents\AI Office\brain-vault` (user-visible for Obsidian), workspace default `<data>/workspace`; both editable in Settings. Settings UI keeps showing/editing absolute paths.
- **Bundled runtime for MCP:** resources include a copy of `node.exe` (Node 26); Tauri prepends its directory to PATH for MCP stdio spawns so `node`/`npx` commands work on clean machines (the SEA sidecar exe cannot double as a generic `node` binary).
- **Bundling:** `next.config` → `output: "standalone"`. Build script bundles standalone server entry with esbuild into one CJS/ESM file, then Node SEA (`postject`) injects it into a copy of `node.exe` → `ai-office-server.exe`. Assets (`.next` static + `public/`) shipped as Tauri resources. (Builder may swap esbuild bundle for SEA-from-standalone-dir if simpler — outcome identical.)
- **Updates:** GitHub Actions on tag `v*`: build sidecar + Tauri NSIS installer, sign updater artifacts with minisign key (secret), publish Release with `latest.json` (tauri-action generates). App checks `https://github.com/Swuarez/ai-office/releases/latest/download/latest.json` at startup (after first paint, non-blocking) + manual “Check for updates” in Customize → About. Unsigned installer ≠ unsigned updates: updater signatures are mandatory and verified regardless of Authenticode.
- **Signing honesty:** installer is unsigned → SmartScreen warning on first run. Documented in README/release notes. Authenticode cert is a later optional purchase.

## 7. UI port (creativity & looks)

Port `design-mock/index.html` into the Next app, reusing its tokens verbatim:

- **Shell:** floating sidebar (brand/workspace switcher, 6 tabs — Office, Rooms, Brain, Agents, Approvals, Customize — Pinned, Rooms list w/ counts, Brain folders, +New task/Customize foot), persistent assistant stack bottom-right, ask pill bottom-center, ⌘K search popup (overlay, Esc/backdrop close). Settings page becomes the Customize view; old `/settings` route redirects to it.
- **Office:** React Three Fiber scene — hub deck + 3 room pods (GLBs copied to `public/3d/`) + brain hologram/pad at approved placements (spec §7.7), slow camera drift, pod chips overlay, stats. Robots arrive M6 (scene ships empty of agents until then — pods/furniture only, as approved models).
- **Rooms:** board columns per room (existing `/rooms/[slug]` data) restyled to mock; task detail transcript drawer.
- **Brain:** Brain Atlas-style view — 3D brain (same GLB) + projected note nodes by region. Data arrives M3; until then the view renders the brain + regions legend with empty-vault state (nodes appear when notes exist).
- **Agents:** AI-view layout (orb + Now/Done cards + roster) over M2 agent APIs.
- **Approvals:** queue UI shell over M4-to-come APIs; empty state until M4.
- **Motion:** one authored entrance per view (exponential ease-out, already-visible defaults), hover states, themed scrollbars/selection/focus (craft floor). No emoji icons — inline SVG set ported from mock.
- **Fonts:** Inter + JetBrains Mono self-hosted via `next/font` (no runtime Google Fonts dependency — offline-first desktop app).

## 8. Performance budget

- Installer ≤ ~60 MB (shell + SEA server + resources; GLBs ~36 MB of that — brain hologram 17 MB ×2 copies in repo, ship one).
- Cold start to interactive: < 3s on dev machine (sidecar health-gated window shows instantly with splash).
- 3D: `next/dynamic` lazy chunk, DPR cap 1.5, particle/model budgets as spec'd (brain 400k tris is the known heavy asset — pause rotation when tab hidden).
- Boards/chat: SSE-driven refetch as today; no polling.
- Idle CPU: Tauri shell near-zero; sidecar is a normal Next server.

## 9. Phasing (implementation plan will detail)

1. **P0** `node:sqlite` migration (drop better-sqlite3) + `AI_OFFICE_DATA_DIR` resolution + `/api/health` — pure refactor, tests stay green.
2. **P1** UI port (shell + Office 3D + restyled views + ⌘K popup) in the web app (still runnable via `npm run dev`).
3. **P2** SEA sidecar build script + Tauri shell (spawn/health/open/kill), local unsigned build produces installable exe.
4. **P3** Updater wiring (plugin, endpoints, minisign keys) + GitHub Actions release workflow on tags.
5. **P4** Verification: clean-machine-style install test (fresh VM/user profile folder), update drill (vX→vX+1), uninstall data retention check. **Release publish only with fresh explicit user approval.**

## 10. Risks & open builder choices

- SEA + Next standalone bundling friction (dynamic requires, `__dirname` paths) — builder picks esbuild-bundle vs standalone-dir embedding during P2 spike; timebox it.
- WebView2 dependency: Windows 11 ships it; Windows 10 needs the Evergreen bootstrapper — Tauri installer can bundle it (adds ~30 MB compressed) — builder decides by installer-size test.
- `node:sqlite` sync API differences (transactions) — covered by existing DB tests.
- Port race on localhost (free-port bind/release) — bind-check loop with retries inside Tauri spawn path.
- Update key loss = users strand on old version: document key backup; rotation procedure in README.

## Approvals

- Approach B (Tauri) chosen by user 2026-12-14.
- Builder-check decisions (2026-12-14, user-confirmed): repo goes **public** (updater endpoint is unauthenticated; no secrets in repo); first desktop launch starts with a **fresh database in AppData** (dev data untouched), vault defaults to `Documents\AI Office\brain-vault` (visible, Obsidian-friendly, changeable in Settings); closing/updating with running tasks **warns, quits, and tasks resume next launch** via existing requeue-on-kick reconcile; installer targets **clean Windows PCs** — bundle a `node.exe` copy in resources and prepend it to PATH for MCP stdio spawns (+~30 MB).
- Builder calls (no user input needed): ask pill submits a task into the current room (Coding when on Office); ⌘K searches tasks/agents/rooms until M3 adds vault search; assistant stack renders live SSE task/approval state over existing APIs. UI port adds **no new server endpoints** except `/api/health` (§6).
- This doc needs user approval before the implementation plan (writing-plans).
- Installer build/release publish needs fresh explicit approval at P4 time (repo rule).
