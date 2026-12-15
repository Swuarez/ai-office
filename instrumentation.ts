// Server startup hook: resume interrupted work after restart/crash.
// Next runs register() once when the server process starts (nodejs runtime).
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    const { getDb } = await import("./lib/db");
    const { kickAllRooms } = await import("./lib/orchestrator");
    kickAllRooms(getDb());
  } catch (err) {
    console.error("startup kick failed:", err);
  }
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  try {
    const { getDb } = await import("./lib/db");
    const { ensureBrainService } = await import("./lib/brain/watcher");
    ensureBrainService(getDb());
  } catch (err) {
    console.error("brain service startup failed:", err);
  }
}
