"use client";

export type WorkingTask = {
  taskId: string;
  title: string;
  agentName: string;
  roomName: string;
};

export default function AssistantStack({ working }: { working: WorkingTask | null }) {
  return (
    <div className="stack">
      {working && (
        <div className="card">
          <span className="icirc">
            <svg className="ic" viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5" /></svg>
          </span>
          <div>
            <p className="t">{working.title}</p>
            <p className="s">{working.agentName} · {working.roomName} · working</p>
          </div>
        </div>
      )}
      <div className="card" style={{ display: "flex", gap: 10, alignItems: "center" }}>
        <span className="orb" />
        <div>
          <p className="s"><span className="livedot" style={{ marginRight: 5 }} />Office</p>
          <p className="t" style={{ fontSize: 12.5 }}>
            {working ? `${working.agentName} is on it — ${working.title}.` : "All quiet. Drop a task to get started."}
          </p>
        </div>
      </div>
    </div>
  );
}
