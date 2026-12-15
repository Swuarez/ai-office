#!/usr/bin/env node
// Build the desktop sidecar: Next standalone server -> Node SEA executable.
// Output:
//   dist-sidecar/app/                 staged server tree (exe sits at its root)
//   dist-sidecar/app/ai-office-server.exe   SEA binary (also copied to src-tauri/binaries/)
//   dist-sidecar/resources/node/node.exe    plain node copy for MCP stdio spawns
import { execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const stage = join(root, "dist-sidecar", "app");
const exePath = join(stage, "ai-office-server.exe");
const blobPath = join(root, "dist-sidecar", "sea-prep.blob");
const seaConfigPath = join(root, "dist-sidecar", "sea-config.json");

function run(cmdline) {
  console.log(`> ${cmdline}`);
  execSync(cmdline, { stdio: "inherit", cwd: root, shell: true });
}

console.log("== cleaning previous sidecar output ==");
rmSync(join(root, "dist-sidecar"), { recursive: true, force: true });

console.log("== next build ==");
run(process.platform === "win32" ? "npm run build" : "npm run build");

const standalone = join(root, ".next", "standalone");
if (!existsSync(join(standalone, "server.js"))) {
  throw new Error("standalone output missing (.next/standalone/server.js) — is output:'standalone' set?");
}

console.log("== staging sidecar app tree ==");
rmSync(join(root, "dist-sidecar"), { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
cpSync(standalone, stage, { recursive: true });
mkdirSync(join(stage, ".next", "static"), { recursive: true });
cpSync(join(root, ".next", "static"), join(stage, ".next", "static"), { recursive: true });
cpSync(join(root, "public"), join(stage, "public"), { recursive: true });

console.log("== SEA injection (bootstrap loader) ==");
cpSync(process.execPath, exePath);
// SEA mains can only require builtins, so the embedded entry is a tiny
// bootstrap that compiles the on-disk standalone server.js with proper
// CJS module paths (its node_modules/.next resolution then works normally).
const bootstrap = [
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  'const Module = require("node:module");',
  "const candidates = [",
  '  path.join(__dirname, "server.js"),',
  '  path.join(__dirname, "app", "server.js"),',
  '  path.join(process.cwd(), "dist-sidecar", "app", "server.js"),',
  "];",
  'const serverPath = candidates.find((p) => fs.existsSync(p)) || candidates[0];',
  'const code = fs.readFileSync(serverPath, "utf8");',
  "const m = new Module(serverPath, null);",
  "m.filename = serverPath;",
  "m.paths = Module._nodeModulePaths(path.dirname(serverPath));",
  "m._compile(code, serverPath);",
  "",
].join("\n");
writeFileSync(join(stage, "bootstrap.cjs"), bootstrap);
writeFileSync(
  seaConfigPath,
  JSON.stringify(
    {
      main: join(stage, "bootstrap.cjs"),
      output: blobPath,
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: true,
    },
    null,
    2,
  ),
);
run(`"${process.execPath}" --experimental-sea-config "${seaConfigPath}"`);
run(`npx postject "${exePath}" NODE_SEA_BLOB "${blobPath}" --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2`);

console.log("== MCP runtime node copy ==");
const nodeDest = join(root, "dist-sidecar", "resources", "node", "node.exe");
mkdirSync(dirname(nodeDest), { recursive: true });
cpSync(process.execPath, nodeDest);
// Bundle npm so bare `npx` MCP commands work on clean machines (manager
// rewrites them to this node.exe + the npm cli.js below).
const npmSrc = join(dirname(process.execPath), "node_modules", "npm");
const npmDest = join(root, "dist-sidecar", "resources", "node", "lib", "node_modules", "npm");
if (existsSync(npmSrc)) {
  cpSync(npmSrc, npmDest, { recursive: true });
  console.log(`bundled npm tree -> ${npmDest}`);
} else {
  console.warn(`npm tree not found at ${npmSrc} — npx MCP servers need system Node`);
}

// Tauri externalBin expects src-tauri/binaries/<name>-<target-triple>[.exe]
let triple = "x86_64-pc-windows-msvc";
try {
  const out = execSync("rustc -vV", { encoding: "utf8" });
  const host = out.match(/^host: (.+)$/m)?.[1]?.trim();
  if (host) triple = host;
} catch {
  // rustc not available yet (pre-Tauri-scaffold machines): keep default
}
const binariesDir = join(root, "src-tauri", "binaries");
mkdirSync(binariesDir, { recursive: true });
cpSync(exePath, join(binariesDir, `ai-office-server-${triple}.exe`));

console.log(`done: ${exePath}`);
