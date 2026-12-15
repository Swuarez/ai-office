import type { ConnectionStatus } from "./events";
import { formatCost, formatTokens } from "./format";
import type { UsageInfo } from "./types";

export type WorkingTask = {
  taskId: string;
  title: string;
  agentName: string;
  roomName: string;
};

export default function AssistantStack({
  working,
  usage,
  connection,
}: {
  working: WorkingTask | null;
  usage: UsageInfo | null;
  connection: ConnectionStatus;
}) {
  const liveLabel = connection === "open" ? "Live" : connection === "connecting" ? "Reconnecting" : "Offline";
  return (
    <div className="stack">
      {working && (
        <div className="card stackwork">
          <span className="icirc">
            <svg className="ic" viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5" /></svg>
          </span>
          <div style={{ minWidth: 0 }}>
            <p className="t">{working.title}</p>
            <p className="s">{working.agentName} · {working.roomName} · working</p>
          </div>
        </div>
      )}
      {usage && usage.tasksTotal > 0 && (
        <div className="card usagesum stackusage" title="Token usage across all tasks">
          <span className="s">{formatTokens(usage.inputTokens)} in · {formatTokens(usage.outputTokens)} out</span>
          <span className="t num">{formatCost(usage.estimatedCost)}</span>
        </div>
      )}
      <div className="card stackstatus">
        <span className={`orbwrap-mini ${connection}`} aria-hidden="true"><span className="orb mini" /></span>
        <div style={{ minWidth: 0 }}>
          <p className="s">
            <span className={`livedot ${connection}`} style={{ marginRight: 5 }} aria-hidden="true" />
            Office · {liveLabel}
          </p>
          <p className="t" style={{ fontSize: 12.5 }}>
            {working ? `${working.agentName} is on it — ${working.title}.` : "All quiet. Drop a task to get started."}
          </p>
        </div>
      </div>
    </div>
  );
}
