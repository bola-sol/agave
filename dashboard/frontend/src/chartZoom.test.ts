import { describe, expect, it } from "vitest";
import { covers, frameOf, indexAt, lengthOf, lengthText, moved, placeOf, slotStarts, timeOf, wheelFactor, within, zoomed } from "./chartZoom";

/** Four slots, the second twice as long. */
const slots = [0, 200, 600, 800, 1_000];

describe("the axis", () => {
  it("spaces slots evenly whatever they took, and finds the moment again", () => {
    expect([0, 100, 200, 400, 600, 1_000].map((time) => placeOf(slots, time))).toEqual([0, 0.125, 0.25, 0.375, 0.5, 1]);
    for (const time of [0, 90, 200, 599, 730, 999]) expect(timeOf(slots, placeOf(slots, time))).toBeCloseTo(time, 6);
  });

  it("goes on past its ends at the pace there", () => {
    expect(placeOf(slots, -200)).toBe(-0.25);
    expect(placeOf(slots, 1_100)).toBe(1.125);
    expect(timeOf(slots, 1.125)).toBe(1_100);
  });

  it("is time itself where there is one cell", () => {
    expect(placeOf([1_000, 3_000], 1_500)).toBe(0.25);
    expect(timeOf([1_000, 3_000], 0.25)).toBe(1_500);
  });

  it("finds the cell holding a moment, and none outside", () => {
    expect([-1, 0, 199, 200, 999, 1_000].map((time) => indexAt(slots, time))).toEqual([null, 0, 0, 1, 3, null]);
  });
});

describe("slotStarts", () => {
  it("stands slots without a clock evenly between their neighbours", () => {
    expect(slotStarts([0, null, null, 600, 800])).toEqual([0, 200, 400, 600, 800, 1_000]);
  });

  it("carries the pace past the clocks at either end", () => {
    expect(slotStarts([null, 400, 600, null])).toEqual([200, 400, 600, 800, 1_000]);
  });

  it("passes over a clock later than the next slot's, as of one repaired late", () => {
    expect(slotStarts([0, 9_000, 400, 600])).toEqual([0, 200, 400, 600, 800]);
  });

  it("makes do with one clock, and gives up with none", () => {
    expect(slotStarts([null, 1_000])).toEqual([800, 1_000, 1_200]);
    expect(slotStarts([null, null])).toBeNull();
  });
});

describe("a view", () => {
  const bounds = { from: 0, to: 10_000 };

  it("keeps the moment under the pointer where it is", () => {
    const view = zoomed({ from: 2_000, to: 6_000 }, 0.5, 3_000, bounds, 100);
    expect(view).toEqual({ from: 2_500, to: 4_500 });
  });

  it("stops at the closest zoom and, going out, ends as the whole window", () => {
    expect(lengthOf(zoomed({ from: 0, to: 1_000 }, 0.01, 500, bounds, 400) ?? bounds)).toBe(400);
    expect(zoomed({ from: 2_000, to: 9_000 }, 2, 3_000, bounds, 400)).toBeNull();
  });

  it("is moved to stay in the window, not cut", () => {
    expect(moved({ from: 1_000, to: 3_000 }, -5_000, bounds)).toEqual({ from: 0, to: 2_000 });
    expect(moved({ from: 7_000, to: 9_000 }, 5_000, bounds)).toEqual({ from: 8_000, to: 10_000 });
    expect(within({ from: -5_000, to: 50_000 }, bounds)).toEqual(bounds);
  });

  it("is drawn from an answer that spans two thirds of it", () => {
    expect(covers({ from: 0, to: 2_000 }, { from: 0, to: 3_000 })).toBe(true);
    expect(covers({ from: 0, to: 1_900 }, { from: 0, to: 3_000 })).toBe(false);
    expect(covers({ from: 5_000, to: 9_000 }, { from: 0, to: 3_000 })).toBe(false);
  });
});

describe("frameOf", () => {
  it("shows a part of the axis over the whole chart", () => {
    const frame = frameOf(slots, { from: 200, to: 800 });
    expect([200, 600, 800].map(frame.shareOf)).toEqual([0, 0.5, 1]);
    expect(frame.timeOf(0.5)).toBe(600);
    expect(frame.transform(1_000)).toBe("matrix(2 0 0 1 -500 0)");
  });
});

describe("the wheel", () => {
  it("undoes what it did when turned back, and takes no one turn too far", () => {
    expect(wheelFactor(-100) * wheelFactor(100)).toBeCloseTo(1, 10);
    expect(wheelFactor(-100)).toBeLessThan(1);
    expect(wheelFactor(9_999)).toBe(wheelFactor(300));
  });
});

describe("lengthText", () => {
  it("counts seconds, then minutes, then hours", () => {
    expect([13_600, 119_000, 372_000, 9_000_000].map(lengthText)).toEqual(["14 s", "119 s", "6.2 min", "2.5 h"]);
  });
});
