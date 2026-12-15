import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openDb } from "../lib/db";
import {
  getGraph,
  getNote,
  listNotes,
  makeExcerpt,
  reindexVault,
  searchNotes,
  syncVault,
} from "../lib/brain/store";

function fixture() {
  const vault = mkdtempSync(join(tmpdir(), "aoff-vault-"));
  const db = openDb(":memory:");
  const write = (rel: string, content: string) => {
    const abs = join(vault, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
    return rel;
  };
  return { vault, db, write };
}

function note(opts: {
  type?: string;
  scope?: string;
  room?: string;
  agent?: string;
  confidence?: number;
  source_task?: string;
  status?: string;
  created?: string;
  body?: string;
}) {
  const lines = [
    "---",
    `type: ${opts.type ?? "fact"}`,
    `scope: ${opts.scope ?? "global"}`,
  ];
  if (opts.room) lines.push(`room: ${opts.room}`);
  if (opts.agent) lines.push(`agent: ${opts.agent}`);
  lines.push(`confidence: ${opts.confidence ?? 0.7}`);
  if (opts.source_task) lines.push(`source_task: ${opts.source_task}`);
  lines.push(`status: ${opts.status ?? "active"}`);
  lines.push(`created: ${opts.created ?? "2026-12-14T00:00:00.000Z"}`);
  lines.push("---", "", opts.body ?? "Body text.");
  return lines.join("\n") + "\n";
}

const OLD = "2024-01-01T00:00:00.000Z";
const NEW = "2026-12-14T00:00:00.000Z";

describe("brain vault sync + index", () => {
  it("indexes a frontmatter note and exposes it via search, list, getNote", () => {
    const { db, vault, write } = fixture();
    write("rooms/coding/Login tests.md", note({
      type: "fact", scope: "room", room: "coding", agent: "Dev", confidence: 0.92,
      source_task: "task-1", body: "Vitest fake timers must be advanced before asserting redirects. #testing",
    }));
    const r = syncVault(db, vault);
    expect(r).toMatchObject({ notes: 1, links: 0, changed: 1 });

    const hits = searchNotes(db, "fake timers");
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      path: "rooms/coding/Login tests.md",
      title: "Login tests",
      type: "fact",
      scope: "room",
      room: "coding",
      agent: "Dev",
      confidence: 0.92,
      sourceTask: "task-1",
      status: "active",
      tags: ["testing"],
    });
    expect(hits[0].excerpt).toContain("timers");

    const detail = getNote(db, "rooms/coding/Login tests.md")!;
    expect(detail.note.body).toContain("Vitest fake timers");
    expect(detail.outgoing).toEqual([]);
    expect(detail.backlinks).toEqual([]);
    expect(getNote(db, "rooms/coding/Nope.md")).toBeUndefined();

    const list = listNotes(db);
    expect(list.map((n) => n.title)).toEqual(["Login tests"]);
  });

  it("indexes a plain Obsidian note without frontmatter as fact/global/0.5/active", () => {
    const { db, vault, write } = fixture();
    write("Ideas/Plain thought.md", "Garden design with tomatoes and basil.\n");
    syncVault(db, vault);
    const hits = searchNotes(db, "tomatoes");
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ title: "Plain thought", type: "fact", scope: "global", confidence: 0.5, status: "active" });
    expect(Date.parse(hits[0].created)).not.toBeNaN();
  });

  it("tolerates malformed frontmatter and CRLF files", () => {
    const { db, vault, write } = fixture();
    write("broken.md", "---\ntype: [broken\nstill body about elephants\n");
    write("garbage.md", "---\r\ntype: fact\r\ngarbage line\r\nconfidence: 0.6\r\n---\r\nBody about zebras\r\n");
    syncVault(db, vault);
    expect(searchNotes(db, "elephants")).toHaveLength(1);
    const z = searchNotes(db, "zebras");
    expect(z).toHaveLength(1);
    expect(z[0].confidence).toBe(0.6);
  });

  it("excludes dot dirs, _archive, non-md, >1MB files and non-active notes; keeps type=map", () => {
    const { db, vault, write } = fixture();
    write(".obsidian/secret.md", note({ body: "hiddenword" }));
    write("_archive/old.md", note({ body: "archivedword" }));
    write("photo.txt", "notmarkdownword");
    write("rooms/coding/Huge.md", "bigword " + "x".repeat(1_050_000));
    write("Archived.md", note({ status: "archived", body: "archivednote" }));
    write("Merged.md", note({ status: "merged", body: "mergednote" }));
    write("Maps/Coding map.md", note({ type: "map", scope: "global", body: "mapword covering coding" }));
    write("Active.md", note({ body: "activeword" }));
    const r = syncVault(db, vault);
    expect(r.notes).toBe(2);
    for (const q of ["hiddenword", "archivedword", "notmarkdownword", "bigword", "archivednote", "mergednote"]) {
      expect(searchNotes(db, q)).toEqual([]);
    }
    expect(searchNotes(db, "mapword")).toHaveLength(1);
    expect(searchNotes(db, "activeword")).toHaveLength(1);
    expect(getGraph(db).counts.cerebellum).toBe(1);
    expect(getGraph(db).counts.frontal).toBe(1);
  });

  it("incremental sync skips unchanged, updates edited, removes deleted, reindex rebuilds", () => {
    const { db, vault, write } = fixture();
    write("A.md", note({ body: "alpha originalword" }));
    write("B.md", note({ body: "beta stays" }));
    expect(syncVault(db, vault)).toMatchObject({ notes: 2, changed: 2 });
    expect(syncVault(db, vault)).toMatchObject({ notes: 2, changed: 0 });

    write("A.md", note({ body: "alpha replacementword" }));
    const r2 = syncVault(db, vault);
    expect(r2).toMatchObject({ notes: 2, changed: 1 });
    expect(searchNotes(db, "originalword")).toEqual([]);
    expect(searchNotes(db, "replacementword")).toHaveLength(1);

    unlinkSync(join(vault, "B.md"));
    const r3 = syncVault(db, vault);
    expect(r3.notes).toBe(1);
    expect(searchNotes(db, "beta")).toEqual([]);

    const re = reindexVault(db, vault);
    expect(re.notes).toBe(1);
    expect(re.changed).toBe(1);
    expect(searchNotes(db, "replacementword")).toHaveLength(1);
  });

  it("missing vault folder syncs empty without creating it", () => {
    const base = mkdtempSync(join(tmpdir(), "aoff-vault-missing-"));
    const missing = join(base, "does-not-exist");
    const db = openDb(":memory:");
    expect(syncVault(db, missing)).toMatchObject({ notes: 0, links: 0, changed: 0 });
    expect(getGraph(db).totals).toEqual({ notes: 0, links: 0 });
  });

  it("treats an external rename as delete + add with fresh title and no stale rows", () => {
    const { db, vault, write } = fixture();
    write("Old Name.md", note({ body: "renameword" }));
    syncVault(db, vault);
    rmSync(join(vault, "Old Name.md"));
    write("New Name.md", note({ body: "renameword" }));
    const r = syncVault(db, vault);
    expect(r.notes).toBe(1);
    expect(listNotes(db).map((n) => n.title)).toEqual(["New Name"]);
    expect(getNote(db, "Old Name.md")).toBeUndefined();
  });
});

