#!/usr/bin/env node
// Runs every local check: typecheck, unit tests, frontend build, engine tests,
// and a compile check of the Tauri desktop host.
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const steps = [
  { name: "typecheck", cmd: "npm", args: ["run", "typecheck"] },
  { name: "vitest", cmd: "npm", args: ["test"] },
  { name: "vite build", cmd: "npm", args: ["run", "build"] },
  {
    name: "engine tests",
    cmd: "cargo",
    args: ["test", "--manifest-path", "src-tauri/Cargo.toml", "-p", "ai-office-engine"],
  },
  {
    name: "tauri host check",
    cmd: "cargo",
    args: ["check", "--manifest-path", "src-tauri/Cargo.toml"],
  },
];

const shell = process.platform === "win32";
let failed = 0;

for (const step of steps) {
  const started = Date.now();
  console.log(`\n=== ${step.name} ===`);
  // Windows needs a shell for npm/cargo shims; pass a single command string so
  // Node does not warn about unescaped args with shell: true (DEP0190).
  const result = shell
    ? spawnSync([step.cmd, ...step.args].join(" "), { cwd: root, stdio: "inherit", shell: true })
    : spawnSync(step.cmd, step.args, { cwd: root, stdio: "inherit" });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (result.status !== 0) {
    console.error(`\nFAIL ${step.name} (${seconds}s)`);
    failed = 1;
    break;
  }
  console.log(`ok ${step.name} (${seconds}s)`);
}

if (failed) process.exit(1);
console.log("\nAll checks passed.");
