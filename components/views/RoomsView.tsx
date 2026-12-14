export default function RoomsView({ roomSlug, taskId }: { roomSlug: string; taskId: string | null }) {
  return (
    <div style={{ display: "flex", height: "100%", alignItems: "center", justifyContent: "center" }}>
      <div className="card" style={{ padding: 24, textAlign: "center" }}>
        <h2 style={{ fontSize: 18, fontWeight: 600 }}>Rooms</h2>
        <p style={{ color: "var(--muted)", marginTop: 8, fontSize: 13 }}>
          Board view lands in Task 4. (room={roomSlug}{taskId ? `, task=${taskId}` : ""})
        </p>
      </div>
    </div>
  );
}
