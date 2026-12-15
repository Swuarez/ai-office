import { useCallback, useEffect, useRef, useState } from "react";
import { useOfficeEvents } from "../shell/events";
import { timeAgo } from "../shell/format";
import type { ApprovalInfo, ApprovalRuleInfo } from "../shell/types";

type Tab = "queue" | "history" | "rules";
type HistoryFilter = "all" | "approved" | "rejected";
type BusyMode = "approve" | "remember" | "reject";

function riskClass(risk: string): string {
  if (risk === "exec") return "risk risk-exec";
  if (risk === "write") return "risk risk-write";
  if (risk === "spend") return "risk risk-spend";
  return "risk risk-unknown";
}

function prettyArgs(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "{}";
  } catch {
    return String(value);
  }
}

export default function ApprovalsView({
  onOpenTask,
}: {
  onOpenTask?: (roomSlug: string, taskId: string) => void;
}) {
  const [tab, setTab] = useState<Tab>("queue");
  const [approvals, setApprovals] = useState<ApprovalInfo[]>([]);
  const [rules, setRules] = useState<ApprovalRuleInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [historyFilter, setHistoryFilter] = useState<HistoryFilter>("all");
  const [busy, setBusy] = useState<Record<string, BusyMode>>({});
  const [actionError, setActionError] = useState<Record<string, string>>({});
  const [ruleBusy, setRuleBusy] = useState<Record<string, boolean>>({});
  const [ruleError, setRuleError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [aRes, rRes] = await Promise.all([
        fetch("/api/approvals?status=all"),
        fetch("/api/approval-rules"),
      ]);
      if (!aRes.ok) {
        const data = await aRes.json().catch(() => ({}));
        throw new Error(data.error ?? `Could not load approvals (${aRes.status})`);
      }
      if (!rRes.ok) {
        const data = await rRes.json().catch(() => ({}));
        throw new Error(data.error ?? `Could not load approval rules (${rRes.status})`);
      }
      const aData = await aRes.json();
      const rData = await rRes.json();
      setApprovals((aData.approvals ?? []) as ApprovalInfo[]);
      setRules((rData.rules ?? []) as ApprovalRuleInfo[]);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const refreshTimer = useRef<number | null>(null);
  useOfficeEvents((event) => {
    if (event.type === "task.delta" || event.type === "brain.vault.changed") return;
    if (
      event.type.startsWith("task.") ||
      event.type.startsWith("approval.") ||
      event.type.startsWith("question.")
    ) {
      if (refreshTimer.current !== null) return;
      refreshTimer.current = window.setTimeout(() => {
        refreshTimer.current = null;
        void load();
      }, 180);
    }
  });

  useEffect(
    () => () => {
      if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
    },
    [],
  );

  async function resolve(approval: ApprovalInfo, decision: "approve" | "reject", remember: boolean) {
    const mode: BusyMode = decision === "reject" ? "reject" : remember ? "remember" : "approve";
    setBusy((b) => ({ ...b, [approval.id]: mode }));
    setActionError((e) => ({ ...e, [approval.id]: "" }));
    try {
      const res = await fetch(`/api/approvals/${approval.id}/resolve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision, remember: decision === "approve" && remember }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `request failed (${res.status})`);
      await load();
    } catch (err) {
      setActionError((e) => ({ ...e, [approval.id]: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusy((b) => {
        const next = { ...b };
        delete next[approval.id];
        return next;
      });
    }
  }

  async function removeRule(rule: ApprovalRuleInfo) {
    const room = rule.roomSlug ?? "";
    const key = `${room}:${rule.toolName}`;
    setRuleBusy((b) => ({ ...b, [key]: true }));
    setRuleError(null);
    try {
      const res = await fetch(
        `/api/approval-rules/${encodeURIComponent(room)}/${encodeURIComponent(rule.toolName)}`,
        { method: "DELETE" },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `request failed (${res.status})`);
      await load();
    } catch (err) {
      setRuleError(err instanceof Error ? err.message : String(err));
    } finally {
      setRuleBusy((b) => {
        const next = { ...b };
        delete next[key];
        return next;
      });
    }
  }

  const pending = approvals.filter((a) => a.status === "pending");
  const resolved = approvals
    .filter((a) => a.status !== "pending")
    .filter((a) => historyFilter === "all" || a.status === historyFilter)
    .sort((a, b) => {
      const ta = Date.parse(a.resolvedAt ?? a.createdAt);
      const tb = Date.parse(b.resolvedAt ?? b.createdAt);
      return (Number.isNaN(tb) ? 0 : tb) - (Number.isNaN(ta) ? 0 : ta);
    });

  return (
    <div className="scrollpage">
      <div className="topbar">
        <div className="seg" role="tablist" aria-label="Approvals tabs">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "queue"}
            className={tab === "queue" ? "on" : ""}
            onClick={() => setTab("queue")}
          >
            Queue
            <span className="cntpill num">{pending.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "history"}
            className={tab === "history" ? "on" : ""}
            onClick={() => setTab("history")}
          >
            History
            <span className="cntpill num">{approvals.length - pending.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "rules"}
            className={tab === "rules" ? "on" : ""}
            onClick={() => setTab("rules")}
          >
            Rules
            <span className="cntpill num">{rules.length}</span>
          </button>
        </div>
      </div>

      <div className="pageinner">
        <header className="pagehead">
          <div>
            <h1>Approvals</h1>
            <p className="muted">
              Reads run automatically. File writes, shell commands, and external tools pause here for your say-so.
            </p>
          </div>
          <button type="button" className="btn-ghost sm" onClick={() => void load()} disabled={loading}>
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </header>

        {loadError && (
          <div className="alert error" role="alert">
            <span>{loadError}</span>
            <button type="button" className="btn-ghost sm" onClick={() => void load()}>
              Retry
            </button>
          </div>
        )}

        {tab === "queue" && (
          <section aria-label="Pending approvals">
            {loading && approvals.length === 0 ? (
              <div className="card pad emptycard">
                <p className="muted">Loading approvals…</p>
              </div>
            ) : pending.length === 0 ? (
              <div className="card pad emptycard">
                <span className="emptyicon">
                  <svg className="ic" viewBox="0 0 24 24">
                    <path d="M12 3 5 6v5c0 4.5 3 7.7 7 9 4-1.3 7-4.5 7-9V6z" />
                    <path d="m9 12 2 2 4-4" />
                  </svg>
                </span>
                <h2>Queue is clear</h2>
                <p className="muted">
                  Nothing is waiting for approval. When an agent asks to run a command, write a file, or call an
                  external tool, it will appear here with its exact arguments.
                </p>
              </div>
            ) : (
              <div className="stacklist">
                {pending.map((a) => {
                  const mode = busy[a.id];
                  return (
                    <article className="card pad approvalcard" key={a.id}>
                      <div className="apprhead">
                        <div className="apprtitle">
                          <code className="toolname">{a.toolName}</code>
                          <span className={riskClass(a.risk)}>{a.risk} risk</span>
                        </div>
                        <span className="faint" title={a.createdAt}>
                          {timeAgo(a.createdAt)}
                        </span>
                      </div>
                      <p className="apprmeta muted">
                        {a.roomName ?? a.roomSlug ?? "Room"}
                        {a.agentName ? ` · ${a.agentName}` : ""}
                        {" · "}
                        {onOpenTask && a.roomSlug ? (
                          <button
                            type="button"
                            className="linkbtn"
                            onClick={() => onOpenTask(a.roomSlug!, a.taskId)}
                          >
                            {a.taskTitle ?? "View task"}
                          </button>
                        ) : (
                          <span>{a.taskTitle ?? "Task"}</span>
                        )}
                      </p>
                      <details className="argdetails" open>
                        <summary>Arguments</summary>
                        <pre className="argsblock">{prettyArgs(a.arguments)}</pre>
                      </details>
                      {actionError[a.id] && (
                        <p className="inlineerror" role="alert">
                          {actionError[a.id]}
                        </p>
                      )}
                      <div className="appractions">
                        <button
                          type="button"
                          className="btn-white"
                          disabled={Boolean(mode)}
                          onClick={() => void resolve(a, "approve", false)}
                        >
                          {mode === "approve" ? "Approving…" : "Approve once"}
                        </button>
                        <button
                          type="button"
                          className="btn-ghost"
                          disabled={Boolean(mode)}
                          title={`Auto-approve ${a.toolName} for ${a.roomName ?? "this room"} from now on`}
                          onClick={() => void resolve(a, "approve", true)}
                        >
                          {mode === "remember" ? "Saving rule…" : `Always allow in ${a.roomName ?? "room"}`}
                        </button>
                        <button
                          type="button"
                          className="btn-ghost danger"
                          disabled={Boolean(mode)}
                          onClick={() => void resolve(a, "reject", false)}
                        >
                          {mode === "reject" ? "Rejecting…" : "Reject"}
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {tab === "history" && (
          <section aria-label="Approval history">
            <div className="filterrow">
              {(["all", "approved", "rejected"] as HistoryFilter[]).map((f) => (
                <button
                  key={f}
                  type="button"
                  className={`chip filterchip${historyFilter === f ? " on" : ""}`}
                  aria-pressed={historyFilter === f}
                  onClick={() => setHistoryFilter(f)}
                >
                  {f === "all" ? "All" : f === "approved" ? "Approved" : "Rejected"}
                </button>
              ))}
            </div>
            {resolved.length === 0 ? (
              <div className="card pad emptycard">
                <h2>No decisions yet</h2>
                <p className="muted">Approved and rejected requests will be recorded here.</p>
              </div>
            ) : (
              <div className="stacklist">
                {resolved.map((a) => (
                  <article className="card pad historycard" key={a.id}>
                    <div className="apprhead">
                      <div className="apprtitle">
                        <span className={`chip ${a.status === "approved" ? "done" : "failed"}`}>{a.status}</span>
                        <code className="toolname">{a.toolName}</code>
                        {a.remember && <span className="chip">remembered</span>}
                      </div>
                      <span className="faint" title={a.resolvedAt ?? a.createdAt}>
                        {timeAgo(a.resolvedAt ?? a.createdAt)}
                      </span>
                    </div>
                    <p className="apprmeta muted">
                      {a.roomName ?? a.roomSlug ?? "Room"}
                      {a.agentName ? ` · ${a.agentName}` : ""}
                      {" · "}
                      {onOpenTask && a.roomSlug ? (
                        <button
                          type="button"
                          className="linkbtn"
                          onClick={() => onOpenTask(a.roomSlug!, a.taskId)}
                        >
                          {a.taskTitle ?? "View task"}
                        </button>
                      ) : (
                        <span>{a.taskTitle ?? "Task"}</span>
                      )}
                    </p>
                    <details className="argdetails">
                      <summary>Arguments</summary>
                      <pre className="argsblock">{prettyArgs(a.arguments)}</pre>
                    </details>
                  </article>
                ))}
              </div>
            )}
          </section>
        )}

        {tab === "rules" && (
          <section aria-label="Remembered approval rules">
            <p className="muted sectionhint">
              Remembered rules skip the approval queue. Each rule allows one tool in one room.
            </p>
            {ruleError && (
              <div className="alert error" role="alert">
                {ruleError}
              </div>
            )}
            {rules.length === 0 ? (
              <div className="card pad emptycard">
                <h2>No remembered rules</h2>
                <p className="muted">
                  Use “Always allow” on a pending approval to skip future prompts for that tool in that room.
                </p>
              </div>
            ) : (
              <div className="stacklist">
                {rules.map((r) => {
                  const key = `${r.roomSlug ?? ""}:${r.toolName}`;
                  return (
                    <div className="card pad rulerow" key={key}>
                      <div className="ruleinfo">
                        <code className="toolname">{r.toolName}</code>
                        <span className="muted">
                          always allowed in {r.roomName ?? r.roomSlug ?? "room"}
                        </span>
                        <span className="faint"> · added {timeAgo(r.createdAt)}</span>
                      </div>
                      <button
                        type="button"
                        className="btn-ghost danger sm"
                        disabled={Boolean(ruleBusy[key])}
                        onClick={() => void removeRule(r)}
                      >
                        {ruleBusy[key] ? "Removing…" : "Remove"}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
