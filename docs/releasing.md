# Releasing AI Office (desktop)

One installer, auto-updates from GitHub Releases. Published builds are
**unsigned** (Windows SmartScreen warns on first run — "More info → Run
anyway"). Update packages themselves are always minisign-signed and verified.

## Signing key (CRITICAL — back this up)

- Private key: `%USERPROFILE%\.tauri\ai-office.key` (passwordless)
- Also stored as GitHub Actions secret `TAURI_SIGNING_PRIVATE_KEY`.
- **If the key is lost, existing installs can never auto-update again** —
  you'd have to ship a fresh installer with a new public key. Keep a backup
  copy somewhere safe (password manager / USB), outside this repo.
- Public key lives in `src-tauri/tauri.conf.json` (`plugins.updater.pubkey`).

## Release steps

1. Bump versions in lockstep: `package.json`, `src-tauri/Cargo.toml`,
   `src-tauri/tauri.conf.json` (all three must match the tag).
2. Run gates locally: `npm run verify` and `npm run smoke`.
3. Dry run (optional): Actions → Release workflow → Run workflow
   (publishes a **draft** `v0.0.0-dry` release; verify artifacts sign correctly).
4. Ensure repo `Swuarez/ai-office` is **public** (updater endpoint is
   unauthenticated: `…/releases/latest/download/latest.json`).
5. Tag and push: `git tag vX.Y.Z && git push origin vX.Y.Z`
   — **only with the project owner's explicit go-ahead in that conversation.**
6. Workflow builds the Vite frontend, compiles the Tauri host with the
   in-process Rust engine (frontend embedded via `rust-embed`), signs updater
   artifacts, and publishes the GitHub Release with the NSIS installer +
   `latest.json`.
7. Verify: install the release exe on a clean profile, launch, confirm data
   under `%APPDATA%\com.swuarez.aioffice\` and vault default under
   `Documents\AI Office\brain-vault`.

## Rollback

Publish a patch release (`vX.Y.Z+1`) with the fix — clients update forward.
To stop updates: unpublish the release (clients keep their current version;
`latest.json` disappears and checks fail quietly in the background).

## Local unsigned test build

WebView2: `embedBootstrapper` mode (download at install, +~2 MB).
The fully-offline installer (+127 MB) was rejected on size; covered
machines without WebView2 **and** without internet are out of scope.

```powershell
npm run build           # Vite build -> dist/ (embedded by rust-embed on compile)
npm run tauri -- build  # NSIS installer under src-tauri/target/release/bundle/nsis/
```
