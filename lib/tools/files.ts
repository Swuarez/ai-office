import { closeSync, existsSync, openSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { dirname, join, resolve, sep } from "node:path";
import { intArg, strArg, toolError, type ToolContext, type ToolDef, type ToolResult } from "./types";

const MAX_LIST_ENTRIES = 500;
const MAX_WALK_ENTRIES = 5000;
const MAX_READ_BYTES = 100 * 1024;
const MAX_READ_LINES = 2000;
const MAX_SCAN_BYTES = 16 * 1024 * 1024;

function workspaceReal(workspacePath: string): string {
  const abs = resolve(workspacePath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Resolve `rel` inside the workspace. Throws Error("path outside workspace")
 * on escape — callers in tools convert that to a tool error result.
 */
export function resolveInsideWorkspace(workspacePath: string, rel: string): string {
  const wsReal = workspaceReal(workspacePath);
  const candidate = resolve(wsReal, rel);
  if (candidate !== wsReal && !candidate.startsWith(wsReal + sep)) {
    throw new Error(`path outside workspace: ${rel}`);
  }
  // Symlink escape: if the target exists, its real path must stay inside.
  if (existsSync(candidate)) {
    const real = realpathSync(candidate);
    if (real !== wsReal && !real.startsWith(wsReal + sep)) {
      throw new Error(`path outside workspace: ${rel}`);
    }
    return real;
  }
  // Non-existent target: check the nearest existing ancestor for symlink escape.
  let dir = dirname(candidate);
  while (!existsSync(dir) && dir !== dirname(dir)) dir = dirname(dir);
  if (existsSync(dir)) {
    const realDir = realpathSync(dir);
    if (realDir !== wsReal && !realDir.startsWith(wsReal + sep)) {
      throw new Error(`path outside workspace: ${rel}`);
    }
  }
  return candidate;
}

function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
        if (glob[i + 1] === "/") i++;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp("^" + re + "$");
}

function walkFiles(root: string, out: string[], state: { visited: number; capped: boolean }): void {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (state.capped) return;
    state.visited++;
    if (state.visited > MAX_WALK_ENTRIES) {
      state.capped = true;
      return;
    }
    const full = join(root, e.name);
    if (e.isDirectory()) walkFiles(full, out, state);
    else if (e.isFile()) out.push(full);
  }
}

async function executeFileList(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  try {
    const rel = strArg(args, "path") ?? ".";
    const glob = strArg(args, "glob");
    const dir = resolveInsideWorkspace(ctx.workspacePath, rel);
    if (!existsSync(dir)) return toolError(`path not found: ${rel}`);
    if (!statSync(dir).isDirectory()) return toolError(`not a directory: ${rel}`);

    if (glob) {
      const all: string[] = [];
      const state = { visited: 0, capped: false };
      walkFiles(dir, all, state);
      const wsReal = workspaceReal(ctx.workspacePath);
      const re = globToRegExp(glob);
      const matches = all
        .map((p) => p.slice(wsReal.length + 1))
        .filter((p) => re.test(p))
        .sort();
      const shown = matches.slice(0, MAX_LIST_ENTRIES);
      let note = "";
      if (state.capped) note += `\n[truncated: walk stopped at ${MAX_WALK_ENTRIES} entries]`;
      if (matches.length > MAX_LIST_ENTRIES) note += `\n[truncated at ${MAX_LIST_ENTRIES} entries]`;
      return { content: shown.join("\n") + note };
    }

    const entries = readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    const lines = entries
      .slice(0, MAX_LIST_ENTRIES)
      .map((e) => (e.isDirectory() ? e.name + "/" : e.name));
    const note = entries.length > MAX_LIST_ENTRIES ? `\n[truncated at ${MAX_LIST_ENTRIES} entries]` : "";
    return { content: lines.join("\n") + note };
  } catch (err) {
    return toolError(err instanceof Error ? err.message : String(err));
  }
}

async function executeFileRead(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  try {
    const rel = strArg(args, "path");
    if (!rel) return toolError("path is required");
    const offset = Math.max(1, intArg(args, "offset") ?? 1);
    const limit = Math.min(MAX_READ_LINES, Math.max(1, intArg(args, "limit") ?? MAX_READ_LINES));
    const full = resolveInsideWorkspace(ctx.workspacePath, rel);
    if (!existsSync(full)) return toolError(`file not found: ${rel}`);
    if (!statSync(full).isFile()) return toolError(`not a file: ${rel}`);

    const fd = openSync(full, "r");
    try {
      const head = Buffer.alloc(8192);
      const headBytes = readSync(fd, head, 0, head.length, 0);
      if (head.subarray(0, headBytes).includes(0)) return toolError(`binary file, refusing to read: ${rel}`);

      // Bounded scan: read in chunks, stop as soon as the requested window
      // is collected; refuse files needing >16MB of scan to reach it.
      const decoder = new StringDecoder("utf8");
      const chunk = Buffer.alloc(256 * 1024);
      const out: string[] = [];
      let bytes = 0;
      let scanned = 0;
      let lineNo = 0;
      let leftover = "";
      let eof = false;
      let truncated = false;
      let pos = 0;
      while (!eof && out.length < limit) {
        const n = readSync(fd, chunk, 0, chunk.length, pos);
        if (n === 0) { eof = true; break; }
        pos += n;
        scanned += n;
        if (scanned > MAX_SCAN_BYTES) {
          return toolError(`file too large to scan (16MB limit): ${rel}`);
        }
        leftover += decoder.write(chunk.subarray(0, n));
        let idx: number;
        while ((idx = leftover.indexOf("\n")) >= 0 && out.length < limit) {
          const line = leftover.slice(0, idx);
          leftover = leftover.slice(idx + 1);
          lineNo++;
          if (lineNo >= offset) {
            const numbered = `${lineNo}|${line}`;
            bytes += Buffer.byteLength(numbered) + 1;
            if (bytes > MAX_READ_BYTES) { truncated = true; break; }
            out.push(numbered);
          }
        }
        if (truncated) break;
      }
      if (!truncated && !eof) {
        // stopped because limit reached before EOF
        truncated = true;
        // exact-EOF edge: if the last line landed exactly at EOF, no note needed;
        // probe one more byte to decide
        if (pos >= statSync(full).size) truncated = false;
      }
      if (!truncated && eof && leftover.length > 0) {
        // final unterminated line
        lineNo++;
        if (lineNo >= offset && out.length < limit) {
          const numbered = `${lineNo}|${leftover}`;
          if (bytes + Buffer.byteLength(numbered) + 1 <= MAX_READ_BYTES) out.push(numbered);
          else truncated = true;
        }
      }
      return { content: out.join("\n") + (truncated ? "\n[truncated]" : "") };
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    return toolError(err instanceof Error ? err.message : String(err));
  }
}

export const fileListTool: ToolDef = {
  name: "file_list",
  description: "List files in a workspace directory. Optional glob pattern (e.g. \"**/*.ts\") searches recursively.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Directory relative to workspace (default \".\")" },
      glob: { type: "string", description: "Optional glob pattern matched against workspace-relative paths" },
    },
  },
  execute: executeFileList,
};

export const fileReadTool: ToolDef = {
  name: "file_read",
  description: "Read a workspace file as numbered lines. Use offset/limit for large files.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path relative to workspace" },
      offset: { type: "integer", description: "First line to return, 1-based (default 1)" },
      limit: { type: "integer", description: "Max lines to return (default 2000)" },
    },
    required: ["path"],
  },
  execute: executeFileRead,
};
