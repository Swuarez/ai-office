export type OfficeEvent = {
  type: string;
  roomId?: string;
  taskId?: string;
  path?: string;
  at?: string;
};

type Listener = (e: OfficeEvent) => void;

const listeners = new Set<Listener>();

export function emitOfficeEvent(e: OfficeEvent): void {
  const full: OfficeEvent = { ...e, at: e.at ?? new Date().toISOString() };
  for (const fn of listeners) {
    try {
      fn(full);
    } catch {
      // a broken subscriber must not break the emitter
    }
  }
}

export function subscribeOfficeEvents(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
