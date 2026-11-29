import { describe, expect, it } from "vitest";
import { HOST_SERIES, hostBins, SLOT_SERIES, type HostRange } from "./ask";
import { axisTop, blockPairs, blockUnit, ownPairs, relateFigure, relation, stepPairs, strength, trendStep } from "./askRelate";
import { HAS_BLOCK, HAS_CLOCK, HAS_REPLAY, type WireRow } from "./slotHistory";

const slot = (key: string) => {
  const found = SLOT_SERIES.find((series) => series.key === key);
  if (!found) throw new Error(key);
  return found;
};
const host = (key: string) => {
  const found = HOST_SERIES.find((series) => series.key === key);
  if (!found) throw new Error(key);
  return found;
};

/** A row holding a block's transactions and its replay, the rest left at nought. */
function row(time: number, transactions: number, replayMicros: number): WireRow {
  const wire = new Array<number>(17).fill(0) as unknown as WireRow;
  wire[1] = HAS_BLOCK | HAS_CLOCK | HAS_REPLAY;
  wire[3] = transactions;
  wire[8] = time;
  wire[9] = replayMicros;
  return wire;
}

describe("relation", () => {
  it("reads a straight line as r = 1 with its slope and four bands", () => {
    const pairs = Array.from({ length: 40 }, (_, index) => ({ x: index, y: 2 * index + 1 }));
    const related = relation(pairs);
    expect(related.r).toBeCloseTo(1);
    expect(related.slope).toBeCloseTo(2);
    expect(related.intercept).toBeCloseTo(1);
    expect(related.bands.map((band) => [band.from, band.to])).toEqual([
      [0, 9],
      [10, 19],
      [20, 29],
      [30, 39],
    ]);
    expect(related.bands[0].median).toBeCloseTo(10);
  });

  it("reads a falling line as an inverse link and a flat series as no spread", () => {
    expect(relation([1, 2, 3, 4].map((x) => ({ x, y: 10 - x }))).r).toBeCloseTo(-1);
    const flat = relation([1, 2, 3].map((x) => ({ x, y: 5 })));
    expect(flat.r).toBeNull();
    expect(flat.slope).toBe(0);
    expect(relation([{ x: 1, y: 1 }]).r).toBeNull();
  });

  it("names the strength", () => {
    expect(strength(0.05)).toBe("no clear link");
    expect(strength(0.2)).toBe("a weak link");
    expect(strength(-0.45)).toBe("a moderate inverse link");
    expect(strength(0.8)).toBe("a strong link");
  });

  it("picks a round step of about a quarter of the spread", () => {
    expect(trendStep(400)).toBe(100);
    expect(trendStep(70)).toBe(20);
    expect(trendStep(0)).toBe(1);
  });

  it("tops the axis below a far outlier only", () => {
    const values = [...Array.from({ length: 200 }, (_, index) => 1 + (index % 10) / 10), 50];
    expect(axisTop(values)).toBeLessThan(3);
    expect(axisTop([1, 2, 3])).toBe(3);
  });
});

describe("pairs", () => {
  it("pairs each block in the window that holds both readings", () => {
    const transactions = slot("transactions");
    const replay = slot("replay");
    const rows = [row(1000, 0, 1500), row(2000, 0, 2500), row(9000, 0, 100)].map((wire, index) => [wire[8], wire, index] as const);
    const pairs = blockPairs(rows, transactions, replay, 0, 5000);
    expect(pairs).toHaveLength(2);
    expect(pairs.map((pair) => pair.y)).toEqual([replay.read(rows[0][1]), replay.read(rows[1][1])]);
  });

  it("pairs host steps by index, skipping a step either lacks", () => {
    const range: HostRange = {
      from: 0,
      to: 30_000,
      step_ms: 10_000,
      held_from: 0,
      series: [
        { key: "cpu", mean: [0.1, null, 0.3], max: [0.1, null, 0.3] },
        { key: "load", mean: [1, 2, 3], max: [1, 2, 3] },
      ],
    };
    expect(stepPairs(null, range, host("cpu"), host("load"), hostBins).map((pair) => pair.y)).toEqual([1, 3]);
  });

  it("joins our blocks by slot", () => {
    const x = [
      { slot: 1, time: 0, value: 10 },
      { slot: 2, time: 0, value: 20 },
    ];
    const y = [{ slot: 2, time: 0, value: 0.5 }];
    expect(ownPairs(x, y)).toEqual([{ x: 20, y: 0.5 }]);
  });
});

describe("relateFigure", () => {
  const transactions = slot("transactions");
  const replay = slot("replay");

  it("gives r, its strength, the trend and the medians at either end", () => {
    const pairs = Array.from({ length: 400 }, (_, index) => ({ x: index, y: 1 + index / 100 }));
    const worked = relateFigure(relation(pairs), transactions, replay, { window: "past hour", by: "block" });
    expect(worked).toMatchObject({
      label: "Replay time against transactions, past hour",
      value: "r = 1.00, a strong link",
    });
    expect("detail" in worked && worked.detail).toContain("about 1 ms more per 100 transactions");
    expect("detail" in worked && worked.detail).toContain("400 blocks");
  });

  it("says when too few blocks hold both", () => {
    const worked = relateFigure(relation([{ x: 1, y: 1 }]), transactions, replay, { window: "past hour", by: "block" });
    expect(worked).toEqual({ unfit: "Too few blocks hold both readings past hour to compare them." });
  });

  it("names per-block units", () => {
    expect(blockUnit(transactions)).toBe("per block");
    expect(blockUnit(replay)).toBe("ms");
    expect(blockUnit(host("cpu"))).toBe("percent");
  });
});
