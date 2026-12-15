import { describe, it, expect, vi } from "vitest";

describe("office event bus", () => {
  it("shares subscribers across separately loaded module instances", async () => {
    vi.resetModules();
    const first = await import("../lib/events");
    const seen: string[] = [];
    const unsubscribe = first.subscribeOfficeEvents((e) => seen.push(e.type));

    vi.resetModules();
    const second = await import("../lib/events");
    second.emitOfficeEvent({ type: "brain.vault.changed" });

    unsubscribe();
    expect(seen).toEqual(["brain.vault.changed"]);
  });
});
