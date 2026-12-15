# Implementation Plan — Rust cutover, M4–M6, automation, M7 polish

1. **Engine scaffold** (`engine/`): Cargo lib + server bin; config/paths, DB migrations & seed, error/JSON helpers, event bus, Axum router, embedded SPA, parity tests.
2. **M0–M3 port**: settings, rooms, agents, skills, providers (Anthropic + OpenAI-compatible streaming), MCP manager (stdio + HTTP, namespaced cache/allowlists), tasks/store, tools (`file_list/read`, `web_fetch` with HTML readability-lite, `brain_read/write`, `task_note`), Brain format/store/notes/reindex/watcher, orchestrator, SSE.
3. **API route parity** for all existing endpoints; parity integration tests.
4. **Frontend cutover**: Vite + React/TS, remove Next imports, configure proxy, move app shell; verify build.
5. **Tauri host**: path-depend on engine, start in-process server on ephemeral port, navigate window, keep updater/close guard; remove sidecar config/scripts/build.
6. **M4**: approvals/rules tables, classifier, waiting states, approve/reject/resume, ask_user + answer, file_write/shell_run sandbox; UI approval/question cards + Approvals view.
7. **M5**: curator module (deterministic + model-assisted), Maps, merge/archive, run log + undo endpoints; Brain UI curator panel.
8. **M6**: office event emission (note deposit/retrieve/lifecycle), live Office scene wiring (robots, paths, deposit token, status badge); room view live agent status.
9. **UI fix**: remove duplicate Customize entry.
10. **Automation**: verify/dev/smoke scripts, GitHub Actions CI, watcher/curator/requeue checks.
11. **M7 polish**: apply loaded UX skills; design tokens/hierarchy, reduced motion, accessibility, loading/empty/error states, token/cost meter, recovery/reindex actions, responsive refinements.
12. **Self-test**: cargo tests, frontend tests, builds, API smoke/e2e (mock provider via local HTTP server), browser/DOM checks; fix bugs.
13. **Docs + git**: README run/test instructions, verification evidence; commit and push; no installer/release.
