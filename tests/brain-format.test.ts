import { describe, it, expect } from "vitest";
import {
  extractTags,
  extractWikilinks,
  isSafeVaultPath,
  normalizeScope,
  normalizeType,
  normalizeVaultPath,
  noteRegion,
  parseFrontmatter,
  replaceNoteBody,
  sanitizeNoteFilename,
  serializeFrontmatter,
  splitFrontmatterRaw,
  titleFromContent,
  vaultRelativePath,
} from "../lib/brain/format";

describe("brain format: frontmatter", () => {
  it("parses frontmatter and body; no frontmatter leaves body untouched", () => {
    const src = "---\ntype: fact\nscope: room\nroom: coding\nconfidence: 0.92\ntags: [auth, testing]\n---\n\nBody text here.\n";
    const { frontmatter, body } = parseFrontmatter(src);
    expect(frontmatter).toMatchObject({
      type: "fact",
      scope: "room",
      room: "coding",
      confidence: "0.92",
      tags: ["auth", "testing"],
    });
    expect(body).toBe("Body text here.\n");

    const plain = parseFrontmatter("Just a note\nwith two lines");
    expect(plain.frontmatter).toEqual({});
    expect(plain.body).toBe("Just a note\nwith two lines");
  });

  it("handles CRLF, quoted values, block-list tags and garbage lines", () => {
    const src = "---\r\ntype: \"procedure\"\r\ntags:\r\n  - deploy\r\n  - ops\r\nnot a key value line\r\nconfidence: 0.8\r\n---\r\nBody\r\n";
    const { frontmatter, body } = parseFrontmatter(src);
    expect(frontmatter.type).toBe("procedure");
    expect(frontmatter.tags).toEqual(["deploy", "ops"]);
    expect(frontmatter.confidence).toBe("0.8");
    expect(body).toBe("Body\r\n".replace(/\r\n/g, "\n"));
  });

  it("unclosed frontmatter is treated as plain body", () => {
    const src = "---\ntype: [broken\nstill body";
    const p = parseFrontmatter(src);
    expect(p.frontmatter).toEqual({});
    expect(p.body).toBe(src);
  });

  it("serializes in insertion order, skips null/undefined, round-trips", () => {
    const block = serializeFrontmatter({
      type: "fact",
      scope: "global",
      room: null,
      confidence: 0.7,
      tags: ["a", "b"],
      created: "2026-12-15T00:00:00.000Z",
    });
    expect(block.startsWith("---\n")).toBe(true);
    expect(block.endsWith("\n---\n")).toBe(true);
    expect(block).not.toContain("room:");
    expect(block).toContain("confidence: 0.7");
    expect(block).toContain("tags: [a, b]");
    const parsed = parseFrontmatter(block + "\nHello");
    expect(parsed.frontmatter.type).toBe("fact");
    expect(parsed.frontmatter.confidence).toBe("0.7");
    expect(parsed.frontmatter.tags).toEqual(["a", "b"]);
    expect(parsed.body).toBe("Hello");
  });

  it("splitFrontmatterRaw + replaceNoteBody preserve the raw block verbatim", () => {
    const raw = "---\r\ntype: fact\r\nx-unknown: keep: me\r\n---\r\n";
    const { raw: gotRaw, body } = splitFrontmatterRaw(raw + "\r\nold body\r\n");
    expect(gotRaw).toBe(raw);
    expect(body.trim()).toBe("old body");

    const out = replaceNoteBody(raw + "\r\nold body\r\n", "new body");
    expect(out.startsWith(raw)).toBe(true);
    expect(out).toContain("x-unknown: keep: me");
    expect(out).toContain("new body");
    expect(out).not.toContain("old body");

    const plain = replaceNoteBody("plain old", "plain new");
    expect(plain).toBe("plain new\n");
  });
});

