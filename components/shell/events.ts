import { useEffect, useRef, useState } from "react";

/** Payload shape of the `office` SSE event emitted by the Rust engine. */
export type OfficeEvent = {
  type: string;
  room_id?: string;
  task_id?: string;
  path?: string;
  at?: string;
  agent?: string;
  risk?: string;
  approval_id?: string;
  question?: string;
  title?: string;
  status?: string;
  delta?: string;
};

export type ConnectionStatus = "connecting" | "open" | "closed";

type Listener = (event: OfficeEvent) => void;

const listeners = new Set<Listener>();
const statusListeners = new Set<(s: ConnectionStatus) => void>();
let source: EventSource | null = null;
let status: ConnectionStatus = "connecting";

function setStatus(next: ConnectionStatus) {
  if (status === next) return;
  status = next;
  for (const l of [...statusListeners]) l(next);
}

function ensureSource() {
  if (source || typeof window === "undefined" || typeof EventSource === "undefined") return;
  setStatus("connecting");
  const es = new EventSource("/api/events");
  source = es;
  es.onopen = () => setStatus("open");
  es.onerror = () => {
    setStatus(es.readyState === EventSource.CLOSED ? "closed" : "connecting");
  };
  es.addEventListener("office", (raw) => {
    let data: OfficeEvent;
    try {
      data = JSON.parse((raw as MessageEvent).data) as OfficeEvent;
    } catch {
      return;
    }
    if (!data || typeof data.type !== "string") return;
    for (const l of [...listeners]) l(data);
  });
}

function maybeClose() {
  if (listeners.size === 0 && source) {
    source.close();
    source = null;
    setStatus("closed");
  }
}

/** Subscribe to the shared office SSE stream (one connection for the whole app). */
export function subscribeOffice(listener: Listener): () => void {
  ensureSource();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    maybeClose();
  };
}

export function useOfficeEvents(handler: (event: OfficeEvent) => void) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => subscribeOffice((event) => ref.current(event)), []);
}

export function useConnectionStatus(): ConnectionStatus {
  const [value, setValue] = useState<ConnectionStatus>(status);
  useEffect(() => {
    setValue(status);
    statusListeners.add(setValue);
    return () => {
      statusListeners.delete(setValue);
    };
  }, []);
  return value;
}
