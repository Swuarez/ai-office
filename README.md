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

## Develop

```powershell
npm install
npm run dev        # web dev on http://localhost:3000
npm test           # vitest suite
```

Desktop dev/build: see [docs/releasing.md](docs/releasing.md).
Design specs and plans live under `docs/superpowers/`.
