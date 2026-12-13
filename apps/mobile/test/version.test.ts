import { describe, expect, it } from "vitest";
import { formatVersionLine } from "../src/lib/version-format";

describe("version line", () => {
  it("shows version, build number, and short commit for a store build", () => {
    expect(formatVersionLine("0.1.0", "22", "86bc8418d9cfc8bc9af46e134e606e6143fa705f")).toBe("Sealed 0.1.0 (22) · 86bc841");
  });

  it("shows dev when no commit was baked in", () => {
    expect(formatVersionLine("0.1.0", null, null)).toBe("Sealed 0.1.0 · dev");
    expect(formatVersionLine("0.1.0", undefined, "")).toBe("Sealed 0.1.0 · dev");
  });

  it("falls back to the shipped version when config is missing", () => {
    expect(formatVersionLine(null, "22", "abc1234def")).toBe("Sealed 0.1.0 (22) · abc1234");
  });
});
