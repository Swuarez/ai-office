import { describe, expect, it } from "vitest";
import {
  formatConfidence,
  mulberry32,
  plainExcerpt,
  regionColor,
  regionOfType,
  relativeTime,
  roomDisplay,
  scopeDisplay,
  stableHash,
  stripRelatedTail,
  titleCaseSlug,
} from "../components/views/brain-ui";

describe("brain region helpers", () => {
  it("maps note types to brain regions", () => {
    expect(regionOfType("fact")).toBe("frontal");
    expect(regionOfType("PROCEDURE")).toBe("parietal");
    expect(regionOfType("map")).toBe("cerebellum");
    expect(regionOfType("unknown")).toBe("frontal");
    expect(regionColor("correction")).toBe("#b18cff");
  });

  it("formats confidence and scope labels", () => {
    expect(formatConfidence(0.8)).toBe("0.8");
    expect(formatConfidence(1.005)).toBe("1");
    expect(formatConfidence(Number.NaN)).toBe("—");
    expect(titleCaseSlug("deep-work")).toBe("Deep Work");
    const rooms = [{ slug: "coding", name: "Coding" }];
    expect(roomDisplay("coding", rooms)).toBe("Coding");
    expect(roomDisplay(null, rooms)).toBe("Global");
    expect(scopeDisplay("agent", null, "Dev", rooms)).toBe("Dev · agent");
    expect(scopeDisplay("room", "coding", null, rooms)).toBe("Coding");
    expect(scopeDisplay("global", null, null, rooms)).toBe("Global");
  });
});

describe("note body helpers", () => {
  it("strips generated related tails and builds excerpts", () => {
    const body = "A useful fact.\n\nRelated: [[Other]]\nRelated: [[Third]]";
    expect(stripRelatedTail(body)).toBe("A useful fact.");
    expect(plainExcerpt(body, 10)).toBe("A useful…");
    expect(plainExcerpt("short body")).toBe("short body");
  });

  it("seeds stable hashes and deterministic random sequences", () => {
    expect(stableHash("coding")).toBe(stableHash("coding"));
    expect(stableHash("coding")).not.toBe(stableHash("content"));
    const a = mulberry32(42);
    const b = mulberry32(42);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });

  it("formats relative timestamps", () => {
    expect(relativeTime(new Date().toISOString())).toBe("just now");
    expect(relativeTime(new Date(Date.now() - 2 * 86_400_000).toISOString())).toBe("2d ago");
    expect(relativeTime("bad")).toBe("");
  });
});
