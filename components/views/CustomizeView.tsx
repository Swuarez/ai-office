"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

type PublicSettings = {
  vaultPath: string;
  workspacePath: string;
  maxStepsPerTask: number;
  maxTokensPerTask: number;
};

type PublicProvider = {
  id: string;
  name: string;
  kind: string;
  baseURL: string | null;
  defaultModel: string | null;
  enabled: boolean;
  hasKey: boolean;
};

type Payload = { settings: PublicSettings; providers: PublicProvider[] };
type TestState = { busy: boolean; result?: { ok: boolean; latencyMs: number; error?: string } };

type AgentFull = {
  id: string; roomId: string; name: string; role: string | null; color: string | null;
  systemPrompt: string | null; providerId: string | null; model: string | null; enabled: boolean;
};
type Skill = {
  id: string; name: string; description: string | null; prompt: string | null;
  toolAllowlist: string[]; defaultModel: string | null;
};
type McpServer = {
  id: string; name: string; transport: string; command: string | null; args: string[];
  url: string | null; envKeys: string[]; enabled: boolean;
  tools: { name: string; description?: string }[] | null; lastError: string | null;
};
type McpAssignment = { serverId: string; serverName: string; toolName: string };

const BUILTIN_TOOLS = ["file_list", "file_read", "web_fetch", "task_note", "brain_read", "brain_write"];
const PALETTE = ["#8CE0BD", "#8CC4F2", "#F7B894", "#C4B5FD"];

