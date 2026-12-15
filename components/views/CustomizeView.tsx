import { useCallback, useEffect, useRef, useState } from "react";
import { useOfficeEvents } from "../shell/events";
import { formatCost, formatTokens } from "../shell/format";
import type { UsageInfo } from "../shell/types";

type PublicSettings = {
  vaultPath: string;
  workspacePath: string;
  maxStepsPerTask: number;
  maxTokensPerTask: number;
  curatorEnabled: boolean;
  curatorThreshold: number;
  curatorProviderId: string | null;
  curatorModel: string | null;
  inputCostPerMillion: number;
  outputCostPerMillion: number;
};

type PublicProvider = {
  id: string;
  name: string;
  kind: string;
  baseUrl: string | null;
  defaultModel: string | null;
  enabled: boolean;
  hasKey: boolean;
};

type Payload = { settings: PublicSettings; providers: PublicProvider[] };
type TestState = { busy: boolean; result?: { ok: boolean; latencyMs: number; error?: string } };

type AgentFull = {
  id: string;
  roomId: string;
  name: string;
  role: string | null;
  color: string | null;
  systemPrompt: string | null;
  providerId: string | null;
  model: string | null;
  enabled: boolean;
};
type Skill = {
  id: string;
  name: string;
  description: string | null;
  prompt: string | null;
  toolAllowlist: string[];
  defaultModel: string | null;
};
type McpServer = {
  id: string;
  name: string;
  transport: string;
  command: string | null;
  args: string[];
  url: string | null;
  envKeys: string[];
  enabled: boolean;
  tools: { name: string; description?: string }[] | null;
  lastError: string | null;
};
type McpAssignment = { serverId: string; serverName: string; toolName: string };

const BUILTIN_TOOLS = ["file_list", "file_read", "web_fetch", "task_note", "brain_read", "brain_write"];
const PALETTE = ["#8CE0BD", "#8CC4F2", "#F7B894", "#C4B5FD"];

const DEFAULT_FORM: PublicSettings = {
  vaultPath: "",
  workspacePath: "",
  maxStepsPerTask: 12,
  maxTokensPerTask: 250000,
  curatorEnabled: true,
  curatorThreshold: 10,
  curatorProviderId: null,
  curatorModel: null,
  inputCostPerMillion: 0,
  outputCostPerMillion: 0,
};

async function readError(res: Response, fallback: string): Promise<string> {
  const data = await res.json().catch(() => ({}));
  return (data as { error?: string }).error ?? `${fallback} (${res.status})`;
}