describe("brain format: links, tags, titles", () => {
  it("extracts unique wikilinks, strips alias/heading, ignores fenced code", () => {
    const body = [
      "See [[Note B|the B note]] and [[Target#Heading]].",
      "```md",
      "[[Not A Link]]",
      "```",
      "Then [[Target]] and [[Note B]]. [[ ]] ignored?",
    ].join("\n");
    expect(extractWikilinks(body)).toEqual(["Note B", "Target"]);
  });

  it("extracts inline tags and frontmatter tags, case-folded, skipping code fences", () => {
    const body = "# Heading\nSome #Auth and #testing stuff.\n```\n#notatag\n```\n#auth #weekly-notes (see #other)";
    expect(extractTags(body, ["#Front", "fm2"])).toEqual([
      "auth",
      "testing",
      "weekly-notes",
      "other",
      "front",
      "fm2",
    ]);
  });

  it("derives title from the first meaningful content line and truncates", () => {
    expect(titleFromContent("# Deploy checklist\n\nRun steps")).toBe("Deploy checklist");
    expect(titleFromContent("\n\n- item one\n- item two")).toBe("item one");
    expect(titleFromContent("**Bold** title with `code`")).toBe("Bold title with code");
    expect(titleFromContent("> quoted opening")).toBe("quoted opening");
    expect(titleFromContent("   \n  ")).toBe("Untitled note");
    expect(titleFromContent("x".repeat(200)).length).toBe(80);
  });

  it("sanitizes note filenames for Windows and reserved device names", () => {
    expect(sanitizeNoteFilename("Deploy: checklist?")).toBe("Deploy checklist");
    expect(sanitizeNoteFilename("a/b\\c*d|e<f>g\"h")).toBe("a b c d e f g h");
    expect(sanitizeNoteFilename(".hidden")).toBe("hidden");
    expect(sanitizeNoteFilename("trailing. ")).toBe("trailing");
    expect(sanitizeNoteFilename("CON")).toBe("CON_");
    expect(sanitizeNoteFilename("aux")).toBe("aux_");
    expect(sanitizeNoteFilename("   ")).toBe("Untitled note");
    expect(sanitizeNoteFilename("word ".repeat(40)).length).toBeLessThanOrEqual(80);
  });

  it("normalizes types/scopes and maps regions", () => {
    expect(normalizeType("Procedure")).toBe("procedure");
    expect(normalizeType("weird")).toBe("fact");
    expect(normalizeScope("ROOM")).toBe("room");
    expect(normalizeScope("bogus")).toBe("global");
    expect(noteRegion("fact")).toBe("frontal");
    expect(noteRegion("procedure")).toBe("parietal");
    expect(noteRegion("preference")).toBe("temporal");
    expect(noteRegion("correction")).toBe("occipital");
    expect(noteRegion("map")).toBe("cerebellum");
  });
});

describe("brain format: paths", () => {
  it("normalizes separators and builds scope folders", () => {
    expect(normalizeVaultPath("rooms\\coding\\A.md")).toBe("rooms/coding/A.md");
    expect(normalizeVaultPath("./global/A.md")).toBe("global/A.md");
    expect(vaultRelativePath("global", {}, "Deploy checklist")).toBe("global/Deploy checklist.md");
    expect(vaultRelativePath("room", { room: "coding" }, "Deploy checklist")).toBe("rooms/coding/Deploy checklist.md");
    expect(vaultRelativePath("agent", { agent: "Dev" }, "My note")).toBe("agents/Dev/My note.md");
    expect(() => vaultRelativePath("room", {}, "x")).toThrow(/room/);
    expect(() => vaultRelativePath("agent", {}, "x")).toThrow(/agent/);
  });

  it("rejects escapes, absolute paths, dot dirs and non-markdown", () => {
    expect(isSafeVaultPath("rooms/coding/My Note.md")).toBe(true);
    expect(isSafeVaultPath("rooms\\coding\\My Note.md")).toBe(true);
    expect(isSafeVaultPath("Maps/Index.MD")).toBe(true);
    expect(isSafeVaultPath("../evil.md")).toBe(false);
    expect(isSafeVaultPath("rooms/../../evil.md")).toBe(false);
    expect(isSafeVaultPath("/abs/path.md")).toBe(false);
    expect(isSafeVaultPath("C:/Windows/evil.md")).toBe(false);
    expect(isSafeVaultPath("C:\\Windows\\evil.md")).toBe(false);
    expect(isSafeVaultPath("rooms/./x.md")).toBe(false);
    expect(isSafeVaultPath(".obsidian/x.md")).toBe(false);
    expect(isSafeVaultPath("rooms//x.md")).toBe(false);
    expect(isSafeVaultPath("note.txt")).toBe(false);
    expect(isSafeVaultPath("")).toBe(false);
  });
});
