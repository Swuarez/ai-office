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

export default function SettingsPage() {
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

  async function load() {
    const res = await fetch("/api/settings");
    const data: Payload = await res.json();
    setPayload(data);
    setForm(data.settings);
  }

  useEffect(() => {
    void load();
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

  if (!payload) return <main className="mx-auto max-w-2xl p-8">Loading…</main>;

  const inputCls = "w-full rounded bg-neutral-900 border border-neutral-700 px-3 py-2 text-sm";
  const labelCls = "block text-sm text-neutral-300 mb-1";

  return (
    <main className="mx-auto max-w-2xl p-8 space-y-10">
      <header>
        <Link href="/" className="text-sky-400 underline text-sm">← AI Office</Link>
        <h1 className="text-2xl font-semibold mt-2">Settings</h1>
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
    </main>
  );
}
