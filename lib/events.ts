export type OfficeEvent = {
  type: string;
  roomId?: string;
  taskId?: string;
  path?: string;
  at?: string;
};

type Listener = (e: OfficeEvent) => void;

type EventsGlobal = typeof globalThis & {
  __aiOfficeEventListeners?: Set<Listener>;
};

// Next bundles instrumentation and route handlers separately in dev (and can
// split them into chunks in production), so module-level state would give each
// bundle its own listener set. Keep one bus on globalThis for the process.
function listeners(): Set<Listener> {
  const g = globalThis as EventsGlobal;
  if (!g.__aiOfficeEventListeners) g.__aiOfficeEventListeners = new Set<Listener>();
  return g.__aiOfficeEventListeners;
}

export function emitOfficeEvent(e: OfficeEvent): void {
  const full: OfficeEvent = { ...e, at: e.at ?? new Date().toISOString() };
  for (const fn of listeners()) {
    try {
      fn(full);
    } catch {
      // a broken subscriber must not break the emitter
    }
  }
}

export function subscribeOfficeEvents(fn: Listener): () => void {
  const set = listeners();
  set.add(fn);
  return () => {
    set.delete(fn);
  };
}
