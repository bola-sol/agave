import { describe, expect, it } from "vitest";
import { barIndex, nearestIndex, nearestPoint, stepIndex } from "./askPick";

describe("nearestIndex", () => {
  it("picks the point under a fraction, or the nearest with a reading", () => {
    const values = [1, 2, null, null, 5];
    expect(nearestIndex(0, values)).toBe(0);
    expect(nearestIndex(1, values)).toBe(4);
    expect(nearestIndex(0.25, values)).toBe(1);
    expect(nearestIndex(0.5, values)).toBe(1);
    expect(nearestIndex(0.7, values)).toBe(4);
    expect(nearestIndex(-0.1, values)).toBeNull();
    expect(nearestIndex(1.1, values)).toBeNull();
    expect(nearestIndex(0.5, [null, null])).toBeNull();
    expect(nearestIndex(0.5, [])).toBeNull();
  });
});

describe("barIndex", () => {
  it("picks the bar under a fraction", () => {
    expect(barIndex(0, 4)).toBe(0);
    expect(barIndex(0.49, 4)).toBe(1);
    expect(barIndex(1, 4)).toBe(3);
    expect(barIndex(-0.05, 4)).toBeNull();
    expect(barIndex(1.05, 4)).toBeNull();
    expect(barIndex(0.5, 0)).toBeNull();
  });
});

describe("nearestPoint", () => {
  const size = { width: 600, height: 150 };
  it("picks the nearest point by distance on screen", () => {
    const points = [
      { x: 0.1, y: 0.5 },
      { x: 0.5, y: 0.5 },
      { x: 0.52, y: 0.1 },
    ];
    expect(nearestPoint(0.51, 0.45, points, size)).toBe(1);
    expect(nearestPoint(0.52, 0.12, points, size)).toBe(2);
  });

  it("picks none past its reach", () => {
    expect(nearestPoint(0.9, 0.9, [{ x: 0.1, y: 0.1 }], size)).toBeNull();
  });
});

describe("stepIndex", () => {
  const values = [null, 1, 2, null, 4, null];
  it("starts from the first or the last reading", () => {
    expect(stepIndex(null, 1, values)).toBe(1);
    expect(stepIndex(null, -1, values)).toBe(4);
  });

  it("steps over spans without a reading and holds at the ends", () => {
    expect(stepIndex(2, 1, values)).toBe(4);
    expect(stepIndex(4, 1, values)).toBe(4);
    expect(stepIndex(1, -1, values)).toBe(1);
    expect(stepIndex(1, 10, values)).toBe(4);
  });
});
