# AI Office — concept notes (updated 2026-12-13)

## Locked decisions
- Product: Single-user AI office **web app** (Three.js), runs locally, your own API keys. No accounts/auth. Not a Windows desktop app.
- Core loop: **Task board + agent workers**. You drop tasks; agents claim, execute with tools/MCP, post results.
- Visuals: 3D low-poly agents that walk, work, and take breaks when done. **Agent look approved**: robot with a white shell head, large black visor, glowing arc eyes, black chest plate and shoulder caps, stub arms/legs with flat black soles. No props, fingers, or antenna. 40k tris, 1 m tall, shared mesh + textures, per-agent tint on the white shell. Rigged: 10 FK bones, 4 looping clips (Idle 3.0 s, Walk 0.933 s, Work 2.0 s, Break 3.0 s) in `assets/3d/agent_robot_v1_rigged.glb`. Models built one by one for approval.
- 3D asset plan: low-poly models made **one by one, user approves each model** before it goes in. Characters in Blender MCP (rigging/animation); hub, rooms, and furniture in Sculta-Pipe → GLB. Hub deck source: `assets/3d/office/hub_deck.pipe` / `.glb`, 7.26 m Ø, 4,300 tris. Brain source: `assets/3d/office/brain_hologram_v1.glb` (cyan particle cloud, 400,000 tris, 2.11 × 1.57 × 2.30 m, floats at 1.28 m, crown 2.85 m) + `brain_pad_v1.glb` (projector pad). The old neon-line `brain_v1` is rejected.
- Brain walk: agents physically carry notes along their path into the Brain to deposit knowledge; Brain orb pulses on deposit.
- Backdrop: blackhole image for room backgrounds. Hub-and-spoke layout: 3 room platforms around center Brain, each with its own walkable path.
- Rooms: Developers/Coding, Content/Social, Research. Click room → full UI swap.
- Brain (center hub): **Obsidian-compatible Markdown vault** on disk (canonical), SQLite FTS5 index for retrieval, instant filing on agent write, AI curator ("Librarian") that dedupes, links, merges, and maintains Maps. In-app graph + note view; same folder openable in Obsidian.
- Agent roster: **user picks final roles later**; all roles fully editable in UI.
- Per-agent: model choice, prompt, skills, MCP tool assignments. Provider layer: Anthropic-compatible + OpenAI-compatible adapters.
- Skills registry: reusable prompt+tool bundles.
- Brain Librarian agent: memory hygiene/consolidation.
- Permissions: **Safe default** — reads auto-run; file writes, shell commands, spending ask first via approval queue.
- Mid-task questions: agent pauses in `waiting_input`, posts a question card, your answer resumes it with context.
- Vault location: dedicated `D:\AI APP\brain-vault` (configurable in Settings).
- Curator trust: changes auto-apply; every pass logged with one-click undo; never deletes.

## Build decisions
- Stack: Next.js (App Router) + React Three Fiber (Three.js) + SQLite + MCP TypeScript SDK.
- Orchestration: custom provider-agnostic loop (no LangGraph) — keeps one runtime and full control.
- Retrieval v1: SQLite FTS5 keyword search (zero deps, offline). Embedding adapter optional later.
- Events to UI: SSE stream.

## Open items
1. Final role roster (user decides in-app later).

## 3D assets — built and approved (2026-12-14)
- Robot, hub deck, Brain hologram + pad, and all three room pods (Coding 5,808 tris / Content 9,740 / Research 9,656) approved one by one. Each room on its own pod at its spoke end (Coding 135°, Content 45°, Research 270°), entry facing the Brain. Sources in `assets/3d/office/` (`*.pipe` → `*.glb`); spec §7.7 is canonical for placement/materials.

## Next step
- Design doc approved. App build starts at M0 (Next.js skeleton, SQLite, settings, provider test call) per spec §10 phasing; 3D models are done, app-side scene integration lands in M6.