export default function CustomizeView() {
  const [payload, setPayload] = useState<Payload | null>(null);
  const [form, setForm] = useState<PublicSettings>({ vaultPath: "", workspacePath: "", maxStepsPerTask: 12, maxTokensPerTask: 250000 });
  const [saveError, setSaveError] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, TestState>>({});
  const [newProvider, setNewProvider] = useState({
    name: "",
    kind: "openai_compatible",
    baseURL: "",
    apiKey: "",
    defaultModel: "",
  });
  const [addError, setAddError] = useState<string | null>(null);

  // M2 sections state
  const [agents, setAgents] = useState<(AgentFull & { roomSlug: string })[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServer[]>([]);
  const [selectedAgent, setSelectedAgent] = useState<AgentFull | null>(null);
  const [selectedSkillIds, setSelectedSkillIds] = useState<string[]>([]);
  const [selectedMcpTools, setSelectedMcpTools] = useState<McpAssignment[]>([]);
  const [m2Error, setM2Error] = useState<string | null>(null);
  const [newSkill, setNewSkill] = useState({ name: "", description: "", prompt: "", toolAllowlist: [] as string[], defaultModel: "" });
  const [editingSkillId, setEditingSkillId] = useState<string | null>(null);
  const [roomsList, setRoomsList] = useState<{ id: string; slug: string; name: string }[]>([]);
  const [newAgent, setNewAgent] = useState({ roomSlug: "coding", name: "", role: "", color: PALETTE[1], systemPrompt: "" });
  const [newMcp, setNewMcp] = useState({ name: "", transport: "stdio", command: "", args: "", url: "", envText: "" });
  const [connectState, setConnectState] = useState<Record<string, string>>({});
  const [updateMsg, setUpdateMsg] = useState<string | null>(null);

  async function checkForUpdates() {
    setUpdateMsg("Checking…");
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const result = await invoke<string>("check_for_updates");
      setUpdateMsg(result);
    } catch {
      setUpdateMsg("Update check is only available in the desktop app (npm run dev can't self-update).");
    }
  }

  async function loadM2() {
    const [roomsRes, skillsRes, mcpRes] = await Promise.all([
      fetch("/api/rooms"), fetch("/api/skills"), fetch("/api/mcp/servers"),
    ]);
    if (roomsRes.ok) {
      const data = await roomsRes.json();
      setRoomsList(data.rooms.map((r: any) => ({ id: r.id, slug: r.slug, name: r.name })));
      const flat: (AgentFull & { roomSlug: string })[] = [];
      for (const room of data.rooms) {
        for (const a of room.agents) {
          const detailRes = await fetch(`/api/agents/${a.id}`);
          if (detailRes.ok) flat.push({ ...(await detailRes.json()).agent, roomSlug: room.slug });
        }
      }
      setAgents(flat);
    }
    if (skillsRes.ok) setSkills((await skillsRes.json()).skills);
    if (mcpRes.ok) setMcpServers((await mcpRes.json()).servers);
  }

  async function selectAgent(id: string) {
    setM2Error(null);
    const res = await fetch(`/api/agents/${id}`);
    if (!res.ok) { setM2Error(`agent load failed (${res.status})`); return; }
    const data = await res.json();
    setSelectedAgent(data.agent);
    setSelectedSkillIds(data.skillIds ?? []);
    setSelectedMcpTools(data.mcpTools ?? []);
  }

  async function saveAgent(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedAgent) return;
    setM2Error(null);
    const patchRes = await fetch(`/api/agents/${selectedAgent.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: selectedAgent.name, role: selectedAgent.role, color: selectedAgent.color,
        systemPrompt: selectedAgent.systemPrompt, providerId: selectedAgent.providerId || null,
        model: selectedAgent.model || null, enabled: selectedAgent.enabled,
      }),
    });
    if (!patchRes.ok) { setM2Error((await patchRes.json()).error ?? "save failed"); return; }
    const skRes = await fetch(`/api/agents/${selectedAgent.id}/skills`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ skillIds: selectedSkillIds }),
    });
    if (!skRes.ok) { setM2Error((await skRes.json()).error ?? "skill save failed"); return; }
    const mcpRes = await fetch(`/api/agents/${selectedAgent.id}/mcp-tools`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ tools: selectedMcpTools.map((t) => ({ serverId: t.serverId, toolName: t.toolName })) }),
    });
    if (!mcpRes.ok) { setM2Error((await mcpRes.json()).error ?? "mcp save failed"); return; }
    await loadM2();
    await selectAgent(selectedAgent.id);
  }

  async function deleteSelectedAgent() {
    if (!selectedAgent) return;
    if (!window.confirm(`Delete agent ${selectedAgent.name}?`)) return;
    const res = await fetch(`/api/agents/${selectedAgent.id}`, { method: "DELETE" });
    if (!res.ok) { setM2Error((await res.json()).error ?? "delete failed"); return; }
    setSelectedAgent(null);
    await loadM2();
  }

  async function addSkill(e: React.FormEvent) {
    e.preventDefault();
    setM2Error(null);
    if (editingSkillId) {
      const res = await fetch(`/api/skills/${editingSkillId}`, {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: newSkill.name, description: newSkill.description || null,
          prompt: newSkill.prompt || null, toolAllowlist: newSkill.toolAllowlist,
          defaultModel: newSkill.defaultModel || null,
        }),
      });
      if (!res.ok) { setM2Error((await res.json()).error ?? "skill save failed"); return; }
      setEditingSkillId(null);
    } else {
      const res = await fetch("/api/skills", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: newSkill.name, description: newSkill.description || null,
          prompt: newSkill.prompt || null, toolAllowlist: newSkill.toolAllowlist,
          defaultModel: newSkill.defaultModel || null,
        }),
      });
      if (!res.ok) { setM2Error((await res.json()).error ?? "skill create failed"); return; }
    }
    setNewSkill({ name: "", description: "", prompt: "", toolAllowlist: [], defaultModel: "" });
    await loadM2();
  }

  function editSkill(s: Skill) {
    setEditingSkillId(s.id);
    setNewSkill({
      name: s.name, description: s.description ?? "", prompt: s.prompt ?? "",
      toolAllowlist: s.toolAllowlist, defaultModel: s.defaultModel ?? "",
    });
  }

  async function createAgentFn(e: React.FormEvent) {
    e.preventDefault();
    setM2Error(null);
    const res = await fetch("/api/agents", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        roomSlug: newAgent.roomSlug, name: newAgent.name,
        role: newAgent.role || null, color: newAgent.color,
        systemPrompt: newAgent.systemPrompt || null,
      }),
    });
    if (!res.ok) { setM2Error((await res.json()).error ?? "agent create failed"); return; }
    const created = await res.json();
    setNewAgent({ roomSlug: "coding", name: "", role: "", color: PALETTE[1], systemPrompt: "" });
    await loadM2();
    await selectAgent(created.id);
  }

  async function deleteSkillById(id: string) {
    if (!window.confirm("Delete this skill? Agents equipping it will lose it.")) return;
    const res = await fetch(`/api/skills/${id}`, { method: "DELETE" });
    if (!res.ok) { setM2Error((await res.json()).error ?? "delete failed"); return; }
    await loadM2();
  }

  async function addMcpServer(e: React.FormEvent) {
    e.preventDefault();
    setM2Error(null);
    const env: Record<string, string> = {};
    for (const line of newMcp.envText.split("\n")) {
      const [k, ...rest] = line.split("=");
      if (k?.trim()) env[k.trim()] = rest.join("=");
    }
    const res = await fetch("/api/mcp/servers", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: newMcp.name, transport: newMcp.transport,
        command: newMcp.transport === "stdio" ? newMcp.command : null,
        args: newMcp.transport === "stdio" ? newMcp.args.split("\n").map((l) => l.trim()).filter(Boolean) : [],
        url: newMcp.transport === "http" ? newMcp.url : null,
        env,
      }),
    });
    if (!res.ok) { setM2Error((await res.json()).error ?? "mcp create failed"); return; }
    setNewMcp({ name: "", transport: "stdio", command: "", args: "", url: "", envText: "" });
    await loadM2();
  }

  async function connectMcp(id: string) {
    setConnectState((s) => ({ ...s, [id]: "connecting…" }));
    const res = await fetch(`/api/mcp/servers/${id}/connect`, { method: "POST" });
    const data = await res.json().catch(() => ({}));
    setConnectState((s) => ({
      ...s,
      [id]: res.ok ? `connected · ${(data.tools ?? []).length} tools` : `failed: ${data.error ?? res.status}`,
    }));
    await loadM2();
  }

  async function toggleMcp(id: string, enabled: boolean) {
    const res = await fetch(`/api/mcp/servers/${id}/toggle`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    if (!res.ok) { setM2Error((await res.json()).error ?? "toggle failed"); return; }
    await loadM2();
  }

  async function deleteMcp(id: string) {
    const res = await fetch(`/api/mcp/servers/${id}`, { method: "DELETE" });
    if (!res.ok) { setM2Error((await res.json()).error ?? "delete failed"); return; }
    await loadM2();
  }

  async function load() {
    const res = await fetch("/api/settings");
    const data: Payload = await res.json();
    setPayload(data);
    setForm(data.settings);
  }

  useEffect(() => {
    void load();
    void loadM2();
  }, []);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaveError(null);
    const res = await fetch("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(form),
    });
    const data = await res.json();
    if (!res.ok) {
      setSaveError(data.error ?? `request failed (${res.status})`);
      return;
    }
    setPayload(data);
    setForm(data.settings);
  }

  async function addProvider(e: React.FormEvent) {
    e.preventDefault();
    setAddError(null);
    const res = await fetch("/api/providers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: newProvider.name,
        kind: newProvider.kind,
        baseURL: newProvider.baseURL || null,
        apiKey: newProvider.apiKey || null,
        defaultModel: newProvider.defaultModel,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      setAddError(data.error ?? `request failed (${res.status})`);
      return;
    }
    setNewProvider({ name: "", kind: "openai_compatible", baseURL: "", apiKey: "", defaultModel: "" });
    await load();
  }

  async function runTest(id: string) {
    setTests((t) => ({ ...t, [id]: { busy: true } }));
    try {
      const res = await fetch(`/api/providers/${id}/test`, { method: "POST" });
      const result = await res.json();
      setTests((t) => ({ ...t, [id]: { busy: false, result } }));
    } catch (err) {
      setTests((t) => ({
        ...t,
        [id]: { busy: false, result: { ok: false, latencyMs: 0, error: String(err) } },
      }));
    }
  }

  if (!payload) return <div style={{ padding: 24 }}>Loading…</div>;

  const inputCls = "w-full rounded bg-neutral-900 border border-neutral-700 px-3 py-2 text-sm";
  const labelCls = "block text-sm text-neutral-300 mb-1";

  return (
    <div style={{ position: "absolute", inset: 0, overflowY: "auto" }}>
      <div style={{ maxWidth: 760, margin: "0 auto", padding: "76px 16px 120px", display: "flex", flexDirection: "column", gap: 40 }}>
      <header>
        <h1 style={{ fontSize: 26, fontWeight: 600, letterSpacing: "-0.02em" }}>Customize</h1>
        <p className="muted" style={{ fontSize: 13, marginTop: 6 }}>
          Providers, agents, skills, MCP servers, and guardrails — everything your office runs on.
        </p>
      </header>

      <section>
        <h2 className="text-lg font-medium mb-3">Workspace</h2>
        <form onSubmit={save} className="space-y-4">
          <div>
            <label className={labelCls} htmlFor="vaultPath">Brain vault path</label>
            <input id="vaultPath" className={inputCls} value={form.vaultPath}
              onChange={(e) => setForm({ ...form, vaultPath: e.target.value })} />
          </div>
          <div>
            <label className={labelCls} htmlFor="workspacePath">Workspace path</label>
            <input id="workspacePath" className={inputCls} value={form.workspacePath}
              onChange={(e) => setForm({ ...form, workspacePath: e.target.value })} />
          </div>
          <div>
            <label className={labelCls} htmlFor="maxSteps">Max steps per task</label>
            <input id="maxSteps" type="number" min={1} className={inputCls} value={form.maxStepsPerTask}
              onChange={(e) => setForm({ ...form, maxStepsPerTask: Number(e.target.value) })} />
          </div>
          <div>
            <label className={labelCls} htmlFor="maxTokens">Max tokens per task run</label>
            <input id="maxTokens" type="number" min={1} className={inputCls} value={form.maxTokensPerTask}
              onChange={(e) => setForm({ ...form, maxTokensPerTask: Number(e.target.value) })} />
          </div>
          {saveError && <p className="text-sm text-red-400">{saveError}</p>}
          <button type="submit" className="rounded bg-sky-600 px-4 py-2 text-sm font-medium hover:bg-sky-500">
            Save
          </button>
        </form>
      </section>

      <section>
        <h2 className="text-lg font-medium mb-3">Providers</h2>
        {payload.providers.length === 0 ? (
          <p className="text-sm text-neutral-400">No providers yet. Add one below.</p>
        ) : (
          <ul className="space-y-3">
            {payload.providers.map((p) => (
              <li key={p.id} className="rounded border border-neutral-800 p-4">
                <div className="flex items-baseline justify-between gap-4">
                  <div>
                    <span className="font-medium">{p.name}</span>{" "}
                    <span className="text-xs text-neutral-400">{p.kind}</span>
                  </div>
                  <span className={`text-xs ${p.hasKey ? "text-emerald-400" : "text-amber-400"}`}>
                    {p.hasKey ? "key set" : "no key"}
                  </span>
                </div>
                <p className="text-sm text-neutral-400 mt-1">
                  {p.defaultModel ?? "—"}
                  {p.baseURL ? ` · ${p.baseURL}` : ""}
                </p>
                <div className="mt-2 flex items-center gap-3">
                  <button type="button" onClick={() => runTest(p.id)} disabled={tests[p.id]?.busy}
                    className="rounded bg-neutral-800 px-3 py-1 text-sm hover:bg-neutral-700 disabled:opacity-50">
                    {tests[p.id]?.busy ? "Testing…" : "Test"}
                  </button>
                  {tests[p.id]?.result && (
                    <span className={`text-sm ${tests[p.id].result!.ok ? "text-emerald-400" : "text-red-400"}`}>
                      {tests[p.id].result!.ok
                        ? `OK · ${tests[p.id].result!.latencyMs} ms`
                        : `Failed: ${tests[p.id].result!.error ?? "unknown error"}`}
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}

        <form onSubmit={addProvider} className="mt-6 space-y-4 rounded border border-neutral-800 p-4">
          <h3 className="font-medium">Add provider</h3>
          <div>
            <label className={labelCls} htmlFor="pname">Name</label>
            <input id="pname" className={inputCls} required value={newProvider.name}
              onChange={(e) => setNewProvider({ ...newProvider, name: e.target.value })} />
          </div>
          <div>
            <label className={labelCls} htmlFor="pkind">Kind</label>
            <select id="pkind" className={inputCls} value={newProvider.kind}
              onChange={(e) => setNewProvider({ ...newProvider, kind: e.target.value })}>
              <option value="openai_compatible">OpenAI-compatible</option>
              <option value="anthropic">Anthropic</option>
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="pbase">Base URL (optional)</label>
            <input id="pbase" className={inputCls} placeholder="https://api.openai.com/v1" value={newProvider.baseURL}
              onChange={(e) => setNewProvider({ ...newProvider, baseURL: e.target.value })} />
          </div>
          <div>
            <label className={labelCls} htmlFor="pkey">API key (optional; stored server-side)</label>
            <input id="pkey" type="password" className={inputCls} autoComplete="off" value={newProvider.apiKey}
              onChange={(e) => setNewProvider({ ...newProvider, apiKey: e.target.value })} />
          </div>
          <div>
            <label className={labelCls} htmlFor="pmodel">Default model</label>
            <input id="pmodel" className={inputCls} required placeholder="gpt-4o-mini / claude-sonnet-4-5" value={newProvider.defaultModel}
              onChange={(e) => setNewProvider({ ...newProvider, defaultModel: e.target.value })} />
          </div>
          {addError && <p className="text-sm text-red-400">{addError}</p>}
          <button type="submit" className="rounded bg-sky-600 px-4 py-2 text-sm font-medium hover:bg-sky-500">
            Add provider
          </button>
        </form>
      </section>

      {m2Error && <p className="rounded border border-red-900 bg-red-950 px-4 py-3 text-sm text-red-300">{m2Error}</p>}

      <section>
        <h2 className="text-lg font-medium mb-3">Agents</h2>
        <form onSubmit={createAgentFn} className="mb-4 space-y-3 rounded border border-neutral-800 p-4">
          <h3 className="font-medium">New agent</h3>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelCls} htmlFor="naroom">Room</label>
              <select id="naroom" className={inputCls} value={newAgent.roomSlug}
                onChange={(e) => setNewAgent({ ...newAgent, roomSlug: e.target.value })}>
                {roomsList.map((r) => <option key={r.slug} value={r.slug}>{r.name}</option>)}
              </select>
            </div>
            <div>
              <label className={labelCls} htmlFor="naname">Name</label>
              <input id="naname" className={inputCls} required value={newAgent.name}
                onChange={(e) => setNewAgent({ ...newAgent, name: e.target.value })} />
            </div>
          </div>
          <div>
            <label className={labelCls} htmlFor="narole">Role (optional)</label>
            <input id="narole" className={inputCls} value={newAgent.role}
              onChange={(e) => setNewAgent({ ...newAgent, role: e.target.value })} />
          </div>
          <div>
            <span className={labelCls}>Avatar color</span>
            <div className="flex gap-2">
              {PALETTE.map((c) => (
                <button key={c} type="button" aria-label={`color ${c}`}
                  onClick={() => setNewAgent({ ...newAgent, color: c })}
                  className={`h-8 w-8 rounded-full border-2 ${newAgent.color === c ? "border-white" : "border-transparent"}`}
                  style={{ backgroundColor: c }} />
              ))}
            </div>
          </div>
          <button type="submit" className="rounded bg-sky-600 px-4 py-2 text-sm font-medium hover:bg-sky-500">Add agent</button>
        </form>
        {agents.length === 0 ? (
          <p className="text-sm text-neutral-400">No agents yet.</p>
        ) : (
          <ul className="space-y-2">
            {agents.map((a) => (
              <li key={a.id}>
                <button type="button" onClick={() => void selectAgent(a.id)}
                  className={`flex w-full items-center gap-3 rounded border px-4 py-3 text-left text-sm ${
                    selectedAgent?.id === a.id ? "border-sky-600" : "border-neutral-800 hover:border-neutral-600"}`}>
                  <span className="h-3 w-3 rounded-full" style={{ backgroundColor: a.color ?? "#888" }} />
                  <span className="font-medium">{a.name}</span>
                  <span className="text-xs text-neutral-400">{a.role ?? ""} · {a.roomSlug}</span>
                  <span className={`ml-auto text-xs ${a.enabled ? "text-emerald-400" : "text-neutral-500"}`}>
                    {a.enabled ? "enabled" : "disabled"}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}

        {selectedAgent && (
          <form onSubmit={saveAgent} className="mt-4 space-y-4 rounded border border-neutral-800 p-4">
            <h3 className="font-medium">Edit {selectedAgent.name}</h3>
            <div>
              <label className={labelCls} htmlFor="aname">Name</label>
              <input id="aname" className={inputCls} required value={selectedAgent.name}
                onChange={(e) => setSelectedAgent({ ...selectedAgent, name: e.target.value })} />
            </div>
            <div>
              <label className={labelCls} htmlFor="arole">Role</label>
              <input id="arole" className={inputCls} value={selectedAgent.role ?? ""}
                onChange={(e) => setSelectedAgent({ ...selectedAgent, role: e.target.value || null })} />
            </div>
            <div>
              <span className={labelCls}>Avatar color</span>
              <div className="flex gap-2">
                {PALETTE.map((c) => (
                  <button key={c} type="button" aria-label={`color ${c}`}
                    onClick={() => setSelectedAgent({ ...selectedAgent, color: c })}
                    className={`h-8 w-8 rounded-full border-2 ${selectedAgent.color === c ? "border-white" : "border-transparent"}`}
                    style={{ backgroundColor: c }} />
                ))}
              </div>
            </div>
            <div>
              <label className={labelCls} htmlFor="aprompt">System prompt</label>
              <textarea id="aprompt" className={inputCls} rows={4} value={selectedAgent.systemPrompt ?? ""}
                onChange={(e) => setSelectedAgent({ ...selectedAgent, systemPrompt: e.target.value || null })} />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls} htmlFor="aprovider">Provider (blank = first enabled)</label>
                <select id="aprovider" className={inputCls} value={selectedAgent.providerId ?? ""}
                  onChange={(e) => setSelectedAgent({ ...selectedAgent, providerId: e.target.value || null })}>
                  <option value="">First enabled provider</option>
                  {payload.providers.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelCls} htmlFor="amodel">Model override (optional)</label>
                <input id="amodel" className={inputCls} value={selectedAgent.model ?? ""} placeholder="provider default"
                  onChange={(e) => setSelectedAgent({ ...selectedAgent, model: e.target.value || null })} />
              </div>
            </div>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={selectedAgent.enabled}
                onChange={(e) => setSelectedAgent({ ...selectedAgent, enabled: e.target.checked })} />
              Enabled
            </label>

            <div>
              <span className={labelCls}>Equipped skills</span>
              <div className="flex flex-wrap gap-2">
                {skills.map((s) => (
                  <label key={s.id} className="flex items-center gap-2 rounded-full border border-neutral-700 px-3 py-1.5 text-sm">
                    <input type="checkbox" checked={selectedSkillIds.includes(s.id)}
                      onChange={(e) => setSelectedSkillIds(e.target.checked
                        ? [...selectedSkillIds, s.id]
                        : selectedSkillIds.filter((x) => x !== s.id))} />
                    {s.name}
                  </label>
                ))}
                {skills.length === 0 && <span className="text-sm text-neutral-500">No skills yet — create one below.</span>}
              </div>
            </div>

            <div>
              <span className={labelCls}>MCP tools</span>
              <div className="space-y-2">
                {mcpServers.map((srv) => (
                  <div key={srv.id}>
                    <p className="text-xs text-neutral-500">{srv.name}</p>
                    <div className="mt-1 flex flex-wrap gap-2">
                      {(srv.tools ?? []).map((t) => {
                        const assigned = selectedMcpTools.some((x) => x.serverId === srv.id && x.toolName === t.name);
                        return (
                          <label key={t.name} className="flex items-center gap-2 rounded-full border border-neutral-700 px-3 py-1.5 text-sm">
                            <input type="checkbox" checked={assigned}
                              onChange={(e) => setSelectedMcpTools(e.target.checked
                                ? [...selectedMcpTools, { serverId: srv.id, serverName: srv.name, toolName: t.name }]
                                : selectedMcpTools.filter((x) => !(x.serverId === srv.id && x.toolName === t.name)))} />
                            {t.name}
                          </label>
                        );
                      })}
                      {!srv.tools?.length && <span className="text-xs text-neutral-500">not connected yet</span>}
                    </div>
                  </div>
                ))}
                {mcpServers.length === 0 && <span className="text-sm text-neutral-500">No MCP servers yet.</span>}
              </div>
            </div>

            <div className="flex gap-2">
              <button type="submit" className="rounded bg-sky-600 px-4 py-2 text-sm font-medium hover:bg-sky-500">Save agent</button>
              <button type="button" onClick={() => void deleteSelectedAgent()}
                className="rounded bg-red-900 px-4 py-2 text-sm hover:bg-red-800">Delete agent</button>
            </div>
          </form>
        )}
      </section>

      <section>
        <h2 className="text-lg font-medium mb-3">Skills</h2>
        {skills.length === 0 ? (
          <p className="text-sm text-neutral-400">No skills yet.</p>
        ) : (
          <ul className="space-y-2">
            {skills.map((s) => (
              <li key={s.id} className="flex items-center gap-3 rounded border border-neutral-800 px-4 py-3 text-sm">
                <div>
                  <span className="font-medium">{s.name}</span>
                  <span className="text-xs text-neutral-400"> · {s.toolAllowlist.length ? s.toolAllowlist.join(", ") : "all built-in tools"}</span>
                  {s.description && <p className="text-xs text-neutral-500">{s.description}</p>}
                </div>
                <button type="button" onClick={() => editSkill(s)}
                  className="ml-auto rounded bg-neutral-800 px-3 py-1 text-xs hover:bg-neutral-700">Edit</button>
                <button type="button" onClick={() => void deleteSkillById(s.id)}
                  className="rounded bg-neutral-800 px-3 py-1 text-xs hover:bg-neutral-700">Delete</button>
              </li>
            ))}
          </ul>
        )}
        <form onSubmit={addSkill} className="mt-4 space-y-4 rounded border border-neutral-800 p-4">
          <h3 className="font-medium">{editingSkillId ? "Edit skill" : "New skill"}</h3>
          <div>
            <label className={labelCls} htmlFor="skname">Name</label>
            <input id="skname" className={inputCls} required value={newSkill.name}
              onChange={(e) => setNewSkill({ ...newSkill, name: e.target.value })} />
          </div>
          <div>
            <label className={labelCls} htmlFor="skdesc">Description</label>
            <input id="skdesc" className={inputCls} value={newSkill.description}
              onChange={(e) => setNewSkill({ ...newSkill, description: e.target.value })} />
          </div>
          <div>
            <label className={labelCls} htmlFor="skprompt">Prompt appended when equipped</label>
            <textarea id="skprompt" className={inputCls} rows={3} value={newSkill.prompt}
              onChange={(e) => setNewSkill({ ...newSkill, prompt: e.target.value })} />
          </div>
          <div>
            <span className={labelCls}>Restrict built-in tools to (none checked = all)</span>
            <div className="flex flex-wrap gap-2">
              {BUILTIN_TOOLS.map((t) => (
                <label key={t} className="flex items-center gap-2 rounded-full border border-neutral-700 px-3 py-1.5 text-sm">
                  <input type="checkbox" checked={newSkill.toolAllowlist.includes(t)}
                    onChange={(e) => setNewSkill({
                      ...newSkill,
                      toolAllowlist: e.target.checked
                        ? [...newSkill.toolAllowlist, t]
                        : newSkill.toolAllowlist.filter((x) => x !== t),
                    })} />
                  {t}
                </label>
              ))}
            </div>
          </div>
          <button type="submit" className="rounded bg-sky-600 px-4 py-2 text-sm font-medium hover:bg-sky-500">
            {editingSkillId ? "Save skill" : "Add skill"}
          </button>
          {editingSkillId && (
            <button type="button" onClick={() => { setEditingSkillId(null); setNewSkill({ name: "", description: "", prompt: "", toolAllowlist: [], defaultModel: "" }); }}
              className="ml-2 rounded bg-neutral-800 px-4 py-2 text-sm hover:bg-neutral-700">Cancel edit</button>
          )}
        </form>
      </section>

      <section>
        <h2 className="text-lg font-medium mb-3">MCP servers</h2>
        {mcpServers.length === 0 ? (
          <p className="text-sm text-neutral-400">No MCP servers yet. Add one below, then Connect to discover its tools.</p>
        ) : (
          <ul className="space-y-2">
            {mcpServers.map((srv) => (
              <li key={srv.id} className="rounded border border-neutral-800 px-4 py-3 text-sm">
                <div className="flex items-center gap-3">
                  <span className="font-medium">{srv.name}</span>
                  <span className="text-xs text-neutral-400">{srv.transport}{srv.enabled ? "" : " · disabled"}</span>
                  <span className="ml-auto flex gap-2">
                    <button type="button" onClick={() => void toggleMcp(srv.id, !srv.enabled)}
                      className="rounded bg-neutral-800 px-3 py-1 text-xs hover:bg-neutral-700">
                      {srv.enabled ? "Disable" : "Enable"}
                    </button>
                    <button type="button" onClick={() => void connectMcp(srv.id)}
                      className="rounded bg-neutral-800 px-3 py-1 text-xs hover:bg-neutral-700">Connect</button>
                    <button type="button" onClick={() => void deleteMcp(srv.id)}
                      className="rounded bg-red-900 px-3 py-1 text-xs hover:bg-red-800">Delete</button>
                  </span>
                </div>
                <p className="mt-1 text-xs text-neutral-500">
                  {srv.transport === "stdio" ? `${srv.command ?? ""} ${(srv.args ?? []).join(" ")}` : srv.url}
                  {srv.tools ? ` · ${srv.tools.length} tools cached` : " · not connected"}
                </p>
                {srv.tools && srv.tools.length > 0 && (
                  <p className="mt-1 text-xs text-neutral-400">{srv.tools.map((t) => t.name).join(", ")}</p>
                )}
                {connectState[srv.id] && <p className="mt-1 text-xs text-sky-300">{connectState[srv.id]}</p>}
                {srv.lastError && <p className="mt-1 text-xs text-red-400">last error: {srv.lastError}</p>}
              </li>
            ))}
          </ul>
        )}
        <form onSubmit={addMcpServer} className="mt-4 space-y-4 rounded border border-neutral-800 p-4">
          <h3 className="font-medium">Add MCP server</h3>
          <div>
            <label className={labelCls} htmlFor="mname">Name (lowercase, digits, hyphens)</label>
            <input id="mname" className={inputCls} required value={newMcp.name} placeholder="filesystem"
              onChange={(e) => setNewMcp({ ...newMcp, name: e.target.value })} />
          </div>
          <div>
            <label className={labelCls} htmlFor="mtransport">Transport</label>
            <select id="mtransport" className={inputCls} value={newMcp.transport}
              onChange={(e) => setNewMcp({ ...newMcp, transport: e.target.value })}>
              <option value="stdio">stdio (local process)</option>
              <option value="http">http (remote endpoint)</option>
            </select>
          </div>
          {newMcp.transport === "stdio" ? (
            <>
              <div>
                <label className={labelCls} htmlFor="mcommand">Command</label>
                <input id="mcommand" className={inputCls} required value={newMcp.command} placeholder="npx"
                  onChange={(e) => setNewMcp({ ...newMcp, command: e.target.value })} />
              </div>
              <div>
                <label className={labelCls} htmlFor="margs">Arguments (one per line — paths with spaces stay intact)</label>
                <textarea id="margs" className={inputCls} rows={3} value={newMcp.args}
                  placeholder={"-y\n@modelcontextprotocol/server-filesystem\nD:\\AI APP\\workspace"}
                  onChange={(e) => setNewMcp({ ...newMcp, args: e.target.value })} />
              </div>
            </>
          ) : (
            <div>
              <label className={labelCls} htmlFor="murl">URL</label>
              <input id="murl" className={inputCls} required value={newMcp.url} placeholder="http://localhost:3001/mcp"
                onChange={(e) => setNewMcp({ ...newMcp, url: e.target.value })} />
            </div>
          )}
          <div>
            <label className={labelCls} htmlFor="menv">Env (one KEY=value per line, optional)</label>
            <textarea id="menv" className={inputCls} rows={2} value={newMcp.envText}
              onChange={(e) => setNewMcp({ ...newMcp, envText: e.target.value })} />
          </div>
          <button type="submit" className="rounded bg-sky-600 px-4 py-2 text-sm font-medium hover:bg-sky-500">Add server</button>
        </form>
      </section>

      <section>
        <h2 className="text-lg font-medium mb-3">About</h2>
        <div className="rounded border border-neutral-800 p-4 text-sm">
          <p>AI Office — auto-update via GitHub Releases (desktop shell).</p>
          <button type="button" onClick={() => void checkForUpdates()}
            className="mt-3 rounded bg-neutral-800 px-4 py-2 text-sm hover:bg-neutral-700">
            Check for updates
          </button>
          {updateMsg && <p className="mt-2 text-xs text-neutral-400">{updateMsg}</p>}
        </div>
      </section>
      </div>
    </div>
  );
}
