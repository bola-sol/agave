import { describe, expect, it } from "vitest";
import { EXPANDABLE, hostRequests, hostTrack, isDue, PANELS, reach, slotTrack, spanAt, stepAt, type Track } from "./expand";
import type { HostRange, SlotChart } from "./types";

const MOST_POINTS = 240;

const chart: SlotChart = {
  from: 10_000,
  to: 13_000,
  step_ms: 1_000,
  held_from: 9_000,
  first_slot: [5, 8, null],
  series: [
    {
      key: "replay",
      mean: [8_000, 4_000, null],
      max: [32_000, 5_000, null],
      max_slot: [6, 9, null],
      average: 7_000,
      peak: { value: 32_000, slot: 6, at: 10_400 },
    },
    { key: "fill", mean: [null, null, null], max: [null, null, null], max_slot: [null, null, null], average: null, peak: null },
  ],
  top: [],
};

const range: HostRange = {
  from: 0,
  to: 30_000,
  step_ms: 10_000,
  held_from: 0,
  series: [
    { key: "net_in", mean: [2 ** 20, 3 * 2 ** 20, null], max: [2 ** 21, 2 ** 22, null] },
    { key: "udp_drops", mean: [null, null, null], max: [null, null, null] },
  ],
};

const [replay, fill] = PANELS.replay.slots;
const [netIn, , drops] = PANELS.network.host;

const track = (mean: (number | null)[], high: (number | null)[]): Track => ({
  from: 0,
  step: 1,
  mean,
  high,
  highSlot: null,
  average: 0,
  peak: { value: Math.max(...high.map((value) => value ?? 0)), time: 0 },
});

describe("PANELS", () => {
  it("asks for whole steps, no more than a reply holds", () => {
    for (const panel of EXPANDABLE) {
      const { windows, opens, host, slots } = PANELS[panel];
      expect(windows).toContain(opens);
      expect(slots.length).toBeLessThanOrEqual(5);
      for (const { millis, step } of windows) {
        expect(millis % step).toBe(0);
        expect(millis / step).toBeLessThanOrEqual(MOST_POINTS);
        if (host.length > 0) expect(step % 10_000).toBe(0);
      }
    }
  });
});

describe("hostRequests", () => {
  it("asks for every figure once, three at most in a request", () => {
    expect(hostRequests(PANELS.machine.host)).toEqual([["cpu", "memory", "disk_busy"], ["disk_used"]]);
    expect(hostRequests(PANELS.network.host)).toEqual([["net_in", "net_out", "udp_drops"]]);
    expect(hostRequests(PANELS.replay.host)).toEqual([]);
  });
});

describe("slotTrack", () => {
  it("shows a block's figures in the unit named, with the server's average and peak", () => {
    expect(slotTrack(chart, replay)).toEqual({
      from: 10_000,
      step: 1_000,
      mean: [8, 4, null],
      high: [32, 5, null],
      highSlot: [6, 9, null],
      average: 7,
      peak: { value: 32, time: 10_400 },
    });
  });

  it("is null for a figure without a reading or not in the reply", () => {
    expect(slotTrack(chart, fill)).toBeNull();
    expect(slotTrack(chart, netIn)).toBeNull();
  });
});

describe("hostTrack", () => {
  it("counts traffic as the network card does and finds the highest step", () => {
    expect(hostTrack(range, netIn)).toMatchObject({
      mean: [1, 3, null],
      high: [2, 4, null],
      average: 2,
      peak: { value: 4, time: 15_000 },
    });
  });

  it("is null without a reading", () => {
    expect(hostTrack(range, drops)).toBeNull();
  });
});

describe("reach", () => {
  it("keeps the highest reading on the chart where it leaves the line room", () => {
    expect(reach(track([10, 12], [20, 30]))).toEqual({ top: 50, cut: false });
  });

  it("cuts a lone reading that would flatten the line", () => {
    const mean = Array<number>(20).fill(10);
    expect(reach(track(mean, [...Array<number>(19).fill(15), 900]))).toEqual({ top: 50, cut: true });
  });

  it("does not cut where nearly every step reads zero", () => {
    expect(reach(track([0, 0], [0, 0]))).toEqual({ top: 1, cut: false });
  });

  it("does not cut a reading the rounded axis reaches", () => {
    const mean = [...Array<number>(19).fill(5), 23.7];
    expect(reach(track(mean, [...Array<number>(19).fill(6), 99.2]))).toEqual({ top: 100, cut: false });
  });
});

describe("stepAt", () => {
  it("finds the step holding a moment and nothing outside them", () => {
    expect(stepAt(100, 10, 3, 100)).toBe(0);
    expect(stepAt(100, 10, 3, 129)).toBe(2);
    expect(stepAt(100, 10, 3, 130)).toBeNull();
    expect(stepAt(100, 10, 3, 99)).toBeNull();
  });
});

describe("spanAt", () => {
  it("keeps its steps in place until a new one begins", () => {
    const [five] = PANELS.replay.windows;
    expect(spanAt(five, 1_000_001)).toEqual({ from: 702_000, to: 1_002_000 });
    expect(spanAt(five, 1_002_000)).toEqual({ from: 702_000, to: 1_002_000 });
    expect(spanAt(five, 1_002_001).to).toBe(1_004_000);
  });
});

describe("isDue", () => {
  it("reads at once, then when the window moves on", () => {
    expect(isDue(null, 100, 0, false, 5_000)).toBe(true);
    expect(isDue({ to: 100, at: 0 }, 105, 1, false, 5_000)).toBe(true);
  });

  it("reads a past window once", () => {
    expect(isDue({ to: 100, at: 0 }, 100, 1_000_000, false, 5_000)).toBe(false);
  });

  it("reads a live one again each step, from two seconds to ten", () => {
    const last = { to: 100, at: 0 };
    expect(isDue(last, 100, 1_999, true, 1_000)).toBe(false);
    expect(isDue(last, 100, 2_000, true, 1_000)).toBe(true);
    expect(isDue(last, 100, 4_999, true, 5_000)).toBe(false);
    expect(isDue(last, 100, 5_000, true, 5_000)).toBe(true);
    expect(isDue(last, 100, 10_000, true, 120_000)).toBe(true);
  });
});
