import { mkdirSync, watch, type FSWatcher } from "node:fs";
import type { Db } from "../db";
import { emitOfficeEvent } from "../events";
import { getSettings } from "../settings";
import { syncVault } from "./store";

type BrainServiceState = {
  vaultPath: string;
  db: Db;
  watcher: FSWatcher | null;
  timer: NodeJS.Timeout | null;
};

let state: BrainServiceState | null = null;

function watcherDisabled(): boolean {
  return process.env.AI_OFFICE_NO_WATCH === "1" || Boolean(process.env.VITEST) || process.env.NODE_ENV === "test";
}

function closeState(s: BrainServiceState): void {
  if (s.timer) {
    clearTimeout(s.timer);
    s.timer = null;
  }
  if (s.watcher) {
    try {
      s.watcher.close();
    } catch {
      // already closed
    }
    s.watcher = null;
  }
}

function startWatcher(s: BrainServiceState): void {
  if (watcherDisabled()) return;
  try {
    const watcher = watch(s.vaultPath, { recursive: true }, () => {
      if (state !== s) return;
      if (s.timer) clearTimeout(s.timer);
      s.timer = setTimeout(() => {
        s.timer = null;
        if (state !== s) return;
        try {
          const result = syncVault(s.db, s.vaultPath);
          if (result.changed > 0) emitOfficeEvent({ type: "brain.vault.changed" });
        } catch (err) {
          console.error("brain watcher sync failed:", err);
        }
      }, 250);
      s.timer.unref?.();
    });
    watcher.on("error", () => {
      // Watch failures must never take down the server; manual Reindex still works.
      if (s.watcher === watcher) {
        try {
          watcher.close();
        } catch {
          // already closed
        }
        s.watcher = null;
      }
    });
    s.watcher = watcher;
  } catch {
    // Recursive fs.watch unsupported on this platform/filesystem; fall back to manual Reindex.
  }
}

/**
 * Ensure the Brain vault folder exists, is synced, and (outside tests when
 * enabled) watched for external Obsidian edits. Restarts when settings'
 * vaultPath changes. Watcher-triggered syncs emit `brain.vault.changed`.
 */
export function ensureBrainService(db: Db): { vaultPath: string } {
  const vaultPath = getSettings(db).vaultPath;
  if (state && state.vaultPath === vaultPath && state.db === db) {
    return { vaultPath };
  }
  if (state) closeState(state);
  const next: BrainServiceState = { vaultPath, db, watcher: null, timer: null };
  state = next;
  mkdirSync(vaultPath, { recursive: true });
  syncVault(db, vaultPath);
  startWatcher(next);
  return { vaultPath };
}

/** Stop the watcher and clear service state (used by tests and shutdown). */
export function stopBrainService(): void {
  if (!state) return;
  closeState(state);
  state = null;
}
