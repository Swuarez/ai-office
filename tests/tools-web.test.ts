import { describe, it, expect, vi, afterEach } from "vitest";
import { openDb } from "../lib/db";
import { getRoomBySlug } from "../lib/rooms";
import { createTask } from "../lib/tasks/store";
import { webFetchTool } from "../lib/tools/web";
import type { ToolContext } from "../lib/tools/types";

function ctx(): ToolContext {
  const db = openDb(":memory:");
  const task = createTask(db, { roomId: getRoomBySlug(db, "coding")!.id, title: "t" });
  return { workspacePath: process.cwd(), taskId: task.id, db, urlCache: new Map() };
}

afterEach(() => vi.unstubAllGlobals());

const HTML = `<!doctype html><html><head><title>Hi</title></head><body><article><h1>Heading</h1><p>${"Real content here. ".repeat(10)}</p></article></body></html>`;

describe("web_fetch", () => {
  it("extracts readable text from HTML", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(HTML, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    })));
    const res = await webFetchTool.execute({ url: "https://example.com/page" }, ctx());
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("Real content here.");
    expect(res.content).not.toContain("<article>");
  });

  it("passes through text/plain", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("plain body", {
      status: 200,
      headers: { "content-type": "text/plain" },
    })));
    const res = await webFetchTool.execute({ url: "https://example.com/x.txt" }, ctx());
    expect(res.content).toContain("plain body");
  });

  it("retries once on 429 honoring Retry-After", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("slow down", { status: 429, headers: { "retry-after": "0" } }))
      .mockResolvedValueOnce(new Response("ok body", { status: 200, headers: { "content-type": "text/plain" } }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await webFetchTool.execute({ url: "https://example.com/limited" }, ctx());
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("ok body");
  });

  it("caches per run: second fetch of same URL does not re-request", async () => {
    const fetchMock = vi.fn(async () => new Response("cached body", {
      status: 200,
      headers: { "content-type": "text/plain" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const c = ctx();
    const a = await webFetchTool.execute({ url: "https://example.com/once" }, c);
    const b = await webFetchTool.execute({ url: "https://example.com/once" }, c);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a.content).toContain("cached body");
    expect(b.content).toContain("(cached)");
    expect(b.content).toContain("cached body");
  });

  it("refuses private/loopback/link-local IP-literal hosts without requesting", async () => {
    const fetchMock = vi.fn(async () => new Response("never", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    for (const url of [
      "http://169.254.169.254/latest/meta-data/",
      "http://127.0.0.1:11434/api",
      "http://192.168.1.10/admin",
      "http://10.0.0.5/x",
      "http://localhost:3000/",
    ]) {
      const res = await webFetchTool.execute({ url }, ctx());
      expect(res.isError).toBe(true);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("errors on unsupported content types and non-http schemes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("pdfbytes", {
      status: 200,
      headers: { "content-type": "application/pdf" },
    })));
    const pdf = await webFetchTool.execute({ url: "https://example.com/doc.pdf" }, ctx());
    expect(pdf.isError).toBe(true);
    const ftp = await webFetchTool.execute({ url: "ftp://example.com/x" }, ctx());
    expect(ftp.isError).toBe(true);
  });

  it("truncates oversized bodies", async () => {
    const big = "x".repeat(600 * 1024);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(big, {
      status: 200,
      headers: { "content-type": "text/plain" },
    })));
    const res = await webFetchTool.execute({ url: "https://example.com/big" }, ctx());
    expect(res.isError).toBeFalsy();
    expect(res.content.length).toBeLessThan(600 * 1024);
    expect(res.content).toMatch(/truncat/i);
  });
});
