# AI Office

A single-user, local AI company in a 3D office — three themed rooms
(Coding, Content, Research) staffed by configurable agents that claim tasks,
use tools (built-ins + MCP servers), and deposit what they learn into an
Obsidian-compatible **Brain** vault on disk.

## Install (desktop)

Download the latest `AI Office_*_x64-setup.exe` from
[Releases](https://github.com/Swuarez/ai-office/releases) and run it.
The installer is currently **unsigned**, so Windows SmartScreen may warn —
choose **More info → Run anyway**.

Updates are automatic: the app checks GitHub Releases at startup and offers
signed updates (Customize → About → Check for updates any time).

Your data lives outside the install folder and survives updates/uninstall:

- Database + settings: `%APPDATA%\com.swuarez.aioffice\`
- Brain vault (open it in Obsidian any time): `Documents\AI Office\brain-vault`

## Stack

- **Frontend:** Vite + React 19 + TypeScript (`components/`, `src/main.tsx`),
  with a Three.js office/brain scene (`@react-three/fiber`).
- **Engine:** Rust (Axum + SQLite/FTS5) workspace crate `src-tauri/engine`,
  served in-process by the Tauri desktop host — no Node sidecar.
- **Desktop host:** Tauri v2 (`src-tauri/src/main.rs`). In dev the window
  talks to Vite on `:1420` (which proxies `/api` to the engine on `:47821`);
  in release builds the engine binds an ephemeral localhost port and serves
  the embedded SPA directly.

## Develop

Requirements: Node 26+, Rust stable (MSVC toolchain on Windows).

```powershell
npm install
npm run dev:all    # Rust engine (:47821) + Vite dev server (:1420)
```

Other useful commands:

```powershell
npm run dev        # Vite only (expects an engine on :47821)
npm run engine:dev # Rust engine only
npm run tauri dev  # Desktop shell (starts its own engine)
npm run verify     # typecheck + vitest + Vite build + cargo engine tests + Tauri host check
npm run smoke      # end-to-end smoke: real engine binary, embedded SPA, mock streaming provider
npm test           # vitest unit tests
npm run build      # typecheck + production frontend build into dist/
```

Desktop dev/build: see [docs/releasing.md](docs/releasing.md) (do not build an
installer or publish a release without explicit owner approval).
Design specs and plans live under `docs/superpowers/`.