describe("brain vault search, ranking, filters, excerpts", () => {
  it("survives FTS operator/punctuation input and returns nothing for empty queries", () => {
    const { db, vault, write } = fixture();
    write("Login.md", note({ body: "login test flaky under parallel runs" }));
    syncVault(db, vault);
    expect(() => searchNotes(db, '"login" AND (test)* OR -x')).not.toThrow();
    const hits = searchNotes(db, '"login" AND (test)* OR -x');
    expect(hits.map((h) => h.title)).toContain("Login");
    expect(searchNotes(db, "!!! ???")).toEqual([]);
    expect(searchNotes(db, "   ")).toEqual([]);
  });

  it("ranks higher confidence and more recent notes above lower ones", () => {
    const { db, vault, write } = fixture();
    write("Low.md", note({ confidence: 0.2, created: NEW, body: "deploy pipeline notes" }));
    write("High.md", note({ confidence: 0.95, created: NEW, body: "deploy pipeline notes" }));
    write("Old.md", note({ confidence: 0.95, created: OLD, body: "deploy pipeline notes" }));
    syncVault(db, vault);
    const hits = searchNotes(db, "deploy pipeline");
    expect(hits.map((h) => h.title).slice(0, 2)).toEqual(["High", "Old"]);
    expect(hits.map((h) => h.title)).toContain("Low");
  });

  it("filters by scope, agent, room provenance, type and tag", () => {
    const { db, vault, write } = fixture();
    write("global/G.md", note({ scope: "global", body: "sharedword" }));
    write("rooms/coding/C.md", note({ scope: "room", room: "coding", agent: "Dev", body: "sharedword #codingtag" }));
    write("rooms/content/K.md", note({ scope: "room", room: "content", agent: "Creator", type: "procedure", body: "sharedword" }));
    write("agents/Dev/A.md", note({ scope: "agent", room: "coding", agent: "Dev", body: "sharedword" }));
    write("agents/Other/A2.md", note({ scope: "agent", room: "coding", agent: "Other", body: "sharedword" }));
    syncVault(db, vault);

    const titles = (opts: Parameters<typeof searchNotes>[2]) => searchNotes(db, "sharedword", opts).map((n) => n.title).sort();
    expect(titles({ scope: "all" })).toEqual(["A", "A2", "C", "G", "K"]);
    expect(titles({ scope: "global" })).toEqual(["G"]);
    expect(titles({ scope: "room", room: "coding" })).toEqual(["C"]);
    expect(titles({ scope: "agent", agent: "Dev" })).toEqual(["A"]);
    expect(titles({ scope: "ambient", room: "coding", agent: "Dev" })).toEqual(["A", "C", "G"]);
    expect(titles({ roomFilter: "content" })).toEqual(["K"]);
    expect(titles({ type: "procedure" })).toEqual(["K"]);
    expect(titles({ tag: "codingtag" })).toEqual(["C"]);
    expect(titles({ limit: 2 })).toHaveLength(2);
  });

  it("makeExcerpt centers on the first matched term and truncates", () => {
    const body = `${"a ".repeat(200)}targetword ${"b ".repeat(200)}`;
    const ex = makeExcerpt(body, ["targetword"], 120);
    expect(ex).toContain("targetword");
    expect(ex.length).toBeLessThanOrEqual(140);
    expect(makeExcerpt("short   body\n text", [], 80)).toBe("short body text");
  });

  it("listNotes filters by type, tag, room and respects limit", () => {
    const { db, vault, write } = fixture();
    write("rooms/coding/A.md", note({ type: "fact", scope: "room", room: "coding", body: "a #alpha" }));
    write("rooms/content/B.md", note({ type: "procedure", scope: "room", room: "content", body: "b #beta" }));
    syncVault(db, vault);
    expect(listNotes(db, { type: "procedure" }).map((n) => n.title)).toEqual(["B"]);
    expect(listNotes(db, { tag: "alpha" }).map((n) => n.title)).toEqual(["A"]);
    expect(listNotes(db, { roomFilter: "content" }).map((n) => n.title)).toEqual(["B"]);
    expect(listNotes(db, { limit: 1 })).toHaveLength(1);
  });
});

