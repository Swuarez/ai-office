import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../lib/db";
import { getRoomBySlug } from "../lib/rooms";
import { listAgentsByRoom } from "../lib/agents";
import { createMcpServer, cacheServerTools } from "../lib/mcp/store";
import { createSkill, setAgentSkills } from "../lib/skills";
import { GET as getServers, POST as postServer } from "../app/api/mcp/servers/route";
import { POST as postConnect } from "../app/api/mcp/servers/[id]/connect/route";
import { POST as postToggle } from "../app/api/mcp/servers/[id]/toggle/route";
import { POST as postSkill } from "../app/api/skills/route";
import { POST as postAgent } from "../app/api/agents/route";
import { GET as getAgentDetail } from "../app/api/agents/[id]/route";
import { PUT as putAgentSkills } from "../app/api/agents/[id]/skills/route";
import { PUT as putAgentMcpTools } from "../app/api/agents/[id]/mcp-tools/route";

afterEach(() => vi.unstubAllEnvs());

function tempDbEnv() {
  const p = join(mkdtempSync(join(tmpdir(), "aoff-m2api-")), "db.sqlite");
  vi.stubEnv("AI_OFFICE_DB", p);
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("OPENAI_API_KEY", "");
  return p;
}

const jsonReq = (method: string, body: unknown) =>
  new Request("http://x", {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("M2 API routes", () => {
  it("GET /api/mcp/servers masks env values (keys only)", async () => {
    const p = tempDbEnv();
    const db = openDb(p);
    createMcpServer(db, {
      name: "env-srv",
      transport: "stdio",
      command: "node",
      env: { SECRET_TOKEN: "s3cr3t-value-123" },
    });
    db.close();
    const res = await getServers();
    const body = await res.text();
    expect(body).not.toContain("s3cr3t-value-123");
    expect(body).toContain("SECRET_TOKEN");
  });

  it("invalid MCP http URL is rejected at creation", async () => {
    tempDbEnv();
    const res = await postServer(jsonReq("POST", { name: "bad-url", transport: "http", url: "not a url" }));
    expect(res.status).toBe(400);
  });

  it("connect on a disabled server is 409", async () => {
    const p = tempDbEnv();
    const db = openDb(p);
    const srv = createMcpServer(db, { name: "off-srv", transport: "http", url: "http://localhost:9/mcp" });
    db.close();
    const toggled = await postToggle(jsonReq("POST", { enabled: false }), { params: Promise.resolve({ id: srv.id }) });
    expect(toggled.status).toBe(200);
    const res = await postConnect(new Request("http://x", { method: "POST" }), { params: Promise.resolve({ id: srv.id }) });
    expect(res.status).toBe(409);
  });

  it("skills POST duplicate name is 409", async () => {
    tempDbEnv();
    const body = { name: "Dup", description: "", prompt: "p" };
    expect((await postSkill(jsonReq("POST", body))).status).toBe(201);
    expect((await postSkill(jsonReq("POST", body))).status).toBe(409);
  });

  it("agents POST rejects non-string providerId with 400 (no 500)", async () => {
    tempDbEnv();
    const res = await postAgent(jsonReq("POST", { roomSlug: "coding", name: "X", providerId: { evil: true } }));
    expect(res.status).toBe(400);
  });

  it("mcp-tools PUT with malformed entries is 400 and does not wipe assignments", async () => {
    const p = tempDbEnv();
    const db = openDb(p);
    const agent = listAgentsByRoom(db, getRoomBySlug(db, "coding")!.id)[0];
    const srv = createMcpServer(db, { name: "echo-srv", transport: "http", url: "http://localhost:9/mcp" });
    cacheServerTools(db, srv.id, [{ name: "echo", description: "e", inputSchema: { type: "object" } }]);
    db.close();

    const okPut = await putAgentMcpTools(jsonReq("PUT", { tools: [{ serverId: srv.id, toolName: "echo" }] }), {
      params: Promise.resolve({ id: agent.id }),
    });
    expect(okPut.status).toBe(200);

    const bad = await putAgentMcpTools(jsonReq("PUT", { tools: [{ bad: true }] }), {
      params: Promise.resolve({ id: agent.id }),
    });
    expect(bad.status).toBe(400);

    const detail = await getAgentDetail(new Request("http://x"), { params: Promise.resolve({ id: agent.id }) });
    const dj = await detail.json();
    expect(dj.mcpTools).toEqual([{ serverId: srv.id, serverName: "echo-srv", toolName: "echo" }]);
  });

  it("skills PUT with non-string entries is 400", async () => {
    const p = tempDbEnv();
    const db = openDb(p);
    const agent = listAgentsByRoom(db, getRoomBySlug(db, "coding")!.id)[0];
    const skill = createSkill(db, { name: "S1", description: "", prompt: "p" });
    db.close();
    const bad = await putAgentSkills(jsonReq("PUT", { skillIds: [skill.id, 42] }), {
      params: Promise.resolve({ id: agent.id }),
    });
    expect(bad.status).toBe(400);
    const ok = await putAgentSkills(jsonReq("PUT", { skillIds: [skill.id] }), {
      params: Promise.resolve({ id: agent.id }),
    });
    expect(ok.status).toBe(200);
    const detail = await getAgentDetail(new Request("http://x"), { params: Promise.resolve({ id: agent.id }) });
    expect((await detail.json()).skillIds).toEqual([skill.id]);
  });
});
