import { describe, expect, it } from "vitest";
import { HOST_SERIES, hostBins, SLOT_SERIES } from "./ask";
import {
  axisOf,
  blockPairs,
  blockUnit,
  measureOf,
  ownPairs,
  relateFigure,
  relation,
  stepPairs,
  strength,
  trendSegment,
  trendStep,
  within,
} from "./askRelate";
import { HAS_BLOCK, HAS_CLOCK, HAS_REPLAY, type WireRow } from "./slotHistory";
import type { HostRange } from "./types";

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

const line = (count: number) => Array.from({ length: count }, (_, index) => ({ x: index, y: 1 + index / 100 }));

describe("relation", () => {
  it("reads a straight line as r = 1 with its slope and four bands", () => {
    const related = relation(Array.from({ length: 40 }, (_, index) => ({ x: index, y: 2 * index + 1 })));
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

  it("reads a falling line as inverse and a flat series as no spread", () => {
    expect(relation([1, 2, 3, 4].map((x) => ({ x, y: 10 - x }))).r).toBeCloseTo(-1);
    const flat = relation([1, 2, 3].map((x) => ({ x, y: 5 })));
    expect(flat.r).toBeNull();
    expect(flat.slope).toBe(0);
    expect(relation([{ x: 1, y: 1 }]).r).toBeNull();
  });
});

describe("strength", () => {
  it("names the strength over many pairs", () => {
    expect(strength(0.05, 10_000)).toBe("no clear link");
    expect(strength(0.2, 10_000)).toBe("a weak link");
    expect(strength(-0.45, 10_000)).toBe("a moderate inverse link");
    expect(strength(0.8, 10_000)).toBe("a strong link");
  });

  it("gives no clear link for an r chance could give over few pairs", () => {
    expect(strength(0.45, 12)).toBe("no clear link");
    expect(strength(0.6, 8)).toBe("no clear link");
    expect(strength(0.7, 12)).toBe("a strong link");
  });
});

describe("axes", () => {
  it("starts at nought and tops below a far outlier only", () => {
    const values = [...Array.from({ length: 200 }, (_, index) => 1 + (index % 10) / 10), 50];
    expect(axisOf(values)).toEqual({ low: 0, top: 2 });
    expect(axisOf([1, 2, 3])).toEqual({ low: 0, top: 5 });
    expect(axisOf([0, 0, 0])).toEqual({ low: 0, top: 1 });
    expect(axisOf([])).toEqual({ low: 0, top: 1 });
  });

  it("starts above nought where every value sits high", () => {
    const axis = axisOf([181.2, 182, 183.5, 184]);
    expect(axis.low).toBe(181);
    expect(axis.top).toBeGreaterThanOrEqual(184);
    expect(axis.top).toBeLessThan(190);
  });

  it("keeps the pairs inside both axes and counts the rest", () => {
    const { kept, outside } = within(
      [
        { x: 1, y: 1 },
        { x: 9, y: 1 },
        { x: 1, y: 9 },
      ],
      { low: 0, top: 5 },
      { low: 0, top: 5 },
    );
    expect(kept).toEqual([{ x: 1, y: 1 }]);
    expect(outside).toBe(2);
  });

  it("clips the trend line to the plot", () => {
    const x = { low: 0, top: 10 };
    const y = { low: 0, top: 10 };
    expect(trendSegment(1, 0, x, y)).toEqual({ x1: 0, y1: 0, x2: 10, y2: 10 });
    expect(trendSegment(2, -4, x, y)).toEqual({ x1: 2, y1: 0, x2: 7, y2: 10 });
    expect(trendSegment(0, 20, x, y)).toBeNull();
    expect(trendSegment(1, 50, x, y)).toBeNull();
  });
});

describe("pairs", () => {
  it("pairs each block in the window that holds both readings", () => {
    const transactions = slot("transactions");
    const replay = slot("replay");
    const rows = [row(1000, 80, 1500), row(2000, 90, 2500), row(9000, 70, 100)].map((wire, index) => [wire[8], wire, index] as const);
    expect(blockPairs(rows, transactions, replay, 0, 5000)).toEqual([
      { x: 80, y: 1.5, slot: 0, time: 1000 },
      { x: 90, y: 2.5, slot: 1, time: 2000 },
    ]);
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

  it("leaves out a rate's steps beside a gap, which read low", () => {
    const steps = 6;
    const range: HostRange = {
      from: 0,
      to: steps * 10_000,
      step_ms: 10_000,
      held_from: 0,
      series: [{ key: "cpu", mean: Array(steps).fill(0.5), max: Array(steps).fill(0.5) }],
    };
    // Blocks in every step but the third.
    const rows = [0, 1, 3, 4, 5].flatMap((step) =>
      [0, 1, 2].map((block) => {
        const wire = row(step * 10_000 + block * 3000, 100, 1000);
        return [wire[8], wire, step * 3 + block] as const;
      }),
    );
    const pairs = stepPairs(rows, range, slot("transactions"), host("cpu"), hostBins);
    // Steps 1 and 3 sit beside the gap and the newest step is still filling: only 0 and 4 remain.
    expect(pairs).toHaveLength(2);
  });

  it("joins our blocks by slot", () => {
    const x = [
      { slot: 1, time: 0, value: 10 },
      { slot: 2, time: 0, value: 20 },
    ];
    expect(ownPairs(x, [{ slot: 2, time: 0, value: 0.5 }])).toEqual([{ x: 20, y: 0.5, slot: 2, time: 0 }]);
  });
});

describe("relateFigure", () => {
  const transactions = slot("transactions");
  const replay = slot("replay");
  const context = { window: "past hour", by: "block" as const, outside: 0 };

  it("gives r, its strength, the trend and the medians at either end", () => {
    const worked = relateFigure(relation(line(400)), transactions, replay, { ...context, outside: 3 });
    expect(worked).toMatchObject({ label: "Replay time against transactions, past hour", value: "r = 1.00, a strong link" });
    const detail = "detail" in worked ? worked.detail : "";
    expect(detail).toContain("about 1 ms more per 100 transactions");
    expect(detail).toContain("400 blocks");
    expect(detail).toContain("3 past the axes left out");
  });

  it("names a rate by its series per step, and a measure by its unit", () => {
    const worked = relateFigure(relation(line(400)), transactions, host("cpu"), { ...context, by: "step" });
    expect("detail" in worked && worked.detail).toContain("per 100 transactions");
    expect("detail" in worked && worked.detail).toContain("400 steps");
    const memory = relateFigure(relation(line(400)), host("memory"), replay, { ...context, by: "step" });
    expect("detail" in memory && memory.detail).toContain("per 100 GiB");
  });

  it("keeps a measure's unit in step mode and names a bare rate", () => {
    const replay = relateFigure(relation(line(400)), slot("replay"), host("cpu"), { ...context, by: "step" });
    expect("detail" in replay && replay.detail).toContain("per 100 ms");
    const network = relateFigure(relation(line(400)), host("net_in"), host("cpu"), { ...context, by: "step" });
    expect("detail" in network && network.detail).toContain("per 100 MB per second");
    expect(measureOf("percent of the busiest disk")).toBe("percent");
    expect(measureOf("million CU per block")).toBe("million CU");
    expect(measureOf("per second")).toBeNull();
    expect(measureOf("per block")).toBeNull();
    expect(measureOf("one-minute average")).toBeNull();
  });

  it("keeps an acronym's capital", () => {
    const worked = relateFigure(relation(line(400)), host("cpu"), host("load"), { ...context, by: "step" });
    expect("label" in worked && worked.label).toBe("Load against CPU use, past hour");
  });

  it("shows a small step in two significant digits", () => {
    const pairs = Array.from({ length: 40 }, (_, index) => ({ x: index * 0.00005, y: index }));
    const worked = relateFigure(relation(pairs), slot("fees"), replay, context);
    expect("detail" in worked && worked.detail).toMatch(/per 0\.0005 SOL/);
  });

  it("names our blocks with their own labels", () => {
    const worked = relateFigure(relation(line(40)), transactions, slot("tips"), {
      ...context,
      ours: true,
      names: { x: "Transactions in our blocks", y: "Our share of tips in our blocks" },
    });
    expect(worked).toMatchObject({ label: "Our share of tips in our blocks against transactions in our blocks, past hour" });
    expect("detail" in worked && worked.detail).toContain("40 of our blocks");
  });

  it("says when too few blocks hold both, and never prints a negative nought", () => {
    expect(relateFigure(relation([{ x: 1, y: 1 }]), transactions, replay, context)).toEqual({
      unfit: "Too few blocks hold both readings past hour to compare them.",
    });
    const noise = Array.from({ length: 400 }, (_, index) => ({ x: index % 20, y: (index * 7919) % 13 }));
    const worked = relateFigure(relation(noise), transactions, replay, context);
    expect("value" in worked && worked.value).not.toContain("-0.00");
  });

  it("names per-block units and steps", () => {
    expect(blockUnit(transactions)).toBe("per block");
    expect(blockUnit(replay)).toBe("ms");
    expect(blockUnit(host("cpu"))).toBe("percent");
    expect(trendStep(400)).toBe(100);
    expect(trendStep(0)).toBe(1);
  });
});
