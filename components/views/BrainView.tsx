"use client";

import { useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { openSearchPalette, type RoomInfo } from "../shell/types";
import SceneBoundary from "./SceneBoundary";
import BrainGraph from "./BrainGraph";
import MarkdownView from "./MarkdownView";
import {
  formatConfidence,
  plainExcerpt,
  REGIONS,
  regionColor,
  scopeDisplay,
  titleCaseSlug,
  roomDisplay,
  TYPE_OPTIONS,
  relativeTime,
  type BrainDetail,
  type BrainGraphData,
  type BrainNode,
  type BrainSummary,
  type RegionKey,
} from "./brain-ui";

const BrainScene = dynamic(() => import("./BrainScene"), {
  ssr: false,
  loading: () => (
    <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <p style={{ color: "var(--muted)", fontSize: 13 }}>Loading brain…</p>
    </div>
  ),
});

type Mode = "atlas" | "graph" | "notes";
type NoteRequest = { path: string; nonce: number };

const MODE_LABELS: { key: Mode; label: string }[] = [
  { key: "atlas", label: "Atlas" },
  { key: "graph", label: "Graph" },
  { key: "notes", label: "Notes" },
];

function EmptyVaultText({ vaultPath }: { vaultPath?: string }) {
  return (
    <>
      <p className="faint" style={{ fontSize: 11, letterSpacing: ".04em" }}>
        BRAIN VAULT · NO NOTES YET
      </p>
      <h3 style={{ fontSize: 15, margin: "6px 0" }}>No notes yet</h3>
      <p className="muted" style={{ fontSize: 12.5, lineHeight: 1.55 }}>
        Agents file durable learnings here with <code className="mdcode">brain_write</code>. You can also create or edit
        Markdown files in Obsidian — this view updates automatically.
      </p>
      {vaultPath && <code className="vaultpathfull">{vaultPath}</code>}
      <p className="faint" style={{ fontSize: 11, lineHeight: 1.5, marginTop: 8 }}>
        Open this folder in Obsidian to browse the same notes.
      </p>
    </>
  );
}

export default function BrainView({
  noteRequest,
  rooms = [],
}: {
  noteRequest?: NoteRequest | null;
  rooms?: RoomInfo[];
}) {
  const [mode, setMode] = useState<Mode>("atlas");
  const [graph, setGraph] = useState<BrainGraphData | null>(null);
  const [graphError, setGraphError] = useState<string | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);

  const [dimmed, setDimmed] = useState<Set<RegionKey>>(new Set());
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [detail, setDetail] = useState<BrainDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [noteQuery, setNoteQuery] = useState("");
  const [noteType, setNoteType] = useState("");
  const [noteRoom, setNoteRoom] = useState("");
  const [noteTag, setNoteTag] = useState("");
  const [notes, setNotes] = useState<BrainSummary[]>([]);
  const [notesLoading, setNotesLoading] = useState(false);
  const [notesError, setNotesError] = useState<string | null>(null);

  const [editing, setEditing] = useState(false);
  const [editBody, setEditBody] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [reindexing, setReindexing] = useState(false);
  const [reindexError, setReindexError] = useState<string | null>(null);

  // Load graph on mount and whenever an office brain event refreshes data.
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await fetch("/api/brain/graph");
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error ?? `Could not load brain (${res.status})`);
        if (alive) {
          setGraph(data as BrainGraphData);
          setGraphError(null);
        }
      } catch (err) {
        if (alive) setGraphError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      alive = false;
    };
  }, [refreshNonce]);

  // Live updates: any brain.* office event refreshes the vault views.
  useEffect(() => {
    const es = new EventSource("/api/events");
    const onOffice = (ev: Event) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as { type?: string };
        if (typeof data.type === "string" && data.type.startsWith("brain.")) {
          setRefreshNonce((n) => n + 1);
        }
      } catch {
        // ignore malformed/non-JSON SSE payloads
      }
    };
    es.addEventListener("office", onOffice);
    return () => {
      es.removeEventListener("office", onOffice);
      es.close();
    };
  }, []);

  // Deep link / palette note request opens the note panel.
  useEffect(() => {
    if (!noteRequest) return;
    setSelectedPath(noteRequest.path);
    setPanelOpen(true);
    setEditing(false);
    setEditBody("");
    setSaveError(null);
    setDetailError(null);
  }, [noteRequest]);

  // Notes browser fetch (debounced) when in Notes mode or filters change.
  useEffect(() => {
    if (mode !== "notes") return;
    let alive = true;
    setNotesLoading(true);
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams();
        if (noteQuery.trim()) params.set("q", noteQuery.trim());
        if (noteType) params.set("type", noteType);
        if (noteRoom) params.set("room", noteRoom);
        const tag = noteTag.trim().replace(/^#/, "");
        if (tag) params.set("tag", tag);
        params.set("limit", "100");
        const res = await fetch(`/api/brain/notes?${params.toString()}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error ?? `Could not load notes (${res.status})`);
        if (alive) {
          setNotes((data.notes ?? []) as BrainSummary[]);
          setNotesError(null);
        }
      } catch (err) {
        if (alive) setNotesError(err instanceof Error ? err.message : String(err));
      } finally {
        if (alive) setNotesLoading(false);
      }
    }, 140);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [mode, noteQuery, noteType, noteRoom, noteTag, refreshNonce]);

  // Selected note detail fetch.
  useEffect(() => {
    if (!selectedPath) return;
    let alive = true;
    setDetailError(null);
    (async () => {
      try {
        const res = await fetch(`/api/brain/note?path=${encodeURIComponent(selectedPath)}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error ?? `Could not open note (${res.status})`);
        if (alive) setDetail(data as BrainDetail);
      } catch (err) {
        if (!alive) return;
        const msg = err instanceof Error ? err.message : String(err);
        setDetailError(msg);
        if (/not found/i.test(msg)) {
          setSelectedPath((cur) => (cur === selectedPath ? null : cur));
          setPanelOpen(false);
          setEditing(false);
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [selectedPath, refreshNonce]);

  const displayNodes = useMemo(() => {
    if (!graph) return [];
    return [...graph.nodes]
      .sort((a, b) => b.degree - a.degree || b.confidence - a.confidence || a.title.localeCompare(b.title))
      .slice(0, 120);
  }, [graph]);

  const displayEdges = useMemo(() => {
    const shown = new Set(displayNodes.map((n) => n.path));
    return (graph?.edges ?? []).filter((e) => shown.has(e.source) && shown.has(e.target));
  }, [graph, displayNodes]);

  const linkTargets = useMemo(() => {
    const map = new Map<string, string>();
    for (const n of graph?.nodes ?? []) {
      const key = n.title.toLowerCase();
      if (!map.has(key)) map.set(key, n.path);
    }
    return map;
  }, [graph]);

  const roomOptions = useMemo(() => {
    const seen = new Set<string>();
    const out: { slug: string; name: string }[] = [];
    for (const r of rooms) {
      if (seen.has(r.slug)) continue;
      seen.add(r.slug);
      out.push({ slug: r.slug, name: r.name });
    }
    for (const n of graph?.nodes ?? []) {
      if (n.room && !seen.has(n.room)) {
        seen.add(n.room);
        out.push({ slug: n.room, name: titleCaseSlug(n.room) });
      }
    }
    return out;
  }, [rooms, graph]);

  const activeDetail = detail && selectedPath && detail.note.path === selectedPath ? detail : null;
  const selectedNode: BrainNode | undefined = useMemo(
    () => (selectedPath && graph ? graph.nodes.find((n) => n.path === selectedPath) : undefined),
    [graph, selectedPath],
  );

  const toggleRegion = (key: RegionKey) => {
    setDimmed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const chooseNote = (path: string) => {
    if (path !== selectedPath) {
      setEditing(false);
      setSaveError(null);
      setEditBody("");
      setDetailError(null);
    }
    setSelectedPath(path);
  };

  const openNotePanel = (path: string) => {
    chooseNote(path);
    setPanelOpen(true);
  };

  const closePanel = () => {
    setPanelOpen(false);
    setEditing(false);
    setSaveError(null);
  };

  const startEdit = () => {
    if (!activeDetail) return;
    setEditBody(activeDetail.note.body);
    setSaveError(null);
    setEditing(true);
  };

  const cancelEdit = () => {
    setEditing(false);
    setEditBody("");
    setSaveError(null);
  };

  const saveEdit = async () => {
    if (!selectedPath || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await fetch(`/api/brain/note?path=${encodeURIComponent(selectedPath)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ body: editBody }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `Save failed (${res.status})`);
      setDetail(data as BrainDetail);
      setEditing(false);
      setEditBody("");
      setRefreshNonce((n) => n + 1);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const runReindex = async () => {
    if (reindexing) return;
    setReindexing(true);
    setReindexError(null);
    try {
      const res = await fetch("/api/brain/reindex", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `Reindex failed (${res.status})`);
      setRefreshNonce((n) => n + 1);
    } catch (err) {
      setReindexError(err instanceof Error ? err.message : String(err));
    } finally {
      setReindexing(false);
    }
  };

  const handleTagClick = (tag: string) => {
    setNoteQuery("");
    setNoteType("");
    setNoteRoom("");
    setNoteTag(tag);
    setMode("notes");
    setPanelOpen(false);
    setEditing(false);
    setSaveError(null);
  };

  const clearFilters = () => {
    setNoteQuery("");
    setNoteType("");
    setNoteRoom("");
    setNoteTag("");
  };

  const vaultPath = graph?.vaultPath ?? "";
  const vaultIsEmpty = Boolean(graph && graph.totals.notes === 0);

  const peekNote = activeDetail?.note;
  const peekType = peekNote?.type ?? selectedNode?.type ?? "fact";
  const peekTitle =
    peekNote?.title ?? selectedNode?.title ?? (selectedPath ? selectedPath.split("/").pop()?.replace(/\.md$/i, "") ?? "Note" : "Note");
  const peekConfidence = peekNote?.confidence ?? selectedNode?.confidence ?? 0.5;
  const peekScope = peekNote
    ? scopeDisplay(peekNote.scope, peekNote.room, peekNote.agent, rooms)
    : selectedNode
      ? scopeDisplay(selectedNode.scope, selectedNode.room, selectedNode.agent, rooms)
      : "";
  const peekBody = peekNote
    ? plainExcerpt(peekNote.body, 210)
    : detailError
      ? detailError
      : "Loading note…";
  const peekTags = peekNote?.tags ?? selectedNode?.tags ?? [];
  const peekAgent = peekNote?.agent ?? selectedNode?.agent ?? null;
  const peekRoom = peekNote?.room ?? selectedNode?.room ?? null;
  const peekTask = peekNote?.sourceTask ?? selectedNode?.sourceTask ?? null;
  const peekPath = peekNote?.path ?? selectedNode?.path ?? selectedPath;

  return (
    <div style={{ position: "absolute", inset: 0 }}>
      {mode === "atlas" && (
        <div className="brainwrap">
          <SceneBoundary label="brain">
            <BrainScene
              nodes={displayNodes}
              edges={displayEdges}
              dimmed={dimmed}
              selectedPath={selectedPath}
              onSelect={chooseNote}
              onOpenNote={openNotePanel}
            />
          </SceneBoundary>
        </div>
      )}

      {mode === "graph" && (
        <div className="brainwrap">
          <BrainGraph
            nodes={displayNodes}
            edges={displayEdges}
            dimmed={dimmed}
            selectedPath={selectedPath}
            onSelect={chooseNote}
            onOpenNote={openNotePanel}
          />
        </div>
      )}

      {mode === "notes" && (
        <div className={`brainnotes${panelOpen ? " panel-open" : ""}`}>
          <div className="notesbar card">
            <div className="notes-search">
              <svg className="ic" viewBox="0 0 24 24">
                <circle cx="11" cy="11" r="7" />
                <path d="m21 21-4.3-4.3" />
              </svg>
              <input
                aria-label="Search notes"
                placeholder="Search notes…"
                value={noteQuery}
                onChange={(e) => setNoteQuery(e.target.value)}
              />
            </div>
            <select aria-label="Filter by type" value={noteType} onChange={(e) => setNoteType(e.target.value)}>
              {TYPE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            <select aria-label="Filter by room" value={noteRoom} onChange={(e) => setNoteRoom(e.target.value)}>
              <option value="">All rooms</option>
              {roomOptions.map((r) => (
                <option key={r.slug} value={r.slug}>
                  {r.name}
                </option>
              ))}
            </select>
            <input
              aria-label="Filter by tag"
              className="tagfilter"
              placeholder="tag"
              value={noteTag}
              onChange={(e) => setNoteTag(e.target.value)}
            />
            <span className="faint notescount">
              {notesLoading ? "Loading…" : `${notes.length} note${notes.length === 1 ? "" : "s"}`}
            </span>
            <button type="button" className="btn-ghost sm" onClick={() => void runReindex()} disabled={reindexing}>
              {reindexing ? "Reindexing…" : "Reindex vault"}
            </button>
          </div>

          {(notesError ?? reindexError) && (
            <div className="brainerr notesalert card" role="alert">
              {notesError ?? reindexError}
            </div>
          )}

          <div className="noteslist">
            {notesLoading && notes.length === 0 ? (
              <div className="notesempty card faint">Loading notes…</div>
            ) : vaultIsEmpty ? (
              <div className="notesempty card">
                <EmptyVaultText vaultPath={vaultPath} />
              </div>
            ) : notes.length === 0 ? (
              <div className="notesempty card">
                <p className="muted" style={{ fontSize: 13 }}>
                  No notes match these filters.
                </p>
                <button type="button" className="btn-ghost sm" style={{ marginTop: 10 }} onClick={clearFilters}>
                  Clear filters
                </button>
              </div>
            ) : (
              notes.map((n) => (
                <button
                  key={n.path}
                  type="button"
                  className={`notecard${selectedPath === n.path ? " sel" : ""}`}
                  onClick={() => openNotePanel(n.path)}
                >
                  <span className="notehead">
                    <span className="dot" style={{ background: regionColor(n.type) }} />
                    <span className="notetitle">{n.title}</span>
                    <span className="chip noteconf">
                      {n.type} · {formatConfidence(n.confidence)}
                    </span>
                  </span>
                  <span className="notemeta faint">
                    {scopeDisplay(n.scope, n.room, n.agent, rooms)}
                    {n.updatedAt ? ` · ${relativeTime(n.updatedAt)}` : ""}
                  </span>
                  {n.excerpt && <span className="noteexcerpt muted">{n.excerpt}</span>}
                  {n.tags.length > 0 && (
                    <span className="notetags">
                      {n.tags.map((tag) => (
                        <span key={tag} className="chip">
                          #{tag}
                        </span>
                      ))}
                    </span>
                  )}
                </button>
              ))
            )}
          </div>
        </div>
      )}

      <div className="topbar">
        <div className="seg crumb" role="tablist" aria-label="Brain view mode">
          {MODE_LABELS.map((m) => (
            <button
              key={m.key}
              type="button"
              role="tab"
              aria-selected={mode === m.key}
              className={mode === m.key ? "on" : ""}
              onClick={() => setMode(m.key)}
            >
              {m.label}
            </button>
          ))}
        </div>
      </div>
      <div className="topright">
        <button className="iconbtn" onClick={openSearchPalette} title="Search (Ctrl+K)" aria-label="Search">
          <svg className="ic" viewBox="0 0 24 24">
            <circle cx="11" cy="11" r="7" />
            <path d="m21 21-4.3-4.3" />
          </svg>
        </button>
        <span className="kbd">⌘K</span>
      </div>

      {mode !== "notes" && (
        <aside className="regionpanel card" aria-label="Brain regions">
          <h5>Regions</h5>
          {REGIONS.map((r) => (
            <button
              key={r.key}
              type="button"
              className={`regionrow${dimmed.has(r.key) ? " dimmed" : ""}`}
              onClick={() => toggleRegion(r.key)}
              aria-pressed={dimmed.has(r.key)}
              title="Click to dim this region"
            >
              <span className="dot" style={{ background: r.color }} />
              {r.label}
              <span className="num faint">{graph?.counts[r.key] ?? 0}</span>
            </button>
          ))}
          <p className="faint" style={{ fontSize: 11, lineHeight: 1.5, marginTop: 8 }}>
            Click a region to dim its lobe. Hub labels always show; others on hover.
          </p>
        </aside>
      )}

      {mode !== "notes" && graph && vaultIsEmpty && !graphError && (
        <aside className="notepeek card" aria-label="Empty vault">
          <EmptyVaultText vaultPath={vaultPath} />
        </aside>
      )}

      {mode !== "notes" && graph && !vaultIsEmpty && selectedPath && (
        <aside className="notepeek card" aria-label="Selected note preview">
          <p className="faint" style={{ fontSize: 11 }}>
            NOTE · {peekType} · {peekScope} · confidence {formatConfidence(peekConfidence)}
          </p>
          <h3 style={{ fontSize: 15, margin: "6px 0" }}>{peekTitle}</h3>
          <p className="muted" style={{ fontSize: 12.5, lineHeight: 1.55 }}>
            {peekBody}
          </p>
          {peekTags.length > 0 && (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 10 }}>
              {peekTags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  className="chip tagchip"
                  onClick={() => handleTagClick(tag)}
                  title={`Filter notes by #${tag}`}
                >
                  #{tag}
                </button>
              ))}
            </div>
          )}
          <p className="faint" style={{ fontSize: 11, marginTop: 12 }}>
            Filed by {peekAgent ?? "Unknown"}
            {peekRoom ? ` · ${roomDisplay(peekRoom, rooms)}` : ""}
            {peekTask ? ` · source task ${peekTask}` : ""}
          </p>
          {peekPath && (
            <button
              type="button"
              className="btn-white"
              style={{ marginTop: 12, padding: "6px 14px", fontSize: 12.5 }}
              onClick={() => openNotePanel(peekPath)}
            >
              Open note
            </button>
          )}
        </aside>
      )}

      {mode !== "notes" && graph && (
        <div className="officestats num brainstats">
          <div>
            {graph.totals.notes} note{graph.totals.notes === 1 ? "" : "s"} · {graph.totals.links} link
            {graph.totals.links === 1 ? "" : "s"}
          </div>
          <div className="faint vaultpath" title={vaultPath}>
            {vaultPath}
          </div>
          <button
            type="button"
            className="btn-ghost sm"
            onClick={() => void runReindex()}
            disabled={reindexing}
          >
            {reindexing ? "Reindexing…" : "Reindex vault"}
          </button>
          {reindexError && (
            <div className="reindexerr" role="alert">
              {reindexError}
            </div>
          )}
        </div>
      )}

      {!graph && !graphError && (
        <div className="brainloading faint">{mode === "notes" ? "Loading brain…" : "Loading brain data…"}</div>
      )}
      {graphError && !graph && (
        <div className="braincenter card" role="alert">
          <p style={{ fontSize: 14, fontWeight: 600 }}>Could not load the Brain</p>
          <p className="muted" style={{ fontSize: 12.5, marginTop: 6 }}>
            {graphError}
          </p>
          <button
            type="button"
            className="btn-ghost"
            style={{ marginTop: 12 }}
            onClick={() => setRefreshNonce((n) => n + 1)}
          >
            Retry
          </button>
        </div>
      )}
      {graphError && graph && (
        <div className="brainerr floating" role="alert">
          {graphError}{" "}
          <button type="button" className="btn-ghost sm" onClick={() => setRefreshNonce((n) => n + 1)}>
            Retry
          </button>
        </div>
      )}

      {panelOpen && selectedPath && (
        <aside className="notepanel card" role="dialog" aria-label="Note">
          {!activeDetail ? (
            <>
              <div className="nphead">
                <div>
                  <p className="faint npmeta">NOTE</p>
                  <h2 className="nptitle">{peekTitle}</h2>
                </div>
                <button type="button" className="iconbtn" onClick={closePanel} title="Close note" aria-label="Close note">
                  <svg className="ic" viewBox="0 0 24 24">
                    <path d="M18 6 6 18M6 6l12 12" />
                  </svg>
                </button>
              </div>
              <div className="npbody">
                {detailError ? (
                  <p className="nperr" role="alert">
                    {detailError}
                  </p>
                ) : (
                  <p className="muted" style={{ fontSize: 12.5 }}>
                    Loading note…
                  </p>
                )}
              </div>
            </>
          ) : (
            <>
              <div className="nphead">
                <div>
                  <p className="faint npmeta">
                    NOTE · {activeDetail.note.type} ·{" "}
                    {scopeDisplay(activeDetail.note.scope, activeDetail.note.room, activeDetail.note.agent, rooms)} ·
                    confidence {formatConfidence(activeDetail.note.confidence)}
                  </p>
                  <h2 className="nptitle">{activeDetail.note.title}</h2>
                </div>
                <button type="button" className="iconbtn" onClick={closePanel} title="Close note" aria-label="Close note">
                  <svg className="ic" viewBox="0 0 24 24">
                    <path d="M18 6 6 18M6 6l12 12" />
                  </svg>
                </button>
              </div>
              <div className="npbody">
                <p className="faint nppath">{activeDetail.note.path}</p>
                {activeDetail.note.tags.length > 0 && (
                  <div className="notetags" style={{ marginTop: 8 }}>
                    {activeDetail.note.tags.map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        className="chip tagchip"
                        onClick={() => handleTagClick(tag)}
                        title={`Filter notes by #${tag}`}
                      >
                        #{tag}
                      </button>
                    ))}
                  </div>
                )}
                {detailError && (
                  <p className="nperr" role="alert">
                    {detailError}
                  </p>
                )}
                {editing ? (
                  <div className="npeditor">
                    <label htmlFor="note-edit-body" className="faint" style={{ fontSize: 11 }}>
                      Note body (frontmatter is preserved verbatim)
                    </label>
                    <textarea
                      id="note-edit-body"
                      className="noteedit"
                      value={editBody}
                      onChange={(e) => setEditBody(e.target.value)}
                      spellCheck={false}
                    />
                    {saveError && (
                      <p className="nperr" role="alert">
                        {saveError}
                      </p>
                    )}
                  </div>
                ) : (
                  <MarkdownView
                    body={activeDetail.note.body}
                    linkTargets={linkTargets}
                    onOpenNote={openNotePanel}
                    onTag={handleTagClick}
                  />
                )}

                {!editing && (
                  <div className="nprelations">
                    {activeDetail.outgoing.length > 0 && (
                      <div className="npsec">
                        <h5>Links</h5>
                        <div className="npchips">
                          {activeDetail.outgoing.map((o, idx) =>
                            o.path ? (
                              <button
                                key={`${o.title}-${idx}`}
                                type="button"
                                className="chip tagchip"
                                onClick={() => openNotePanel(o.path!)}
                              >
                                [[{o.title}]]
                              </button>
                            ) : (
                              <span key={`${o.title}-${idx}`} className="chip unresolved" title="Unresolved wikilink">
                                [[{o.title}]]
                              </span>
                            ),
                          )}
                        </div>
                      </div>
                    )}
                    {activeDetail.backlinks.length > 0 && (
                      <div className="npsec">
                        <h5>Backlinks</h5>
                        <div className="npchips">
                          {activeDetail.backlinks.map((b) => (
                            <button
                              key={b.path}
                              type="button"
                              className="chip tagchip"
                              onClick={() => openNotePanel(b.path)}
                            >
                              {b.title}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                    {activeDetail.note.sourceTask && (
                      <div className="npsec">
                        <h5>Source task</h5>
                        <p className="muted npfiled">{activeDetail.note.sourceTask}</p>
                      </div>
                    )}
                  </div>
                )}
              </div>
              <div className="npfoot">
                {editing ? (
                  <>
                    <button type="button" className="btn-white" onClick={() => void saveEdit()} disabled={saving}>
                      {saving ? "Saving…" : "Save"}
                    </button>
                    <button type="button" className="btn-ghost" onClick={cancelEdit} disabled={saving}>
                      Cancel
                    </button>
                  </>
                ) : (
                  <>
                    <button type="button" className="btn-white" onClick={startEdit}>
                      Edit
                    </button>
                    <button type="button" className="btn-ghost" onClick={closePanel}>
                      Close
                    </button>
                  </>
                )}
              </div>
            </>
          )}
        </aside>
      )}
    </div>
  );
}