describe("brain vault links, backlinks, graph", () => {
  it("resolves wikilinks case-insensitively, tracks unresolved + backlinks, graph edges/counts", () => {
    const { db, vault, write } = fixture();
    write("rooms/coding/Note A.md", note({ scope: "room", room: "coding", type: "fact", body: "Links: [[note b]], [[Note B|alias]], [[Note B#Heading]], [[Missing]]." }));
    write("rooms/content/Note B.md", note({ scope: "room", room: "content", type: "procedure", body: "Body of B." }));
    write("Note C.md", note({ type: "correction", body: "See [[Note A]]." }));
    syncVault(db, vault);

    const a = getNote(db, "rooms/coding/Note A.md")!;
    expect(a.outgoing).toEqual([
      { title: "note b", path: "rooms/content/Note B.md" },
      { title: "Note B", path: "rooms/content/Note B.md" },
      { title: "Missing", path: null },
    ]);
    const b = getNote(db, "rooms/content/Note B.md")!;
    expect(b.backlinks).toEqual([{ path: "rooms/coding/Note A.md", title: "Note A" }]);

    const g = getGraph(db);
    expect(g.totals).toEqual({ notes: 3, links: 2 });
    expect(g.edges).toHaveLength(2);
    expect(g.edges).toEqual(expect.arrayContaining([
      { source: "rooms/coding/Note A.md", target: "rooms/content/Note B.md" },
      { source: "Note C.md", target: "rooms/coding/Note A.md" },
    ]));
    expect(g.counts).toEqual({ frontal: 1, parietal: 1, temporal: 0, occipital: 1, cerebellum: 0 });
    expect(g.nodes.find((n) => n.title === "Note B")!.degree).toBe(1);
    expect(g.nodes.find((n) => n.title === "Note A")!.degree).toBe(2);
    expect(g.nodes.find((n) => n.title === "Note C")!.degree).toBe(1);
  });

  it("updates links and backlinks when an external edit changes them", () => {
    const { db, vault, write } = fixture();
    write("A.md", note({ body: "No links yet." }));
    write("B.md", note({ body: "B body." }));
    syncVault(db, vault);
    expect(getGraph(db).totals.links).toBe(0);

    write("A.md", note({ body: "Now links [[B]]." }));
    syncVault(db, vault);
    expect(getGraph(db).totals.links).toBe(1);
    expect(getNote(db, "B.md")!.backlinks).toEqual([{ path: "A.md", title: "A" }]);

    write("A.md", note({ body: "Link removed." }));
    syncVault(db, vault);
    expect(getGraph(db).totals.links).toBe(0);
    expect(getNote(db, "B.md")!.backlinks).toEqual([]);
  });
});
