#!/usr/bin/env node
// Starts the Rust engine and the Vite dev server together for web-style dev.
// The Tauri desktop shell (`npm run tauri dev`) starts its own engine instead.
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const port = process.env.PORT || "47821";
const host = process.env.AI_OFFICE_HOST || "127.0.0.1";
const isWin = process.platform === "win32";
const children = [];
let shuttingDown = false;

function start(cmd, args, extraEnv = {}) {
  const options = {
    cwd: root,
    env: { ...process.env, PORT: port, ...extraEnv },
    stdio: "inherit",
  };
  // Windows needs a shell for npm/cargo shims; pass a single command string so
  // Node does not warn about unescaped args with shell: true (DEP0190).
  const child = isWin
    ? spawn([cmd, ...args].join(" "), { ...options, shell: true })
    : spawn(cmd, args, options);
  children.push(child);
  return child;
}

function stop(child) {
  if (!child || child.exitCode !== null) return;
  if (isWin) {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill("SIGTERM");
  }
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) stop(child);
  setTimeout(() => process.exit(code), 300);
}

async function waitForEngine(base) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return true;
    } catch {
      // still compiling/starting
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

const base = `http://${host}:${port}`;
console.log(`Starting engine on ${base} ...`);
const engine = start("cargo", [
  "run",
  "--manifest-path",
  "src-tauri/Cargo.toml",
  "-p",
  "ai-office-engine",
  "--bin",
  "ai-office-server",
]);
engine.on("exit", (code) => {
  if (!shuttingDown) {
    console.error(`engine exited with code ${code}`);
    shutdown(code ?? 1);
  }
});

if (!(await waitForEngine(base))) {
  console.error("Engine did not become healthy in time.");
  shutdown(1);
} else {
  console.log("Engine healthy. Starting Vite on http://localhost:1420 ...");
  const vite = start("npm", ["run", "dev"]);
  vite.on("exit", (code) => {
    if (!shuttingDown) shutdown(code ?? 0);
  });
  console.log(`\nOpen http://localhost:1420  (API: ${base})\n`);
}
