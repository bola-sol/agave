import { describe, expect, it } from "vitest";
import { bars, blocks, ceiling, figure, paths } from "./chart";

describe("figure", () => {
  it("keeps about three figures at any size", () => {
    expect(figure(2554.4)).toBe("2,554");
    expect(figure(13.94)).toBe("13.9");
    expect(figure(6.716)).toBe("6.72");
    expect(figure(0.01234)).toBe("0.012");
    expect(figure(0)).toBe("0");
  });
});

describe("ceiling", () => {
  it("is the next round figure at or above the highest reading", () => {
    expect(ceiling(2425)).toBe(2500);
    expect(ceiling(4035)).toBe(5000);
    expect(ceiling(13.9)).toBe(20);
    expect(ceiling(0.42)).toBe(0.5);
    expect(ceiling(100)).toBe(100);
    expect(ceiling(0)).toBe(1);
  });
});

describe("paths", () => {
  it("draws one line and a closed area through a run of readings", () => {
    expect(paths([0, 50, 100], 100, 200, 100)).toEqual({
      line: "M0.0,100.0L100.0,50.0L200.0,0.0",
      area: "M0.0,100L0.0,100.0L100.0,50.0L200.0,0.0L200.0,100Z",
    });
  });

  it("puts each reading where it is told to", () => {
    expect(paths([0, 100], 100, 200, 100, (index) => 0.25 + index / 4).line).toBe("M50.0,100.0L100.0,0.0");
  });

  it("breaks both where a span has no reading", () => {
    const { line, area } = paths([50, 50, null, 100, 100], 100, 400, 100);
    expect(line).toBe("M0.0,50.0L100.0,50.0M300.0,0.0L400.0,0.0");
    expect(area).toBe("M0.0,100L0.0,50.0L100.0,50.0L100.0,100ZM300.0,100L300.0,0.0L400.0,0.0L400.0,100Z");
  });

  it("gives a reading alone between gaps a line of its own", () => {
    expect(paths([null, 50, null], 100, 200, 100).line).toBe("M100.0,50.0L100.0,50.0");
    expect(paths([50], 100, 200, 100).line).toBe("M0.0,50.0L0.0,50.0");
  });

  it("is empty with no readings", () => {
    expect(paths([null, null], 100, 200, 100)).toEqual({ line: "", area: "" });
  });
});

describe("bars", () => {
  it("stands one in the middle of each step with something to show", () => {
    expect(bars([4, 0, null, 8], 8, 400, 80)).toBe("M50.0,80V40.0M350.0,80V0.0");
    expect(bars([0, null], 1, 400, 80)).toBe("");
  });
});

describe("blocks", () => {
  it("stands one in each cell with something to show, held to the top", () => {
    expect(blocks([50, 0, null, 900], 100, 400, 80)).toBe("M9.00,80V40.0h82.00V80ZM309.00,80V0.0h82.00V80Z");
  });
});