export default function CustomizeView() {
  const [payload, setPayload] = useState<Payload | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [form, setForm] = useState<PublicSettings>(DEFAULT_FORM);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [usage, setUsage] = useState<UsageInfo | null>(null);
  const [tests, setTests] = useState<Record<string, TestState>>({});
  const [newProvider, setNewProvider] = useState({
    name: "",
    kind: "openai_compatible",
    baseURL: "",
    apiKey: "",
    defaultModel: "",
  });
  const [addError, setAddError] = useState<string | null>(null);
  const [addingProvider, setAddingProvider] = useState(false);

  // M2 sections state
  const [agents, setAgents] = useState<(AgentFull & { roomSlug: string })[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServer[]>([]);
  const [selectedAgent, setSelectedAgent] = useState<AgentFull | null>(null);
  const [selectedSkillIds, setSelectedSkillIds] = useState<string[]>([]);
  const [selectedMcpTools, setSelectedMcpTools] = useState<McpAssignment[]>([]);
  const [m2Error, setM2Error] = useState<string | null>(null);
  const [m2Notice, setM2Notice] = useState<string | null>(null);
  const [savingAgent, setSavingAgent] = useState(false);
  const [newSkill, setNewSkill] = useState({
    name: "",
    description: "",
    prompt: "",
    toolAllowlist: [] as string[],
    defaultModel: "",
  });
  const [editingSkillId, setEditingSkillId] = useState<string | null>(null);
  const [savingSkill, setSavingSkill] = useState(false);
  const [roomsList, setRoomsList] = useState<{ id: string; slug: string; name: string }[]>([]);
  const [newAgent, setNewAgent] = useState({ roomSlug: "coding", name: "", role: "", color: PALETTE[1], systemPrompt: "" });
  const [newMcp, setNewMcp] = useState({ name: "", transport: "stdio", command: "", args: "", url: "", envText: "" });
  const [connectState, setConnectState] = useState<Record<string, string>>({});
  const [updateMsg, setUpdateMsg] = useState<string | null>(null);
  const savedTimer = useRef<number | null>(null);
  const usageTimer = useRef<number | null>(null);

  const flashSaved = (message: string) => {
    setSavedMsg(message);
    if (savedTimer.current !== null) window.clearTimeout(savedTimer.current);
    savedTimer.current = window.setTimeout(() => setSavedMsg(null), 2400);
  };

  const loadUsage = useCallback(async () => {
    try {
      const res = await fetch("/api/usage");
      if (res.ok) setUsage((await res.json()) as UsageInfo);
    } catch {
      // keep last known usage
    }
  }, []);

  useOfficeEvents((event) => {
    if (!event.type.startsWith("task.") && !event.type.startsWith("brain.curator")) return;
    if (event.type === "task.delta" || event.type === "task.event") return;
    if (usageTimer.current !== null) return;
    usageTimer.current = window.setTimeout(() => {
      usageTimer.current = null;
      void loadUsage();
    }, 400);
  });

  useEffect(() => {
    return () => {
      if (savedTimer.current !== null) window.clearTimeout(savedTimer.current);
      if (usageTimer.current !== null) window.clearTimeout(usageTimer.current);
    };
  }, []);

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

  const loadM2 = useCallback(async () => {
    try {
      const [roomsRes, skillsRes, mcpRes] = await Promise.all([
        fetch("/api/rooms"),
        fetch("/api/skills"),
        fetch("/api/mcp/servers"),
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
    } catch {
      setM2Error("Could not load agents, skills, or MCP servers.");
    }
  }, []);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/settings");
      if (!res.ok) {
        setLoadError(await readError(res, "Could not load settings"));
        return;
      }
      const data = (await res.json()) as Payload;
      setPayload(data);
      setForm({ ...DEFAULT_FORM, ...data.settings });
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
    void loadM2();
    void loadUsage();
  }, [load, loadM2, loadUsage]);

  async function selectAgent(id: string) {
    setM2Error(null);
    setM2Notice(null);
    const res = await fetch(`/api/agents/${id}`);
    if (!res.ok) {
      setM2Error(await readError(res, "Agent load failed"));
      return;
    }
    const data = await res.json();
    setSelectedAgent(data.agent);
    setSelectedSkillIds(data.skillIds ?? []);
    setSelectedMcpTools(data.mcpTools ?? []);
  }

  async function saveAgent(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedAgent || savingAgent) return;
    setM2Error(null);
    setM2Notice(null);
    setSavingAgent(true);
    try {
      const patchRes = await fetch(`/api/agents/${selectedAgent.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: selectedAgent.name,
          role: selectedAgent.role,
          color: selectedAgent.color,
          systemPrompt: selectedAgent.systemPrompt,
          providerId: selectedAgent.providerId || null,
          model: selectedAgent.model || null,
          enabled: selectedAgent.enabled,
        }),
      });
      if (!patchRes.ok) {
        setM2Error(await readError(patchRes, "Save failed"));
        return;
      }
      const skRes = await fetch(`/api/agents/${selectedAgent.id}/skills`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ skillIds: selectedSkillIds }),
      });
      if (!skRes.ok) {
        setM2Error(await readError(skRes, "Skill save failed"));
        return;
      }
      const mcpRes = await fetch(`/api/agents/${selectedAgent.id}/mcp-tools`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tools: selectedMcpTools.map((t) => ({ serverId: t.serverId, toolName: t.toolName })),
        }),
      });
      if (!mcpRes.ok) {
        setM2Error(await readError(mcpRes, "MCP save failed"));
        return;
      }
      await loadM2();
      await selectAgent(selectedAgent.id);
      setM2Notice(`Saved ${selectedAgent.name}.`);
    } catch (err) {
      setM2Error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingAgent(false);
    }
  }

  async function deleteSelectedAgent() {
    if (!selectedAgent) return;
    if (!window.confirm(`Delete agent ${selectedAgent.name}?`)) return;
    setM2Error(null);
    const res = await fetch(`/api/agents/${selectedAgent.id}`, { method: "DELETE" });
    if (!res.ok) {
      setM2Error(await readError(res, "Delete failed"));
      return;
    }
    setSelectedAgent(null);
    await loadM2();
  }

  async function addSkill(e: React.FormEvent) {
    e.preventDefault();
    if (savingSkill) return;
    setM2Error(null);
    setM2Notice(null);
    setSavingSkill(true);
    try {
      const body = JSON.stringify({
        name: newSkill.name,
        description: newSkill.description || null,
        prompt: newSkill.prompt || null,
        toolAllowlist: newSkill.toolAllowlist,
        defaultModel: newSkill.defaultModel || null,
      });
      const res = editingSkillId
        ? await fetch(`/api/skills/${editingSkillId}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body,
          })
        : await fetch("/api/skills", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
          });
      if (!res.ok) {
        setM2Error(await readError(res, "Skill save failed"));
        return;
      }
      flashSaved(editingSkillId ? "Skill updated." : "Skill added.");
      setEditingSkillId(null);
      setNewSkill({ name: "", description: "", prompt: "", toolAllowlist: [], defaultModel: "" });
      await loadM2();
    } catch (err) {
      setM2Error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingSkill(false);
    }
  }

  function editSkill(s: Skill) {
    setEditingSkillId(s.id);
    setNewSkill({
      name: s.name,
      description: s.description ?? "",
      prompt: s.prompt ?? "",
      toolAllowlist: s.toolAllowlist,
      defaultModel: s.defaultModel ?? "",
    });
  }

  async function createAgentFn(e: React.FormEvent) {
    e.preventDefault();
    setM2Error(null);
    setM2Notice(null);
    const res = await fetch("/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        roomSlug: newAgent.roomSlug,
        name: newAgent.name,
        role: newAgent.role || null,
        color: newAgent.color,
        systemPrompt: newAgent.systemPrompt || null,
      }),
    });
    if (!res.ok) {
      setM2Error(await readError(res, "Agent create failed"));
      return;
    }
    const created = await res.json();
    setNewAgent({ roomSlug: "coding", name: "", role: "", color: PALETTE[1], systemPrompt: "" });
    await loadM2();
    await selectAgent(created.id);
  }

  async function deleteSkillById(id: string) {
    if (!window.confirm("Delete this skill? Agents equipping it will lose it.")) return;
    setM2Error(null);
    const res = await fetch(`/api/skills/${id}`, { method: "DELETE" });
    if (!res.ok) {
      setM2Error(await readError(res, "Delete failed"));
      return;
    }
    await loadM2();
  }

  async function addMcpServer(e: React.FormEvent) {
    e.preventDefault();
    setM2Error(null);
    setM2Notice(null);
    const env: Record<string, string> = {};
    for (const line of newMcp.envText.split("\n")) {
      const [k, ...rest] = line.split("=");
      if (k?.trim()) env[k.trim()] = rest.join("=");
    }
    const res = await fetch("/api/mcp/servers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: newMcp.name,
        transport: newMcp.transport,
        command: newMcp.transport === "stdio" ? newMcp.command : null,
        args:
          newMcp.transport === "stdio"
            ? newMcp.args
                .split("\n")
                .map((l) => l.trim())
                .filter(Boolean)
            : [],
        url: newMcp.transport === "http" ? newMcp.url : null,
        env,
      }),
    });
    if (!res.ok) {
      setM2Error(await readError(res, "MCP server create failed"));
      return;
    }
    setNewMcp({ name: "", transport: "stdio", command: "", args: "", url: "", envText: "" });
    await loadM2();
  }

  async function connectMcp(id: string) {
    setConnectState((s) => ({ ...s, [id]: "connecting…" }));
    try {
      const res = await fetch(`/api/mcp/servers/${id}/connect`, { method: "POST" });
      const data = await res.json().catch(() => ({}));
      setConnectState((s) => ({
        ...s,
        [id]: res.ok ? `connected · ${(data.tools ?? []).length} tools` : `failed: ${data.error ?? res.status}`,
      }));
      await loadM2();
    } catch (err) {
      setConnectState((s) => ({ ...s, [id]: `failed: ${err instanceof Error ? err.message : String(err)}` }));
    }
  }

  async function toggleMcp(id: string, enabled: boolean) {
    setM2Error(null);
    const res = await fetch(`/api/mcp/servers/${id}/toggle`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    if (!res.ok) {
      setM2Error(await readError(res, "Toggle failed"));
      return;
    }
    await loadM2();
  }

  async function deleteMcp(id: string) {
    if (!window.confirm("Delete this MCP server?")) return;
    setM2Error(null);
    const res = await fetch(`/api/mcp/servers/${id}`, { method: "DELETE" });
    if (!res.ok) {
      setM2Error(await readError(res, "Delete failed"));
      return;
    }
    await loadM2();
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;
    setSaveError(null);
    setSaving(true);
    try {
      const res = await fetch("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          vaultPath: form.vaultPath,
          workspacePath: form.workspacePath,
          maxStepsPerTask: form.maxStepsPerTask,
          maxTokensPerTask: form.maxTokensPerTask,
          curatorEnabled: form.curatorEnabled,
          curatorThreshold: form.curatorThreshold,
          curatorProviderId: form.curatorProviderId || null,
          curatorModel: form.curatorModel || null,
          inputCostPerMillion: Number(form.inputCostPerMillion) || 0,
          outputCostPerMillion: Number(form.outputCostPerMillion) || 0,
        }),
      });
      if (!res.ok) {
        setSaveError(await readError(res, "Save failed"));
        return;
      }
      const data = (await res.json()) as Payload;
      setPayload(data);
      setForm({ ...DEFAULT_FORM, ...data.settings });
      flashSaved("Settings saved.");
      void loadUsage();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function addProvider(e: React.FormEvent) {
    e.preventDefault();
    if (addingProvider) return;
    setAddError(null);
    setAddingProvider(true);
    try {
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
      if (!res.ok) {
        setAddError(await readError(res, "Add provider failed"));
        return;
      }
      setNewProvider({ name: "", kind: "openai_compatible", baseURL: "", apiKey: "", defaultModel: "" });
      await load();
    } catch (err) {
      setAddError(err instanceof Error ? err.message : String(err));
    } finally {
      setAddingProvider(false);
    }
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

  if (!payload) {
    return (
      <div className="scrollpage">
        <div className="pageinner">
          <header className="pagehead">
            <div>
              <h1>Customize</h1>
              <p className="muted">Loading settings…</p>
            </div>
          </header>
          {loadError && (
            <div className="alert error" role="alert">
              <span>{loadError}</span>
              <button type="button" className="btn-ghost sm" onClick={() => void load()}>
                Retry
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  const inputCls = "input";
  const labelCls = "field-label";

  return (
    <div className="scrollpage">
      <div className="pageinner customizepage">
        <header className="pagehead">
          <div>
            <h1>Customize</h1>
            <p className="muted">
              Providers, agents, skills, MCP servers, Brain curator, and guardrails — everything your office runs on.
            </p>
          </div>
        </header>

        {usage && (
          <section className="card pad usagecard" aria-label="Usage and estimated cost">
            <div className="section-head">
              <div>
                <h2 className="section-title">Usage</h2>
                <p className="sectiondesc">Tokens across all tasks, converted with the rates below.</p>
              </div>
              <span className="chip">{usage.tasksTotal} tasks</span>
            </div>
            <div className="usagegrid">
              <div className="usagestat">
                <span className="usagelabel">Input tokens</span>
                <span className="usageval num">{formatTokens(usage.inputTokens)}</span>
              </div>
              <div className="usagestat">
                <span className="usagelabel">Output tokens</span>
                <span className="usageval num">{formatTokens(usage.outputTokens)}</span>
              </div>
              <div className="usagestat">
                <span className="usagelabel">Tasks done</span>
                <span className="usageval num">{usage.tasksDone}</span>
              </div>
              <div className="usagestat">
                <span className="usagelabel">Active now</span>
                <span className="usageval num">{usage.tasksActive}</span>
              </div>
              <div className="usagestat highlight">
                <span className="usagelabel">Estimated cost</span>
                <span className="usageval num">{formatCost(usage.estimatedCost)}</span>
              </div>
            </div>
          </section>
        )}

        <form onSubmit={save} className="settings-stack">
          <section className="card pad sectioncard">
            <div className="section-head">
              <div>
                <h2 className="section-title">Workspace</h2>
                <p className="sectiondesc">Where your Brain vault, agent workspace, and task limits live.</p>
              </div>
            </div>
            <div className="formgrid">
              <div className="field span2">
                <label className={labelCls} htmlFor="vaultPath">
                  Brain vault path
                </label>
                <input
                  id="vaultPath"
                  className={inputCls}
                  value={form.vaultPath}
                  onChange={(e) => setForm({ ...form, vaultPath: e.target.value })}
                />
              </div>
              <div className="field span2">
                <label className={labelCls} htmlFor="workspacePath">
                  Workspace path
                </label>
                <input
                  id="workspacePath"
                  className={inputCls}
                  value={form.workspacePath}
                  onChange={(e) => setForm({ ...form, workspacePath: e.target.value })}
                />
              </div>
              <div className="field">
                <label className={labelCls} htmlFor="maxSteps">
                  Max steps per task
                </label>
                <input
                  id="maxSteps"
                  type="number"
                  min={1}
                  className={inputCls}
                  value={form.maxStepsPerTask}
                  onChange={(e) => setForm({ ...form, maxStepsPerTask: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label className={labelCls} htmlFor="maxTokens">
                  Max tokens per task run
                </label>
                <input
                  id="maxTokens"
                  type="number"
                  min={1}
                  className={inputCls}
                  value={form.maxTokensPerTask}
                  onChange={(e) => setForm({ ...form, maxTokensPerTask: Number(e.target.value) })}
                />
              </div>
            </div>
          </section>

          <section className="card pad sectioncard">
            <div className="section-head">
              <div>
                <h2 className="section-title">Brain curator</h2>
                <p className="sectiondesc">
                  When enough new notes pile up, the curator normalizes metadata, wires links, archives duplicates, and
                  refreshes Maps. Every run is undoable.
                </p>
              </div>
            </div>
            <div className="formgrid">
              <div className="field span2">
                <label className="checkboxrow" htmlFor="curatorEnabled">
                  <input
                    id="curatorEnabled"
                    type="checkbox"
                    className="cb"
                    checked={form.curatorEnabled}
                    onChange={(e) => setForm({ ...form, curatorEnabled: e.target.checked })}
                  />
                  <span>
                    <strong>Auto-curate the Brain</strong>
                    <span className="field-hint">Run automatically once pending notes reach the threshold.</span>
                  </span>
                </label>
              </div>
              <div className="field">
                <label className={labelCls} htmlFor="curatorThreshold">
                  Notes before auto-run
                </label>
                <input
                  id="curatorThreshold"
                  type="number"
                  min={1}
                  max={1000}
                  className={inputCls}
                  value={form.curatorThreshold}
                  onChange={(e) => setForm({ ...form, curatorThreshold: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label className={labelCls} htmlFor="curatorProvider">
                  Model provider for curator
                </label>
                <select
                  id="curatorProvider"
                  className="select"
                  value={form.curatorProviderId ?? ""}
                  onChange={(e) => setForm({ ...form, curatorProviderId: e.target.value || null })}
                >
                  <option value="">First enabled provider</option>
                  {payload.providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label className={labelCls} htmlFor="curatorModel">
                  Curator model override
                </label>
                <input
                  id="curatorModel"
                  className={inputCls}
                  placeholder="provider default"
                  value={form.curatorModel ?? ""}
                  onChange={(e) => setForm({ ...form, curatorModel: e.target.value || null })}
                />
              </div>
              <div className="field">
                <label className={labelCls} htmlFor="inputCost">
                  Input cost per 1M tokens (USD)
                </label>
                <input
                  id="inputCost"
                  type="number"
                  min={0}
                  step="0.01"
                  className={inputCls}
                  value={form.inputCostPerMillion}
                  onChange={(e) => setForm({ ...form, inputCostPerMillion: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label className={labelCls} htmlFor="outputCost">
                  Output cost per 1M tokens (USD)
                </label>
                <input
                  id="outputCost"
                  type="number"
                  min={0}
                  step="0.01"
                  className={inputCls}
                  value={form.outputCostPerMillion}
                  onChange={(e) => setForm({ ...form, outputCostPerMillion: Number(e.target.value) })}
                />
              </div>
            </div>

            {saveError && (
              <p className="inlineerror" role="alert">
                {saveError}
              </p>
            )}
            <div className="form-actions">
              <button type="submit" className="btn-white" disabled={saving}>
                {saving ? "Saving…" : "Save settings"}
              </button>
              {savedMsg && (
                <span className="alert ok inline" role="status">
                  {savedMsg}
                </span>
              )}
            </div>
          </section>
        </form>

        <section className="card pad sectioncard">
          <div className="section-head">
            <div>
              <h2 className="section-title">Providers</h2>
              <p className="sectiondesc">Model endpoints agents and the curator can use.</p>
            </div>
            <span className="chip num">{payload.providers.length}</span>
          </div>
          {payload.providers.length === 0 ? (
            <p className="emptytext">No providers yet. Add one below.</p>
          ) : (
            <ul className="stacklist plain">
              {payload.providers.map((p) => (
                <li key={p.id} className="itemcard">
                  <div className="rowmain">
                    <div>
                      <div className="rowtitle">
                        {p.name} <span className="faint small">{p.kind}</span>
                      </div>
                      <div className="rowmeta muted">
                        {p.defaultModel ?? "—"}
                        {p.baseUrl ? ` · ${p.baseUrl}` : ""}
                      </div>
                    </div>
                    <span className={`chip ${p.hasKey ? "done" : "failed"}`}>{p.hasKey ? "key set" : "no key"}</span>
                  </div>
                  <div className="rowactions">
                    <button
                      type="button"
                      onClick={() => void runTest(p.id)}
                      disabled={tests[p.id]?.busy}
                      className="btn-ghost sm"
                    >
                      {tests[p.id]?.busy ? "Testing…" : "Test"}
                    </button>
                    {tests[p.id]?.result && (
                      <span
                        className={`testresult ${tests[p.id].result!.ok ? "ok" : "bad"}`}
                        role="status"
                      >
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

          <form onSubmit={addProvider} className="subform">
            <h3 className="subform-title">Add provider</h3>
            <div className="formgrid">
              <div className="field">
                <label className={labelCls} htmlFor="pname">
                  Name
                </label>
                <input
                  id="pname"
                  className={inputCls}
                  required
                  value={newProvider.name}
                  onChange={(e) => setNewProvider({ ...newProvider, name: e.target.value })}
                />
              </div>
              <div className="field">
                <label className={labelCls} htmlFor="pkind">
                  Kind
                </label>
                <select
                  id="pkind"
                  className="select"
                  value={newProvider.kind}
                  onChange={(e) => setNewProvider({ ...newProvider, kind: e.target.value })}
                >
                  <option value="openai_compatible">OpenAI-compatible</option>
                  <option value="anthropic">Anthropic</option>
                </select>
              </div>
              <div className="field span2">
                <label className={labelCls} htmlFor="pbase">
                  Base URL (optional)
                </label>
                <input
                  id="pbase"
                  className={inputCls}
                  placeholder="https://api.openai.com/v1"
                  value={newProvider.baseURL}
                  onChange={(e) => setNewProvider({ ...newProvider, baseURL: e.target.value })}
                />
              </div>
              <div className="field">
                <label className={labelCls} htmlFor="pkey">
                  API key (optional; stored server-side)
                </label>
                <input
                  id="pkey"
                  type="password"
                  className={inputCls}
                  autoComplete="off"
                  value={newProvider.apiKey}
                  onChange={(e) => setNewProvider({ ...newProvider, apiKey: e.target.value })}
                />
              </div>
              <div className="field">
                <label className={labelCls} htmlFor="pmodel">
                  Default model
                </label>
                <input
                  id="pmodel"
                  className={inputCls}
                  required
                  placeholder="gpt-4o-mini / claude-sonnet-4-5"
                  value={newProvider.defaultModel}
                  onChange={(e) => setNewProvider({ ...newProvider, defaultModel: e.target.value })}
                />
              </div>
            </div>
            {addError && (
              <p className="inlineerror" role="alert">
                {addError}
              </p>
            )}
            <div className="form-actions">
              <button type="submit" className="btn-white" disabled={addingProvider}>
                {addingProvider ? "Adding…" : "Add provider"}
              </button>
            </div>
          </form>
        </section>

        {m2Error && (
          <div className="alert error" role="alert">
            <span>{m2Error}</span>
            <button type="button" className="btn-ghost sm" onClick={() => setM2Error(null)}>
              Dismiss
            </button>
          </div>
        )}
        {m2Notice && (
          <div className="alert ok" role="status">
            {m2Notice}
          </div>
        )}

        <section className="card pad sectioncard">
          <div className="section-head">
            <div>
              <h2 className="section-title">Agents</h2>
              <p className="sectiondesc">Seats in each room, their instructions, skills, and external tools.</p>
            </div>
            <span className="chip num">{agents.length}</span>
          </div>

          <form onSubmit={createAgentFn} className="subform">
            <h3 className="subform-title">New agent</h3>
            <div className="formgrid">
              <div className="field">
                <label className={labelCls} htmlFor="naroom">
                  Room
                </label>
                <select
                  id="naroom"
                  className="select"
                  value={newAgent.roomSlug}
                  onChange={(e) => setNewAgent({ ...newAgent, roomSlug: e.target.value })}
                >
                  {roomsList.map((r) => (
                    <option key={r.slug} value={r.slug}>
                      {r.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label className={labelCls} htmlFor="naname">
                  Name
                </label>
                <input
                  id="naname"
                  className={inputCls}
                  required
                  value={newAgent.name}
                  onChange={(e) => setNewAgent({ ...newAgent, name: e.target.value })}
                />
              </div>
              <div className="field">
                <label className={labelCls} htmlFor="narole">
                  Role (optional)
                </label>
                <input
                  id="narole"
                  className={inputCls}
                  value={newAgent.role}
                  onChange={(e) => setNewAgent({ ...newAgent, role: e.target.value })}
                />
              </div>
              <div className="field">
                <span className={labelCls}>Avatar color</span>
                <div className="swatches">
                  {PALETTE.map((c) => (
                    <button
                      key={c}
                      type="button"
                      aria-label={`color ${c}`}
                      aria-pressed={newAgent.color === c}
                      onClick={() => setNewAgent({ ...newAgent, color: c })}
                      className={`swatch${newAgent.color === c ? " sel" : ""}`}
                      style={{ backgroundColor: c }}
                    />
                  ))}
                </div>
              </div>
            </div>
            <div className="form-actions">
              <button type="submit" className="btn-white">
                Add agent
              </button>
            </div>
          </form>

          {agents.length === 0 ? (
            <p className="emptytext">No agents yet.</p>
          ) : (
            <ul className="stacklist plain">
              {agents.map((a) => (
                <li key={a.id}>
                  <button
                    type="button"
                    onClick={() => void selectAgent(a.id)}
                    className={`agentbutton${selectedAgent?.id === a.id ? " sel" : ""}`}
                  >
                    <span className="dotavatar" style={{ backgroundColor: a.color ?? "#888" }} />
                    <span className="rowtitle">{a.name}</span>
                    <span className="faint small">
                      {a.role ?? ""}
                      {a.role ? " · " : ""}
                      {a.roomSlug}
                    </span>
                    <span className={`chip ${a.enabled ? "done" : "cancelled"}`} style={{ marginLeft: "auto" }}>
                      {a.enabled ? "enabled" : "disabled"}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}

          {selectedAgent && (
            <form onSubmit={saveAgent} className="subform editform">
              <h3 className="subform-title">Edit {selectedAgent.name}</h3>
              <div className="formgrid">
                <div className="field">
                  <label className={labelCls} htmlFor="aname">
                    Name
                  </label>
                  <input
                    id="aname"
                    className={inputCls}
                    required
                    value={selectedAgent.name}
                    onChange={(e) => setSelectedAgent({ ...selectedAgent, name: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label className={labelCls} htmlFor="arole">
                    Role
                  </label>
                  <input
                    id="arole"
                    className={inputCls}
                    value={selectedAgent.role ?? ""}
                    onChange={(e) => setSelectedAgent({ ...selectedAgent, role: e.target.value || null })}
                  />
                </div>
                <div className="field">
                  <span className={labelCls}>Avatar color</span>
                  <div className="swatches">
                    {PALETTE.map((c) => (
                      <button
                        key={c}
                        type="button"
                        aria-label={`color ${c}`}
                        aria-pressed={selectedAgent.color === c}
                        onClick={() => setSelectedAgent({ ...selectedAgent, color: c })}
                        className={`swatch${selectedAgent.color === c ? " sel" : ""}`}
                        style={{ backgroundColor: c }}
                      />
                    ))}
                  </div>
                </div>
                <div className="field">
                  <label className={labelCls} htmlFor="aprovider">
                    Provider
                  </label>
                  <select
                    id="aprovider"
                    className="select"
                    value={selectedAgent.providerId ?? ""}
                    onChange={(e) => setSelectedAgent({ ...selectedAgent, providerId: e.target.value || null })}
                  >
                    <option value="">First enabled provider</option>
                    {payload.providers.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label className={labelCls} htmlFor="amodel">
                    Model override (optional)
                  </label>
                  <input
                    id="amodel"
                    className={inputCls}
                    value={selectedAgent.model ?? ""}
                    placeholder="provider default"
                    onChange={(e) => setSelectedAgent({ ...selectedAgent, model: e.target.value || null })}
                  />
                </div>
                <div className="field span2">
                  <label className={labelCls} htmlFor="aprompt">
                    System prompt
                  </label>
                  <textarea
                    id="aprompt"
                    className="textarea"
                    rows={4}
                    value={selectedAgent.systemPrompt ?? ""}
                    onChange={(e) =>
                      setSelectedAgent({ ...selectedAgent, systemPrompt: e.target.value || null })
                    }
                  />
                </div>
                <div className="field span2">
                  <label className="checkboxrow" htmlFor="aenabled">
                    <input
                      id="aenabled"
                      type="checkbox"
                      className="cb"
                      checked={selectedAgent.enabled}
                      onChange={(e) => setSelectedAgent({ ...selectedAgent, enabled: e.target.checked })}
                    />
                    <span>Enabled</span>
                  </label>
                </div>
              </div>

              <div className="field">
                <span className={labelCls}>Equipped skills</span>
                <div className="pillrow">
                  {skills.map((s) => (
                    <label key={s.id} className="pillcheck">
                      <input
                        type="checkbox"
                        className="cb"
                        checked={selectedSkillIds.includes(s.id)}
                        onChange={(e) =>
                          setSelectedSkillIds(
                            e.target.checked ? [...selectedSkillIds, s.id] : selectedSkillIds.filter((x) => x !== s.id),
                          )
                        }
                      />
                      {s.name}
                    </label>
                  ))}
                  {skills.length === 0 && <span className="emptytext">No skills yet — create one below.</span>}
                </div>
              </div>

              <div className="field">
                <span className={labelCls}>MCP tools</span>
                <div className="mcp-tool-groups">
                  {mcpServers.map((srv) => (
                    <div key={srv.id}>
                      <p className="field-hint">{srv.name}</p>
                      <div className="pillrow">
                        {(srv.tools ?? []).map((t) => {
                          const assigned = selectedMcpTools.some(
                            (x) => x.serverId === srv.id && x.toolName === t.name,
                          );
                          return (
                            <label key={t.name} className="pillcheck">
                              <input
                                type="checkbox"
                                className="cb"
                                checked={assigned}
                                onChange={(e) =>
                                  setSelectedMcpTools(
                                    e.target.checked
                                      ? [...selectedMcpTools, { serverId: srv.id, serverName: srv.name, toolName: t.name }]
                                      : selectedMcpTools.filter((x) => !(x.serverId === srv.id && x.toolName === t.name)),
                                  )
                                }
                              />
                              {t.name}
                            </label>
                          );
                        })}
                        {!srv.tools?.length && <span className="emptytext">not connected yet</span>}
                      </div>
                    </div>
                  ))}
                  {mcpServers.length === 0 && <span className="emptytext">No MCP servers yet.</span>}
                </div>
              </div>

              <div className="form-actions">
                <button type="submit" className="btn-white" disabled={savingAgent}>
                  {savingAgent ? "Saving…" : "Save agent"}
                </button>
                <button
                  type="button"
                  onClick={() => void deleteSelectedAgent()}
                  className="btn-ghost danger"
                  disabled={savingAgent}
                >
                  Delete agent
                </button>
              </div>
            </form>
          )}
        </section>

        <section className="card pad sectioncard">
          <div className="section-head">
            <div>
              <h2 className="section-title">Skills</h2>
              <p className="sectiondesc">Reusable instructions and tool allowlists you can equip on any agent.</p>
            </div>
            <span className="chip num">{skills.length}</span>
          </div>
          {skills.length === 0 ? (
            <p className="emptytext">No skills yet.</p>
          ) : (
            <ul className="stacklist plain">
              {skills.map((s) => (
                <li key={s.id} className="itemcard">
                  <div className="rowmain">
                    <div>
                      <div className="rowtitle">{s.name}</div>
                      <div className="rowmeta muted">
                        {s.toolAllowlist.length ? s.toolAllowlist.join(", ") : "all built-in tools"}
                      </div>
                      {s.description && <p className="rowmeta faint">{s.description}</p>}
                    </div>
                    <div className="rowactions">
                      <button type="button" onClick={() => editSkill(s)} className="btn-ghost sm">
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => void deleteSkillById(s.id)}
                        className="btn-ghost danger sm"
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}

          <form onSubmit={addSkill} className="subform">
            <h3 className="subform-title">{editingSkillId ? "Edit skill" : "New skill"}</h3>
            <div className="formgrid">
              <div className="field">
                <label className={labelCls} htmlFor="skname">
                  Name
                </label>
                <input
                  id="skname"
                  className={inputCls}
                  required
                  value={newSkill.name}
                  onChange={(e) => setNewSkill({ ...newSkill, name: e.target.value })}
                />
              </div>
              <div className="field">
                <label className={labelCls} htmlFor="skdesc">
                  Description
                </label>
                <input
                  id="skdesc"
                  className={inputCls}
                  value={newSkill.description}
                  onChange={(e) => setNewSkill({ ...newSkill, description: e.target.value })}
                />
              </div>
              <div className="field span2">
                <label className={labelCls} htmlFor="skprompt">
                  Prompt appended when equipped
                </label>
                <textarea
                  id="skprompt"
                  className="textarea"
                  rows={3}
                  value={newSkill.prompt}
                  onChange={(e) => setNewSkill({ ...newSkill, prompt: e.target.value })}
                />
              </div>
              <div className="field span2">
                <span className={labelCls}>Restrict built-in tools to (none checked = all)</span>
                <div className="pillrow">
                  {BUILTIN_TOOLS.map((t) => (
                    <label key={t} className="pillcheck">
                      <input
                        type="checkbox"
                        className="cb"
                        checked={newSkill.toolAllowlist.includes(t)}
                        onChange={(e) =>
                          setNewSkill({
                            ...newSkill,
                            toolAllowlist: e.target.checked
                              ? [...newSkill.toolAllowlist, t]
                              : newSkill.toolAllowlist.filter((x) => x !== t),
                          })
                        }
                      />
                      {t}
                    </label>
                  ))}
                </div>
              </div>
            </div>
            <div className="form-actions">
              <button type="submit" className="btn-white" disabled={savingSkill}>
                {savingSkill ? "Saving…" : editingSkillId ? "Save skill" : "Add skill"}
              </button>
              {editingSkillId && (
                <button
                  type="button"
                  onClick={() => {
                    setEditingSkillId(null);
                    setNewSkill({ name: "", description: "", prompt: "", toolAllowlist: [], defaultModel: "" });
                  }}
                  className="btn-ghost"
                >
                  Cancel edit
                </button>
              )}
            </div>
          </form>
        </section>

        <section className="card pad sectioncard">
          <div className="section-head">
            <div>
              <h2 className="section-title">MCP servers</h2>
              <p className="sectiondesc">External tool servers agents can connect to and use.</p>
            </div>
            <span className="chip num">{mcpServers.length}</span>
          </div>
          {mcpServers.length === 0 ? (
            <p className="emptytext">No MCP servers yet. Add one below, then Connect to discover its tools.</p>
          ) : (
            <ul className="stacklist plain">
              {mcpServers.map((srv) => (
                <li key={srv.id} className="itemcard">
                  <div className="rowmain">
                    <div>
                      <div className="rowtitle">
                        {srv.name}{" "}
                        <span className="faint small">
                          {srv.transport}
                          {srv.enabled ? "" : " · disabled"}
                        </span>
                      </div>
                      <div className="rowmeta muted">
                        {srv.transport === "stdio"
                          ? `${srv.command ?? ""} ${(srv.args ?? []).join(" ")}`
                          : srv.url}
                      </div>
                      <div className="rowmeta faint">
                        {srv.tools ? `${srv.tools.length} tools cached` : "not connected"}
                        {srv.envKeys.length ? ` · env: ${srv.envKeys.join(", ")}` : ""}
                      </div>
                      {srv.tools && srv.tools.length > 0 && (
                        <p className="rowmeta faint">{srv.tools.map((t) => t.name).join(", ")}</p>
                      )}
                      {connectState[srv.id] && <p className="testresult ok">{connectState[srv.id]}</p>}
                      {srv.lastError && <p className="testresult bad">last error: {srv.lastError}</p>}
                    </div>
                    <div className="rowactions">
                      <button
                        type="button"
                        onClick={() => void toggleMcp(srv.id, !srv.enabled)}
                        className="btn-ghost sm"
                      >
                        {srv.enabled ? "Disable" : "Enable"}
                      </button>
                      <button type="button" onClick={() => void connectMcp(srv.id)} className="btn-ghost sm">
                        Connect
                      </button>
                      <button
                        type="button"
                        onClick={() => void deleteMcp(srv.id)}
                        className="btn-ghost danger sm"
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}

          <form onSubmit={addMcpServer} className="subform">
            <h3 className="subform-title">Add MCP server</h3>
            <div className="formgrid">
              <div className="field">
                <label className={labelCls} htmlFor="mname">
                  Name (lowercase, digits, hyphens)
                </label>
                <input
                  id="mname"
                  className={inputCls}
                  required
                  value={newMcp.name}
                  placeholder="filesystem"
                  onChange={(e) => setNewMcp({ ...newMcp, name: e.target.value })}
                />
              </div>
              <div className="field">
                <label className={labelCls} htmlFor="mtransport">
                  Transport
                </label>
                <select
                  id="mtransport"
                  className="select"
                  value={newMcp.transport}
                  onChange={(e) => setNewMcp({ ...newMcp, transport: e.target.value })}
                >
                  <option value="stdio">stdio (local process)</option>
                  <option value="http">http (remote endpoint)</option>
                </select>
              </div>
              {newMcp.transport === "stdio" ? (
                <>
                  <div className="field">
                    <label className={labelCls} htmlFor="mcommand">
                      Command
                    </label>
                    <input
                      id="mcommand"
                      className={inputCls}
                      required
                      value={newMcp.command}
                      placeholder="npx"
                      onChange={(e) => setNewMcp({ ...newMcp, command: e.target.value })}
                    />
                  </div>
                  <div className="field span2">
                    <label className={labelCls} htmlFor="margs">
                      Arguments (one per line — paths with spaces stay intact)
                    </label>
                    <textarea
                      id="margs"
                      className="textarea"
                      rows={3}
                      value={newMcp.args}
                      placeholder={"-y\n@modelcontextprotocol/server-filesystem\nD:\\AI APP\\workspace"}
                      onChange={(e) => setNewMcp({ ...newMcp, args: e.target.value })}
                    />
                  </div>
                </>
              ) : (
                <div className="field span2">
                  <label className={labelCls} htmlFor="murl">
                    URL
                  </label>
                  <input
                    id="murl"
                    className={inputCls}
                    required
                    value={newMcp.url}
                    placeholder="http://localhost:3001/mcp"
                    onChange={(e) => setNewMcp({ ...newMcp, url: e.target.value })}
                  />
                </div>
              )}
              <div className="field span2">
                <label className={labelCls} htmlFor="menv">
                  Env (one KEY=value per line, optional)
                </label>
                <textarea
                  id="menv"
                  className="textarea"
                  rows={2}
                  value={newMcp.envText}
                  onChange={(e) => setNewMcp({ ...newMcp, envText: e.target.value })}
                />
              </div>
            </div>
            <div className="form-actions">
              <button type="submit" className="btn-white">
                Add server
              </button>
            </div>
          </form>
        </section>

        <section className="card pad sectioncard aboutcard">
          <div className="section-head">
            <div>
              <h2 className="section-title">About</h2>
              <p className="sectiondesc">AI Office — auto-update via GitHub Releases (desktop shell).</p>
            </div>
          </div>
          <div className="form-actions">
            <button type="button" onClick={() => void checkForUpdates()} className="btn-ghost">
              Check for updates
            </button>
            {updateMsg && (
              <span className="faint small" role="status">
                {updateMsg}
              </span>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
