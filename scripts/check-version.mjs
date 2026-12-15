#!/usr/bin/env node
// Version lockstep guard: tag (GITHUB_REF_NAME) must equal version in
// package.json, src-tauri/tauri.conf.json, and src-tauri/Cargo.toml.
import { readFileSync } from "node:fs";

const tag = (process.env.GITHUB_REF_NAME ?? "").replace(/^v/, "");
if (!tag) {
  console.error("GITHUB_REF_NAME not set");
  process.exit(1);
}
const pkg = JSON.parse(readFileSync("package.json", "utf8")).version;
const conf = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8")).version;
const cargo = readFileSync("src-tauri/Cargo.toml", "utf8").match(/^version\s*=\s*"([^"]+)"/m)?.[1];
for (const [name, v] of [["package.json", pkg], ["src-tauri/tauri.conf.json", conf], ["src-tauri/Cargo.toml", cargo]]) {
  if (v !== tag) {
    console.error(`${name} version ${v} != tag ${tag}`);
    process.exit(1);
  }
}
console.log(`version lockstep ok: ${tag}`);
