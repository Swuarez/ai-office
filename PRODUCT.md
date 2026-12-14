# AI Office — Product

Single-user, local web app: a small AI company living in a Three.js office. Three themed rooms — Coding, Content/Social, Research — each staffed by configurable agents. The user drops tasks; agents claim and execute them with real tools (MCP servers and built-ins), post results, and deposit what they learned into a shared **Brain** — a real Obsidian-compatible Markdown vault organized by an AI curator (the Librarian). Every 3D animation mirrors real task/brain state; nothing is decorative theater.

## Audience & mode

One user (the owner), local machine, browser UI. Operate-mode surfaces: scanability and consistency outrank expression; brand lives in precise details (particle Brain, mint accents, dotted numerals).

## Core objects

- **Rooms** (Coding / Content / Research) on pods around the Brain; click a pod → full room workspace swap.
- **Tasks** with lifecycle `queued → assigned → working → waiting_* → done|failed|cancelled`, transcript + tool log, follow-ups.
- **Agents** — per-agent model, prompt, skills, MCP allowlist; one shared robot mesh, per-agent tint. ≤16 visible.
- **Brain** — Markdown vault on disk (canonical), SQLite FTS5 index, instant filing, Librarian curation with undo, in-app graph + note browser.
- **Approvals** — reads auto-run; writes/commands/spend queue for approval. Mid-task `ask_user` pauses with a question card.

## Visual truth (user-supplied reference, 2026-12-14)

Dark floating-panel shell over black canvas; white-pill active nav; folder/room lists with colored dots + counts; translucent cards with thin borders; centered segmented pills; bottom-right persistent assistant action stack; bottom-center ask pill; dotted-matrix numerals; amber accent for charts/sliders; full-bleed particle visuals (Brain hologram in-app). Mock: `design-mock/`.
