import { describe, expect, it } from "vitest";
import { formatClock, formatCost, formatDateTime, formatTokens, timeAgo } from "../components/shell/format";

describe("formatTokens", () => {
  it("formats small, thousands, and millions", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(1500)).toBe("1.5k");
    expect(formatTokens(12_345)).toBe("12k");
    expect(formatTokens(2_450_000)).toBe("2.5M");
  });

  it("clamps invalid and negative input", () => {
    expect(formatTokens(null)).toBe("0");
    expect(formatTokens(Number.NaN)).toBe("0");
    expect(formatTokens(-50)).toBe("0");
  });
});

describe("formatCost", () => {
  it("keeps tiny costs readable", () => {
    expect(formatCost(0)).toBe("$0.00");
    expect(formatCost(0.0042)).toBe("$0.0042");
    expect(formatCost(12.345)).toBe("$12.35");
    expect(formatCost(undefined)).toBe("$0.00");
  });
});

describe("time helpers", () => {
  it("returns empty strings for invalid timestamps", () => {
    expect(formatClock(null)).toBe("");
    expect(formatClock("not-a-date")).toBe("");
    expect(formatDateTime(undefined)).toBe("");
    expect(timeAgo("not-a-date")).toBe("");
  });

  it("formats recent times", () => {
    const now = new Date();
    expect(timeAgo(now.toISOString())).toBe("just now");
    const twoHoursAgo = new Date(now.getTime() - 2 * 3600_000).toISOString();
    expect(timeAgo(twoHoursAgo)).toBe("2h ago");
    const threeDaysAgo = new Date(now.getTime() - 3 * 86_400_000).toISOString();
    expect(timeAgo(threeDaysAgo)).toBe("3d ago");
  });
});
