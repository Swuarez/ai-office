import { describe, it, expect, vi, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getDb } from "../lib/db";
import { setSettings } from "../lib/settings";
import { subscribeOfficeEvents, type OfficeEvent } from "../lib/events";
import { ensureBrainService, stopBrainService } from "../lib/brain/watcher";
import { getGraph } from "../lib/brain/store";
import { GET as getGraphRoute } from "../app/api/brain/graph/route";
import { GET as getNotesRoute } from "../app/api/brain/notes/route";
import { GET as getNoteRoute, PATCH as patchNoteRoute } from "../app/api/brain/note/route";
import { POST as postReindexRoute } from "../app/api/brain/reindex/route";

const unsubs: (() => void)[] = [];
afterEach(() => {
  while (unsubs.length) unsubs.pop()!();
  stopBrainService();
  vi.unstubAllEnvs();
});

function captureEvents(): OfficeEvent[] {
  const events: OfficeEvent[] = [];
  unsubs.push(subscribeOfficeEvents((e) => events.push(e)));
  return events;
}

function setupEnv() {
  const root = mkdtempSync(join(tmpdir(), "aoff-brainapi-"));
  const dbPath = join(root, "db.sqlite");
  const vault = join(root, "vault");
  vi.stubEnv("AI_OFFICE_DB", dbPath);
  vi.stubEnv("AI_OFFICE_VAULT", vault);
  return { root, dbPath, vault };
}

