import { getAgent, listAgentsByRoom, type AgentRow } from "./agents";
import { searchNotes } from "./brain/store";
import { emitOfficeEvent } from "./events";
import { anthropicAdapter } from "./providers/anthropic";
import { openaiCompatibleAdapter } from "./providers/openai-compatible";
import { getProvider, listProviders, resolveConfig } from "./providers/store";
import type { ProviderAdapter, ProviderConfig, StreamEvent, ToolCall } from "./providers/types";
import { getRoom, listRooms } from "./rooms";
import { listSkillsForAgent } from "./skills";
import { getSettings } from "./settings";
import { appendEvent, claimNextTask, getTask, listEvents, requeueStaleTasks, setTaskStatus, type TaskRow } from "./tasks/store";
import { getTool, M1_TOOLS } from "./tools";
import { callAssignedTool, encodeToolName, getAgentMcpSpecs } from "./mcp/manager";
import type { ToolContext, ToolResult } from "./tools/types";

export const MAX_TOOL_CALLS_PER_STEP = 8;
const STEP_TIMEOUT_MS = 120_000;

export type RunDeps = {
  adapterFor?: (cfg: ProviderConfig) => ProviderAdapter;
  mcpCall?: (db: Db, agentId: string, namespaced: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<ToolResult>;
};

const runningTasks = new Set<string>();
const runningControllers = new Map<string, AbortController>();

/** Live count of in-flight runs (used by /api/health for the desktop shell). */
export function runningTaskCount(): number {
  return runningTasks.size;
}

function defaultAdapterFor(cfg: ProviderConfig): ProviderAdapter {
  return cfg.kind === "anthropic" ? anthropicAdapter : openaiCompatibleAdapter;
}

function resolveAgentConfig(db: Db, agent: AgentRow): ProviderConfig | undefined {
  let row = agent.providerId ? getProvider(db, agent.providerId) : undefined;
  if (!row) row = listProviders(db).find((p) => p.enabled);
  if (!row) return undefined;
  const cfg = resolveConfig(db, row);
  if (agent.model) cfg.model = agent.model;
  if (!cfg.model) return undefined;
  return cfg;
}

type Db = import("./db").Db;

function emitTask(db: Db, task: TaskRow, type: string): void {
  emitOfficeEvent({ type, roomId: task.roomId, taskId: task.id });
}

function recordEvent(db: Db, task: TaskRow, kind: string, payload: unknown): void {
  appendEvent(db, task.id, kind, payload);
  emitOfficeEvent({ type: "task.event", roomId: task.roomId, taskId: task.id });
}

function transcriptDigest(db: Db, task: TaskRow): string | undefined {
  const events = listEvents(db, task.id);
  const lines: string[] = [];
  for (const e of events) {
    const c = e.content as Record<string, unknown>;
    if (e.kind === "note") lines.push(`[note] ${String(c.text ?? "")}`);
    else if (e.kind === "followup") lines.push(`[follow-up] ${String(c.text ?? "")}`);
    else if (e.kind === "tool_call") lines.push(`[tool] ${String(c.name ?? "")}(${JSON.stringify(c.arguments ?? {})})`);
    else if (e.kind === "tool_result") lines.push(`[result] ${String(c.content ?? "").slice(0, 500)}`);
    else if (e.kind === "error") lines.push(`[error] ${String(c.message ?? "")}`);
  }
  if (task.result) lines.push(`Previous final answer: ${task.result}`);
  if (!lines.length) return undefined;
  return `Previous run transcript:\n${lines.join("\n")}`;
}

function claimAndRun(db: Db, agentId: string, deps?: RunDeps): void {
  try {
    const claimed = claimNextTask(db, agentId);
    if (claimed) void runTask(db, claimed.id, deps);
  } catch (err) {
    console.error(`claimNextTask failed for agent ${agentId}:`, err);
  }
}

export function kickRoom(db: Db, roomId: string, deps?: RunDeps): void {  // Reconcile crash/restart leftovers: working/assigned tasks with no live
  // run in this process are requeued so the room never wedges.
  const stale = requeueStaleTasks(db, roomId, [...runningTasks]);
  for (const t of stale) {
    recordEvent(db, t, "status", { status: "queued", note: "requeued after interruption" });
    emitTask(db, t, "task.updated");
  }
  for (const agent of listAgentsByRoom(db, roomId)) {
    if (!agent.enabled) continue;
    claimAndRun(db, agent.id, deps);
  }
}

/** Kick every room once — used at server startup to resume interrupted work. */
export function kickAllRooms(db: Db, deps?: RunDeps): void {
  for (const room of listRooms(db)) {
    kickRoom(db, room.id, deps);
  }
}

export function cancelTask(db: Db, taskId: string, deps?: RunDeps): boolean {
  const task = getTask(db, taskId);
  if (!task) return false;
  if (task.status === "done" || task.status === "failed" || task.status === "cancelled") return false;
  if (task.status === "working") {
    const controller = runningControllers.get(taskId);
    if (controller) {
      controller.abort();
      return true; // loop finalizes as cancelled when it notices
    }
    // No live run in this process (e.g. after restart): finalize directly.
    setTaskStatus(db, taskId, "cancelled", { error: "cancelled by user" });
    recordEvent(db, task, "status", { status: "cancelled" });
    emitTask(db, task, "task.updated");
    if (task.assignedAgentId) claimAndRun(db, task.assignedAgentId, deps);
    return true;
  }
  // queued | assigned: finalize immediately
  setTaskStatus(db, taskId, "cancelled", { error: "cancelled by user" });
  recordEvent(db, task, "status", { status: "cancelled" });
  emitTask(db, task, "task.updated");
  if (task.assignedAgentId) claimAndRun(db, task.assignedAgentId, deps);
  return true;
}

export async function runTask(db: Db, taskId: string, deps?: RunDeps): Promise<void> {
  if (runningTasks.has(taskId)) return;
  const task = getTask(db, taskId);
  if (!task) return;
  const agent = task.assignedAgentId ? getAgent(db, task.assignedAgentId) : undefined;
  if (!agent) return;
  runningTasks.add(taskId);
  const controller = new AbortController();
  runningControllers.set(taskId, controller);

  const settings = getSettings(db);
  const room = getRoom(db, task.roomId);
  // Token budget is per run (follow-ups get their own budget, spec §7.2);
  // stored totals accumulate across runs on the task row.
  const prevInputTokens = task.inputTokens ?? 0;
  const prevOutputTokens = task.outputTokens ?? 0;
  let runInputTokens = 0;
  let runOutputTokens = 0;

  const finalize = (status: "done" | "failed" | "cancelled", patch: { result?: string; error?: string }) => {
    setTaskStatus(db, taskId, status, {
      ...patch,
      inputTokens: prevInputTokens + runInputTokens || null,
      outputTokens: prevOutputTokens + runOutputTokens || null,
    });
    if (status === "failed" && patch.error) recordEvent(db, task, "error", { message: patch.error });
    recordEvent(db, task, "status", { status });
    emitTask(db, task, "task.updated");
  };

  try {
    const cfg = resolveAgentConfig(db, agent);
    const adapter = cfg ? (deps?.adapterFor ?? defaultAdapterFor)(cfg) : undefined;
    if (!cfg || !adapter) {
      finalize("failed", { error: "No provider configured — add one in Settings." });
      return;
    }
    // Skill defaultModel precedence: agent.model > first equipped skill's > provider default (already in cfg).
    if (!agent.model) {
      const withModel = listSkillsForAgent(db, agent.id).find((s) => s.defaultModel);
      if (withModel?.defaultModel) cfg.model = withModel.defaultModel;
    }

    setTaskStatus(db, taskId, "working");
    recordEvent(db, task, "status", { status: "working" });
    emitTask(db, task, "task.updated");

    const equippedSkills = listSkillsForAgent(db, agent.id);
    // Ambient Brain context: top global + current-room + own-agent notes matching
    // this task. Read-only against the index so tests never create the vault dir.
    const ambientQuery = [task.title, task.description ?? ""].filter(Boolean).join(" ").trim();
    const ambientNotes = ambientQuery
      ? searchNotes(db, ambientQuery, {
          scope: "ambient",
          room: room?.slug ?? null,
          agent: agent.name,
          limit: 5,
        })
      : [];
    const brainBlock = ambientNotes.length
      ? [
          "## Brain context (relevant notes from the shared vault)",
          ...ambientNotes.map(
            (n) => `- ${n.title} [${n.type}, confidence ${n.confidence}] — ${n.excerpt} (path: ${n.path})`,
          ),
        ].join("\n")
      : "";
    const systemPrompt = [
      agent.systemPrompt ?? `You are ${agent.name}, an AI agent.`,
      room?.goal ? `Room goal: ${room.goal}` : "",
      ...equippedSkills.map((s) => `## Skill: ${s.name}\n${s.prompt ?? ""}`),
      brainBlock,
    ].filter(Boolean).join("\n\n");

    const messages: import("./providers/types").Msg[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: task.description ? `${task.title}\n\n${task.description}` : task.title },
    ];
    const digest = transcriptDigest(db, task);
    if (digest) messages.push({ role: "user", content: digest });

    const urlCache = new Map<string, string>();
    const skillAllow = new Set<string>();
    for (const s of equippedSkills) for (const t of s.toolAllowlist) skillAllow.add(t);
    const builtinTools = skillAllow.size ? M1_TOOLS.filter((t) => skillAllow.has(t.name)) : M1_TOOLS;
    const builtinNames = new Set(builtinTools.map((t) => t.name));
    const builtinSpecs = builtinTools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
    const mcp = await getAgentMcpSpecs(db, agent.id, { signal: controller.signal }).catch((err) => ({
      specs: [] as { name: string; description: string; parameters: Record<string, unknown> }[],
      warnings: [`MCP unavailable: ${err instanceof Error ? err.message : String(err)}`],
    }));
    for (const w of mcp.warnings) recordEvent(db, task, "note", { text: w });
    // Providers reject "." in tool names: send encoded names, decode on return.
    const mcpNameMap = new Map<string, string>();
    const encodedMcpSpecs = mcp.specs.map((s) => {
      const enc = encodeToolName(s.name);
      mcpNameMap.set(enc, s.name);
      return { ...s, name: enc };
    });
    const toolSpecs = [...builtinSpecs, ...encodedMcpSpecs];
    const maxSteps = Math.max(1, settings.maxStepsPerTask);

    for (let step = 1; step <= maxSteps; step++) {
      if (controller.signal.aborted) {
        finalize("cancelled", { error: "cancelled by user" });
        return;
      }
      setTaskStatus(db, taskId, "working", { stepsUsed: step });

      const textParts: string[] = [];
      const toolCalls: ToolCall[] = [];
      let streamError: unknown;
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(STEP_TIMEOUT_MS)]);
        for await (const ev of adapter.streamChat(cfg, messages, { signal, tools: toolSpecs })) {
          if (ev.type === "text") textParts.push(ev.delta);
          else if (ev.type === "tool_call") toolCalls.push({ id: ev.id, name: ev.name, arguments: ev.arguments });
          else if (ev.type === "done" && ev.usage) {
            runInputTokens += ev.usage.inputTokens ?? 0;
            runOutputTokens += ev.usage.outputTokens ?? 0;
          }
        }
      } catch (err) {
        streamError = err;
      }

      if (controller.signal.aborted) {
        finalize("cancelled", { error: "cancelled by user" });
        return;
      }
      if (streamError) {
        finalize("failed", { error: streamError instanceof Error ? streamError.message : String(streamError) });
        return;
      }

      const runTokens = runInputTokens + runOutputTokens;
      const maxTokens = settings.maxTokensPerTask ?? 250000;
      if (runTokens > maxTokens) {
        finalize("failed", { error: `token budget exceeded (${runTokens} > ${maxTokens})` });
        return;
      }

      const text = textParts.join("");
      if (!toolCalls.length) {
        finalize("done", { result: text });
        return;
      }

      // Execute tool calls (cap per step), then feed results back.
      messages.push({ role: "assistant", content: text, toolCalls });
      for (let i = 0; i < toolCalls.length; i++) {
        const call = toolCalls[i];
        const decodedName = mcpNameMap.get(call.name) ?? call.name;
        let args: Record<string, unknown> = {};
        let argsError: string | undefined;
        try {
          args = call.arguments ? (JSON.parse(call.arguments) as Record<string, unknown>) : {};
        } catch {
          argsError = "invalid tool arguments JSON";
        }
        recordEvent(db, task, "tool_call", { id: call.id, name: decodedName, arguments: args });

        let content: string;
        let isError = false;
        if (argsError) {
          content = argsError;
          isError = true;
        } else if (i >= MAX_TOOL_CALLS_PER_STEP) {
          content = `too many tool calls in one step (max ${MAX_TOOL_CALLS_PER_STEP})`;
          isError = true;
        } else {
          const tool = getTool(decodedName);
          if (!tool) {
            // Not a builtin: route to MCP by decoded namespaced name.
            const mcpCall = deps?.mcpCall ?? callAssignedTool;
            try {
              const r = await mcpCall(db, agent.id, decodedName, args, controller.signal);
              content = r.content;
              isError = !!r.isError;
            } catch (err) {
              if (controller.signal.aborted) throw err;
              content = `mcp tool ${decodedName} failed: ${err instanceof Error ? err.message : String(err)}`;
              isError = true;
            }
          } else if (!builtinNames.has(decodedName)) {
            content = `tool not available: ${decodedName} (filtered by equipped skills)`;
            isError = true;
          } else {
            const ctx: ToolContext = {
              workspacePath: settings.workspacePath,
              taskId,
              db,
              urlCache,
              signal: controller.signal,
            };
            try {
              const result = await tool.execute(args, ctx);
              content = result.content;
              isError = !!result.isError;
            } catch (err) {
              if (controller.signal.aborted) throw err;
              content = `tool ${decodedName} failed: ${err instanceof Error ? err.message : String(err)}`;
              isError = true;
            }
          }
        }
        recordEvent(db, task, "tool_result", { id: call.id, name: decodedName, content, isError });
        const FEED_CAP = 32000;
        const fed = content.length > FEED_CAP ? content.slice(0, FEED_CAP) + "\n[truncated for model context]" : content;
        messages.push({ role: "tool", content: fed, toolResultId: call.id, isError });
      }
    }

    finalize("failed", { error: `step limit reached (${maxSteps})` });
  } catch (err) {
    // Last-resort guard: a run must never die silently in `working`.
    try {
      finalize("failed", { error: err instanceof Error ? err.message : String(err) });
    } catch {
      // db already broken; nothing sensible left to do
    }
  } finally {
    runningTasks.delete(taskId);
    runningControllers.delete(taskId);
    claimAndRun(db, agent.id, deps);
  }
}

export type { StreamEvent };
