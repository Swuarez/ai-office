export default function ApprovalsView() {
  return (
    <div style={{ display: "flex", height: "100%", alignItems: "center", justifyContent: "center" }}>
      <div className="card" style={{ padding: 24, textAlign: "center" }}>
        <h2 style={{ fontSize: 18, fontWeight: 600 }}>Approvals</h2>
        <p style={{ color: "var(--muted)", marginTop: 8, fontSize: 13 }}>Approval queue arrives in M4.</p>
      </div>
    </div>
  );
}