function writeVault(vault: string, rel: string, content: string) {
  const abs = join(vault, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
}

function noteFile(opts: {
  type?: string;
  scope?: string;
  room?: string;
  agent?: string;
  confidence?: number;
  status?: string;
  body: string;
}) {
  const lines = [
    "---",
    `type: ${opts.type ?? "fact"}`,
    `scope: ${opts.scope ?? "global"}`,
  ];
  if (opts.room) lines.push(`room: ${opts.room}`);
  if (opts.agent) lines.push(`agent: ${opts.agent}`);
  lines.push(`confidence: ${opts.confidence ?? 0.7}`);
  lines.push(`status: ${opts.status ?? "active"}`);
  lines.push("created: 2026-12-14T00:00:00.000Z");
  lines.push("---", "", opts.body);
  return lines.join("\n") + "\n";
}

const req = (url: string, init?: RequestInit) => new Request(`http://x${url}`, init);
const patchReq = (url: string, body: unknown) =>
  new Request(`http://x${url}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("brain API: graph + reindex", () => {
  it("starts from an empty vault, then reindex populates graph counts/edges and emits brain.reindexed", async () => {
    const { vault } = setupEnv();
    const events = captureEvents();

    const emptyRes = await getGraphRoute();
    expect(emptyRes.status).toBe(200);
    const empty = await emptyRes.json();
    expect(empty).toMatchObject({
      vaultPath: vault,
      nodes: [],
      edges: [],
      counts: { frontal: 0, parietal: 0, temporal: 0, occipital: 0, cerebellum: 0 },
      totals: { notes: 0, links: 0 },
    });
    expect(existsSync(vault)).toBe(true);

    writeVault(vault, "rooms/coding/Note A.md", noteFile({
      type: "fact", scope: "room", room: "coding", body: "Links: [[Note B]]. deploy pipeline #testing",
    }));
    writeVault(vault, "rooms/content/Note B.md", noteFile({
      type: "procedure", scope: "room", room: "content", body: "Body of B.",
    }));
    writeVault(vault, "Note C.md", noteFile({ type: "correction", body: "See [[Note A]]." }));

    const reRes = await postReindexRoute();
    expect(reRes.status).toBe(200);
    expect(await reRes.json()).toMatchObject({ notes: 3, links: 2, changed: 3 });
    expect(events.some((e) => e.type === "brain.reindexed")).toBe(true);

    const graphRes = await getGraphRoute();
    expect(graphRes.status).toBe(200);
    const graph = await graphRes.json();
    expect(graph.vaultPath).toBe(vault);
    expect(graph.totals).toEqual({ notes: 3, links: 2 });
    expect(graph.counts).toEqual({ frontal: 1, parietal: 1, temporal: 0, occipital: 1, cerebellum: 0 });
    expect(graph.nodes).toHaveLength(3);
    expect(graph.edges).toEqual(expect.arrayContaining([
      { source: "rooms/coding/Note A.md", target: "rooms/content/Note B.md" },
      { source: "Note C.md", target: "rooms/coding/Note A.md" },
    ]));
    const nodeA = graph.nodes.find((n: { title: string }) => n.title === "Note A");
    expect(nodeA).toMatchObject({ path: "rooms/coding/Note A.md", degree: 2, type: "fact", confidence: 0.7 });
    expect(nodeA).toHaveProperty("tags");
    expect(nodeA).not.toHaveProperty("body");
  });
});

describe("brain API: notes search/list filters", () => {
  it("supports ranked q search, filters, and list mode with limits", async () => {
    const { vault } = setupEnv();
    writeVault(vault, "global/G.md", noteFile({ type: "fact", scope: "global", body: "sharedword global knowledge #shared" }));
    writeVault(vault, "rooms/coding/C.md", noteFile({
      type: "procedure", scope: "room", room: "coding", agent: "Dev", body: "sharedword coding knowledge #codingtag",
    }));
    writeVault(vault, "rooms/content/K.md", noteFile({
      type: "preference", scope: "room", room: "content", body: "uniquecontentword preference",
    }));
    await postReindexRoute();

    const q = await getNotesRoute(req("/api/brain/notes?q=sharedword"));
    expect(q.status).toBe(200);
    const qBody = await q.json();
    expect(qBody.notes.map((n: { title: string }) => n.title).sort()).toEqual(["C", "G"]);
    expect(qBody.notes[0]).toHaveProperty("excerpt");
    expect(qBody.notes[0]).toHaveProperty("degree");

    const byType = await (await getNotesRoute(req("/api/brain/notes?q=sharedword&type=procedure"))).json();
    expect(byType.notes.map((n: { title: string }) => n.title)).toEqual(["C"]);
    const byRoom = await (await getNotesRoute(req("/api/brain/notes?q=sharedword&room=coding"))).json();
    expect(byRoom.notes.map((n: { title: string }) => n.title)).toEqual(["C"]);
    const byTag = await (await getNotesRoute(req("/api/brain/notes?q=sharedword&tag=shared"))).json();
    expect(byTag.notes.map((n: { title: string }) => n.title)).toEqual(["G"]);

    const list = await (await getNotesRoute(req("/api/brain/notes"))).json();
    expect(list.notes).toHaveLength(3);
    const limited = await (await getNotesRoute(req("/api/brain/notes?limit=1"))).json();
    expect(limited.notes).toHaveLength(1);
    const listRoom = await (await getNotesRoute(req("/api/brain/notes?room=content"))).json();
    expect(listRoom.notes.map((n: { title: string }) => n.title)).toEqual(["K"]);
    const listType = await (await getNotesRoute(req("/api/brain/notes?type=procedure"))).json();
    expect(listType.notes.map((n: { title: string }) => n.title)).toEqual(["C"]);
    const listTag = await (await getNotesRoute(req("/api/brain/notes?tag=codingtag"))).json();
    expect(listTag.notes.map((n: { title: string }) => n.title)).toEqual(["C"]);

    // Punctuation/operator input must not throw a 500.
    const odd = await getNotesRoute(req('/api/brain/notes?q=' + encodeURIComponent('"sharedword" AND (x)* OR -y')));
    expect(odd.status).toBe(200);

    const qLimit = await (await getNotesRoute(req("/api/brain/notes?q=sharedword&limit=1"))).json();
    expect(qLimit.notes).toHaveLength(1);
  });
});

describe("brain API: note detail, patch edit, path safety", () => {
  it("returns note/outgoing/backlinks, patches body preserving frontmatter, and rejects bad paths/bodies", async () => {
    const { vault } = setupEnv();
    writeVault(
      vault,
      "rooms/coding/Alpha.md",
      "---\r\ntype: fact\r\nscope: room\r\nroom: coding\r\nx-custom: keep: me\r\nstatus: active\r\ncreated: 2026-12-14T00:00:00.000Z\r\n---\r\n\r\noldword alpha body with [[Beta]]\r\n",
    );
    writeVault(vault, "rooms/coding/Beta.md", noteFile({ scope: "room", room: "coding", body: "beta body." }));
    await postReindexRoute();

    const alphaUrl = "/api/brain/note?path=" + encodeURIComponent("rooms/coding/Alpha.md");
    const res = await getNoteRoute(req(alphaUrl));
    expect(res.status).toBe(200);
    const detail = await res.json();
    expect(detail.note).toMatchObject({ path: "rooms/coding/Alpha.md", title: "Alpha", scope: "room", room: "coding" });
    expect(detail.note.body).toContain("oldword");
    expect(detail.outgoing).toEqual([{ title: "Beta", path: "rooms/coding/Beta.md" }]);
    expect(detail.backlinks).toEqual([]);

    const betaUrl = "/api/brain/note?path=" + encodeURIComponent("rooms/coding/Beta.md");
    const beta = await (await getNoteRoute(req(betaUrl))).json();
    expect(beta.backlinks).toEqual([{ path: "rooms/coding/Alpha.md", title: "Alpha" }]);

    const patched = await patchNoteRoute(patchReq(alphaUrl, { body: "new replacementword with [[Beta]]" }));
    expect(patched.status).toBe(200);
    const patchBody = await patched.json();
    expect(patchBody.note.body).toBe("new replacementword with [[Beta]]");
    expect(patchBody.note.title).toBe("Alpha");
    expect(patchBody.outgoing).toEqual([{ title: "Beta", path: "rooms/coding/Beta.md" }]);

    const raw = readFileSync(join(vault, "rooms/coding/Alpha.md"), "utf8");
    expect(raw).toContain("x-custom: keep: me");
    expect(raw).toContain("new replacementword");
    expect(raw).not.toContain("oldword");

    const searchNew = await (await getNotesRoute(req("/api/brain/notes?q=replacementword"))).json();
    expect(searchNew.notes.map((n: { title: string }) => n.title)).toEqual(["Alpha"]);
    const searchOld = await (await getNotesRoute(req("/api/brain/notes?q=oldword"))).json();
    expect(searchOld.notes).toEqual([]);

    // Bad inputs.
    expect((await getNoteRoute(req("/api/brain/note"))).status).toBe(400);
    expect((await getNoteRoute(req("/api/brain/note?path=" + encodeURIComponent("../evil.md")))).status).toBe(400);
    expect((await getNoteRoute(req("/api/brain/note?path=" + encodeURIComponent("C:/evil.md")))).status).toBe(400);
    expect((await getNoteRoute(req("/api/brain/note?path=" + encodeURIComponent("Nope.md")))).status).toBe(404);
    expect((await patchNoteRoute(patchReq("/api/brain/note?path=" + encodeURIComponent("rooms/coding/Alpha.md"), {}))).status).toBe(400);
    expect((await patchNoteRoute(patchReq("/api/brain/note?path=" + encodeURIComponent("../evil.md"), { body: "x" }))).status).toBe(400);
    expect((await patchNoteRoute(patchReq("/api/brain/note?path=" + encodeURIComponent("Nope.md"), { body: "x" }))).status).toBe(404);
    const invalidJson = new Request("http://x" + alphaUrl, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    expect((await patchNoteRoute(invalidJson)).status).toBe(400);
  });
});

describe("brain watcher service", () => {
  it("ensures the vault folder, indexes on init, and switches vault when settings change", () => {
    const { root, vault } = setupEnv();
    const db = getDb();
    const first = ensureBrainService(db);
    expect(first.vaultPath).toBe(vault);
    expect(existsSync(vault)).toBe(true);
    expect(getGraph(db).totals.notes).toBe(0);

    writeVault(vault, "First.md", noteFile({ body: "first note body" }));
    // Same vault is returned on repeat calls; no crash without watcher in tests.
    expect(ensureBrainService(db).vaultPath).toBe(vault);

    const nextVault = join(root, "vault-two");
    writeVault(nextVault, "Second.md", noteFile({ body: "second vault note" }));
    setSettings(db, { vaultPath: nextVault });
    const second = ensureBrainService(db);
    expect(second.vaultPath).toBe(nextVault);
    expect(existsSync(nextVault)).toBe(true);
    expect(getGraph(db).totals.notes).toBe(1);
    expect(getGraph(db).nodes[0].title).toBe("Second");

    stopBrainService();
    ensureBrainService(db);
    const afterStop = ensureBrainService(db);
    expect(afterStop.vaultPath).toBe(nextVault);
    expect(getGraph(db).totals.notes).toBe(1);
  });
});
