import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { isIP } from "node:net";
import { strArg, toolError, type ToolContext, type ToolDef, type ToolResult } from "./types";

const MAX_BODY_BYTES = 512 * 1024;
const TIMEOUT_MS = 15000;
const MAX_RETRY_DELAY_MS = 5000;

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 (incl. 192.0.0.170 NAT64 well-known)
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10 (cloud metadata 100.100.100.200)
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking 198.18.0.0/15
  if (a >= 224) return true; // multicast 224/4 + reserved 240/4 (incl. 255.255.255.255)
  return false;
}

function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  const ipVersion = isIP(host);
  if (ipVersion === 4) return isPrivateIpv4(host);
  if (ipVersion === 6) {
    if (host === "::1") return true;
    const first = parseInt(host.split(":")[0] || "0", 16);
    if ((first & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
    if ((first & 0xfe00) === 0xfc00) return true; // unique-local fc00::/7
    return true; // any other IP-literal v6: refuse conservatively in M1
  }
  return false;
}

function parseRetryAfterMs(header: string | null): number {
  if (!header) return 1000;
  const secs = Number(header);
  if (Number.isFinite(secs)) return Math.min(Math.max(secs, 0) * 1000, MAX_RETRY_DELAY_MS);
  const when = Date.parse(header);
  if (!Number.isNaN(when)) return Math.min(Math.max(when - Date.now(), 0), MAX_RETRY_DELAY_MS);
  return 1000;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function readCapped(res: Response): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) {
    return { text: await res.text(), truncated: false };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        truncated = true;
        chunks.push(value.subarray(0, value.byteLength - (total - MAX_BODY_BYTES)));
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const buf = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  return { text: buf.toString("utf8"), truncated };
}

function extractReadableHtml(html: string): string {
  try {
    const { document } = parseHTML(html);
    const parsed = new Readability(document).parse();
    if (parsed?.textContent?.trim()) return parsed.textContent.trim();
  } catch {
    // fall through to crude strip
  }
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function executeWebFetch(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const urlStr = strArg(args, "url");
  if (!urlStr) return toolError("url is required");
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    return toolError(`invalid URL: ${urlStr}`);
  }
  const validate = (u: URL): string | undefined => {
    if (u.protocol !== "http:" && u.protocol !== "https:") return `unsupported URL scheme: ${u.protocol}`;
    if (isBlockedHost(u.hostname)) return `refusing to fetch private/loopback address: ${u.hostname}`;
    return undefined;
  };
  const bad = validate(url);
  if (bad) return toolError(bad);
  const cached = ctx.urlCache.get(urlStr);
  if (cached !== undefined) {
    return { content: `(cached) ${cached}` };
  }

  const signal = ctx.signal
    ? AbortSignal.any([ctx.signal, AbortSignal.timeout(TIMEOUT_MS)])
    : AbortSignal.timeout(TIMEOUT_MS);
  const headers = { "user-agent": "AI-Office/0.1", accept: "text/html, text/plain;q=0.9, text/markdown;q=0.9" };

  // Manual redirects (max 5 hops), re-validating scheme + host on every hop,
  // so a public URL cannot bounce the fetch onto a private address.
  const fetchChain = async (start: URL): Promise<Response> => {
    let current = start;
    for (let hop = 0; ; hop++) {
      const res = await fetch(current, { headers, signal, redirect: "manual" });
      if (![301, 302, 303, 307, 308].includes(res.status)) return res;
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!location) return res;
      if (hop >= 5) throw new Error("too many redirects");
      const next = new URL(location, current);
      const badNext = validate(next);
      if (badNext) throw new Error(`refusing redirect: ${badNext}`);
      current = next;
    }
  };

  let res: Response;
  try {
    res = await fetchChain(url);
    if (res.status === 429 || res.status === 503) {
      const delay = parseRetryAfterMs(res.headers.get("retry-after"));
      await res.body?.cancel().catch(() => {});
      if (delay > 0) await sleep(delay);
      res = await fetchChain(url);
    }
  } catch (err) {
    return toolError(`fetch failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!res.ok) {
    let snippet = "";
    try {
      snippet = (await readCapped(res)).text.slice(0, 200);
    } catch {
      snippet = "";
    }
    return toolError(`HTTP ${res.status} from ${urlStr}${snippet ? `: ${snippet}` : ""}`);
  }

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  let text: string;
  let truncated: boolean;
  try {
    ({ text, truncated } = await readCapped(res));
  } catch (err) {
    return toolError(`fetch failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  let content: string;
  if (contentType.includes("text/html")) {
    content = extractReadableHtml(text);
  } else if (contentType.startsWith("text/") || contentType === "") {
    content = text;
  } else {
    return toolError(`unsupported content type: ${contentType || "(none)"}`);
  }
  if (truncated) content += "\n[truncated]";
  ctx.urlCache.set(urlStr, content);
  return { content };
}

export const webFetchTool: ToolDef = {
  name: "web_fetch",
  description:
    "Fetch a public URL and return its readable text. HTML is converted to plain text. Use for reading pages and docs.",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "Absolute http(s) URL to fetch" },
    },
    required: ["url"],
  },
  execute: executeWebFetch,
};
