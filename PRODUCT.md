# AI Office — Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

One user (the owner), working locally on a Windows machine. They delegate real coding, content/social, and research work to a small team of configurable agents, and want the work plus what the team learns to accumulate in one durable, user-owned knowledge base instead of disappearing into a chat window.

## Product Purpose

AI Office is a small AI company living in a Three.js office. Three themed rooms — Coding, Content/Social, Research — each staffed by configurable agents. The user drops tasks; agents claim and execute them with real tools (MCP servers and built-ins), post results, and deposit what they learned into a shared **Brain** — a real Obsidian-compatible Markdown vault organized by an AI curator (the Librarian). Success means tasks finish through real tool use, results land on the task, and the Brain compounds useful, retrievable knowledge.

## Positioning

Two things a neighboring chat or agent product could not truthfully claim at once: the office is a live mirror of real task/brain state — every walk, work, and deposit is driven by actual events, nothing is decorative theater — and the Brain is a real Obsidian-compatible Markdown vault on disk that the user owns and can open in Obsidian, not a proprietary store behind an API.

## Operating Context

- Runs entirely locally on the owner's Windows machine; no accounts, auth, billing, or cloud deployment.
- Ships as a Tauri v2 Windows desktop app: a single per-user NSIS installer (no admin) whose UI is the embedded web SPA; signed auto-updates come from GitHub Releases on startup or on demand. The installer is unsigned, so Windows SmartScreen may warn.
- Data lives outside the install folder and survives updates/uninstall: database + settings in `%APPDATA%\com.swuarez.aioffice\`; Brain vault at `Documents\AI Office\brain-vault` (path configurable in Settings).
- The same vault folder can be opened in Obsidian at any time; the app keeps a SQLite FTS5 index for retrieval.
- Model access uses the owner's own API keys through Anthropic-compatible and OpenAI-compatible adapters (covering OpenRouter, Groq, LM Studio, Ollama); keys stay server-side.
- MCP servers (stdio and HTTP) are local processes/resources the user explicitly registers; tools are assigned per agent.

## Capabilities and Constraints

- **Rooms** (Coding / Content/Social / Research) sit on pods around the Brain; opening a pod swaps to that room's workspace.
- **Tasks** follow `queued → assigned → working → waiting_* → done|failed|cancelled`, with transcript, tool log, and follow-ups.
- **Agents** are fully editable: name, role, prompt, model/provider, skills, MCP allowlist; one shared robot mesh with per-agent tint, ≤16 visible.
- **Skills registry**: reusable prompt + tool bundles equippable per agent.
- **Brain**: the Markdown vault on disk is canonical; SQLite FTS5 retrieval; instant filing on agent write; the Librarian dedupes, links, merges, and maintains Maps, with every curation pass logged and one-click undo; it never deletes; in-app graph and note browser.
- **Approvals**: safe by default — reads auto-run; file writes, shell commands, and spending queue for approval. Mid-task `ask_user` pauses the agent with a question card; the answer resumes it with context.
- **Technical constraints**: single user, local-only, no multi-user auth, billing, or cloud; v1 agents act only on user-dropped tasks (no autonomous scheduling; scheduling is future work); Windows-first desktop builds (macOS/Linux ports are future work). Frontend is Vite + React 19 + TypeScript + React Three Fiber; the engine is Rust (Axum + SQLite/FTS5) served in-process by the Tauri v2 host.
- **Undecided**: the final per-room agent roster — the user picks roles in-app later; all roles stay fully editable.
- Terminology: "Brain" always means the on-disk Markdown vault; "Librarian" is its curator agent.

## Brand Commitments

- Product name: **AI Office**.
- Approved agent look: low-poly robot with a white shell head, large black visor, glowing arc eyes, black chest plate and shoulder caps, stub arms/legs with flat black soles; no props, fingers, or antenna; one shared rigged mesh, per-agent tint on the white shell.
- User-supplied visual reference (2026-12-14, binding): dark floating-panel shell over a black canvas; white-pill active nav; folder/room lists with colored dots and counts; translucent cards with thin borders; centered segmented pills; bottom-right persistent assistant action stack; bottom-center ask pill; dotted-matrix numerals; amber accent for charts/sliders; full-bleed particle visuals (Brain hologram in-app). Mock: `design-mock/index.html`. Identity lives in precise details: particle Brain, mint accents, dotted numerals.

## Evidence on Hand

- Approved 3D sources in `assets/3d/office/` (robot, hub deck, Brain hologram + pad, three room pods) plus the canonical placement/materials spec.
- Design and build record under `docs/superpowers/specs/` and `docs/superpowers/plans/`; user-supplied shell mock at `design-mock/index.html`; a sample Brain vault in `brain-vault/`.
- No testimonials, customer logos, benchmarks, press coverage, or pricing exist; future work must not fabricate them.

## Product Principles

1. The office mirrors state: every animation and scene change is driven by real task/brain events, never decoration.
2. The Brain belongs to the user: a plain Markdown vault on disk, Obsidian-compatible, never locked behind the app.
3. Safe by default: file writes, commands, and spend wait for explicit approval.
4. Agents stay user-configured and provider-agnostic: per-agent model, prompt, skills, and tool allowlist, with no vendor lock-in.
5. Local and single-user: everything runs on the owner's machine, and data survives updates and uninstall.
