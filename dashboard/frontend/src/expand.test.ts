import { describe, expect, it } from "vitest";
import { aimedAt, cellTime, counted, EXPANDABLE, hostRequests, hostTrack, isDue, keyedTo, labelledShares, liveKeys, panelOf, PANELS, placed, reach, reachOfBars, reachOfLine, runOf, seenOf, sharedTrack, shareText, sized, skippedText, slotKeys, slotsWithin, slotTrack, spanAt, stepAt, steppedTo, valueText, type Track } from "./expand";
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
  top: [{ slot: 6, at: 10_400, values: [32_000, null] }],
  skips: null,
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
  edges: [...mean.keys(), mean.length],
  mean,
  high,
  latest: mean.at(-1) ?? null,
  highSlot: null,
  average: 0,
  peak: { value: Math.max(...high.map((value) => value ?? 0)), time: 0, slot: null },
});

describe("PANELS", () => {
  it("asks for whole steps, no more than a reply holds", () => {
    for (const panel of EXPANDABLE) {
      const { windows, host } = PANELS[panel];
      for (const { millis, step } of windows) {
        expect(millis % step).toBe(0);
        expect(millis / step).toBeLessThanOrEqual(MOST_POINTS);
        if (host.length > 0) expect(step % 1_000).toBe(0);
      }
    }
  });
});

describe("panelOf", () => {
  it("asks for five block figures at most, each once and the ranking one first", () => {
    for (const name of EXPANDABLE) {
      const panel = panelOf(name, true);
      const keys = slotKeys(panel, true);
      expect(keys.length).toBeLessThanOrEqual(5);
      expect(new Set(keys).size).toBe(keys.length);
      if (panel.ranked) expect(keys[0]).toBe(panel.ranked.figures[0].key);
    }
    expect(slotKeys(panelOf("transactions", true), true)).toEqual(["transactions", "failed", "fees", "tips", "compute"]);
  });

  it("asks for the skips first, which pick each step's slot", () => {
    const slots = panelOf("slots", true);
    expect(slotKeys(slots, false)).toEqual(["skipped", "repaired", "slot_time"]);
    expect(slotKeys(slots, true)).toEqual(["skipped", "repaired", "slot_time", "finality_from_leader"]);
    expect(hostRequests(PANELS.slots.host)).toEqual([["slot_time", "finality_from_leader", "behind_cluster"]]);
  });

  it("leaves tips out where the validator does not know the tip accounts", () => {
    const panel = panelOf("transactions", false);
    expect(slotKeys(panel, false)).toEqual(["transactions", "failed", "fees", "compute"]);
    expect(panel.slots.map(({ key }) => key)).toEqual(["compute", "fees"]);
    // The same object each time, as another one reads the history again.
    expect(panelOf("transactions", false)).toBe(panel);
    expect(panelOf("replay", false)).toBe(PANELS.replay);
  });

  it("gives each chart of a panel a colour of its own", () => {
    for (const name of EXPANDABLE) {
      const tones = [...PANELS[name].host, ...PANELS[name].slots].map(({ tone }) => tone);
      expect(new Set(tones).size).toBe(tones.length);
    }
  });
});

describe("the live window", () => {
  it("comes first in every panel, which opens on it", () => {
    for (const panel of EXPANDABLE) {
      const { windows } = PANELS[panel];
      expect([windows[0].live, windows.filter(({ live }) => live).length]).toEqual([true, 1]);
    }
  });

  it("reads the ranking figure first, and no tips where there are none", () => {
    expect(liveKeys(PANELS.replay)).toEqual(["replay", "fill", "compute", "transactions"]);
    expect(liveKeys(PANELS.transactions)).toEqual(["transactions", "failed", "fees", "tips", "compute"]);
    expect(liveKeys(panelOf("transactions", false))).toEqual(["transactions", "failed", "fees", "compute"]);
  });

  it("gives each of its charts a colour of its own", () => {
    for (const panel of EXPANDABLE) {
      const tones = (PANELS[panel].live ?? []).map(({ tone }) => tone);
      expect(new Set(tones).size).toBe(tones.length);
    }
  });
});

describe("seenOf", () => {
  /** Eight cells, two of them before those shown. */
  const edges = [0, 1, 2, 3, 4, 5, 6, 7, 8];

  it("leaves the margin out, or as much of it as the chart stopped short", () => {
    expect([0, 1, 2].map((back) => seenOf(edges, 6, back, null))).toEqual([
      { from: 2, to: 8 },
      { from: 1, to: 7 },
      { from: 0, to: 6 },
    ]);
  });

  it("goes back for a moment that has just left", () => {
    expect(seenOf(edges, 6, 0, 1.5)).toEqual({ from: 1, to: 7 });
    expect([-3, 5, 9].map((time) => seenOf(edges, 6, 0, time))).toEqual(Array(3).fill({ from: 2, to: 8 }));
  });

  it("goes on for a moment read but not yet in view", () => {
    expect(seenOf(edges, 5, 2.5, 6.5)).toEqual({ from: 2, to: 7 });
  });

  it("stays put for a moment in a cell half in view", () => {
    expect([0.6, 5.4].map((time) => seenOf(edges, 5, 2.5, time))).toEqual(Array(2).fill({ from: 0.5, to: 5.5 }));
  });

  it("is dragged past what is drawn, either way and by parts of a cell", () => {
    expect([3.5, -1.5].map((back) => seenOf(edges, 6, back, null))).toEqual([
      { from: -1.5, to: 4.5 },
      { from: 3.5, to: 9.5 },
    ]);
  });
});

describe("cellTime", () => {
  it("falls between uneven cells, and goes on past them at the pace there", () => {
    expect([0, 1.5, 3, 4, -1].map((cell) => cellTime([0, 200, 600, 800], cell))).toEqual([0, 400, 800, 1_000, -200]);
  });
});

describe("counted", () => {
  const whole: Track = { ...track([1, 2, 1, 3], [9, 4, null, 5]), highSlot: [40, 41, null, 43], peak: { value: 9, time: 0.4, slot: 40 } };

  it("finds the highest step from there on, where the highest was before", () => {
    expect(counted(whole, 1, 4).peak).toEqual({ value: 5, time: 3.5, slot: 43 });
    expect(counted(whole, 0, 4).peak).toBe(whole.peak);
  });

  it("keeps the highest there is where nothing follows", () => {
    expect(counted(whole, 4, 4).peak).toBe(whole.peak);
  });

  it("takes no highest from past the moment the page shows", () => {
    const { peak } = counted({ ...whole, peak: { value: 9, time: 3.5, slot: 43 }, high: [2, 4, null, 9] }, 0, 3);
    expect(peak).toEqual({ value: 4, time: 1.5, slot: 41 });
  });

  it("takes no latest from past the moment the page shows", () => {
    expect([4, 3, 2.5].map((page) => counted(whole, 0, page).latest)).toEqual([3, 1, 1]);
  });
});

describe("sized", () => {
  const epochs = EXPANDABLE.map((name) => PANELS[name].windows.at(-1) ?? PANELS[name].windows[0]);

  it("ends every panel's windows with an epoch, sized to the pace of slots", () => {
    for (const window of epochs) {
      expect(window.label).toBe("1 epoch");
      for (const millis of [150, 216.1, 218.8, 400]) {
        const { millis: span, step } = sized(window, millis * 1e6);
        expect(step % 10_000).toBe(0);
        expect(span % step).toBe(0);
        expect(span / step).toBeLessThanOrEqual(MOST_POINTS);
        // No more than the history holds, and short of it by less than a step.
        const held = 432_000 * millis;
        expect(span).toBeLessThanOrEqual(held);
        expect(held - span).toBeLessThan(step);
      }
    }
    expect(sized(epochs[0], 216e6)).toEqual(epochs[0]);
  });

  it("leaves the other windows as they are", () => {
    const [hour] = PANELS.slots.windows;
    expect(sized(hour, 216e6)).toBe(hour);
  });
});

describe("shareText", () => {
  it("keeps a decimal below ten percent and does not round a skip away", () => {
    expect([97.8, 9.96, 2.7, 0.1, 0.04, 0].map((part) => shareText(part, 100))).toEqual(["98%", "10%", "2.7%", "0.1%", "under 0.1%", "0.0%"]);
    expect(shareText(0, 0)).toBe("0.0%");
  });
});

describe("labelledShares", () => {
  it("leaves out a label too near the last one", () => {
    expect(labelledShares([])).toEqual([]);
    expect(labelledShares([0.05, 0.19, 0.2, 0.34, 0.99])).toEqual([0.05, 0.2, 0.99]);
  });
});

describe("skippedText", () => {
  it("names the slots of the turn that were skipped", () => {
    expect(skippedText([true, true, true, true])).toBe("All 4 slots skipped");
    expect(skippedText([false, true, false, null])).toBe("Slot 2 of 4 skipped");
    expect(skippedText([true, false, true, false])).toBe("Slots 1 and 3 of 4 skipped");
    expect(skippedText([true, true, false, true])).toBe("Slots 1, 2 and 4 of 4 skipped");
  });
});

describe("valueText", () => {
  it("keeps three figures of a small sum of SOL, and prints the rest as the charts do", () => {
    const [compute, fees] = PANELS.transactions.slots;
    expect([0.000161612, 0.0123456, 0, 7.824117].map((value) => valueText(fees, value))).toEqual([
      "0.000162",
      "0.0123",
      "0",
      "7.82",
    ]);
    expect(valueText(compute, 0.0001)).toBe("0");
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
      edges: [10_000, 11_000, 12_000, 13_000],
      mean: [8, 4, null],
      high: [32, 5, null],
      latest: 4,
      highSlot: [6, 9, null],
      average: 7,
      peak: { value: 32, time: 10_400, slot: 6 },
    });
  });

  it("is null for a figure without a reading or not in the reply", () => {
    expect(slotTrack(chart, fill)).toBeNull();
    expect(slotTrack(chart, netIn)).toBeNull();
  });
});

/** The slots begun in the window, 6 of them skipped, and one either side. */
const oneByOne: SlotChart = {
  ...chart,
  series: [
    chart.series[0],
    { key: "skipped", mean: [500_000], max: [null], max_slot: [6], average: 250_000, peak: { value: 500_000, slot: 6, at: 11_000 } },
  ],
  window: [5, 8],
  each: {
    first: 4,
    at: [9_000, 10_000, null, 12_000, 12_500, 13_000],
    state: ["block", "block", "skipped", "block", "arriving", "block"],
    values: [
      [9_000, 8_000, null, 32_000, null, 1_000],
      [null, 0, 1_000_000, 0, null, null],
    ],
  },
};

describe("slots one by one", () => {
  const run = runOf(oneByOne);
  const skipped = PANELS.slots.slots[0];

  it("is asked of a validator that may not send them", () => {
    expect(runOf(chart)).toBeNull();
    expect(runOf({ ...chart, each: null })).toBeNull();
    expect(run).toMatchObject({ first: 4, starts: [9_000, 10_000, 11_000, 12_000, 12_500, 13_000, 13_800] });
  });

  it("draws each slot's own figure, the newest of the window as the latest", () => {
    expect(slotTrack(oneByOne, replay, run)).toMatchObject({
      edges: run?.starts,
      mean: [9, 8, null, 32, null, 1],
      high: [9, 8, null, 32, null, 1],
      latest: 32,
      average: 7,
      peak: { value: 32, slot: 6 },
    });
  });

  it("reads a skipped slot as skipped whole, whatever share of its step was", () => {
    expect(slotTrack(oneByOne, skipped, run)).toMatchObject({
      mean: [null, 0, 100, 0, null, null],
      average: 25,
      peak: { value: 100, time: 11_000, slot: 6 },
    });
  });

  it("names the first and last slot begun in view", () => {
    if (run === null) throw new Error("no run");
    expect(slotsWithin(run, { from: 10_000, to: 12_500 })).toEqual([5, 7]);
    expect(slotsWithin(run, { from: 10_100, to: 10_200 })).toBeNull();
  });
});

describe("steppedTo", () => {
  const edges = [0, 100, 400, 500];

  it("goes to the middle of the next step or slot, however long", () => {
    expect(steppedTo(edges, 20, 1)).toBe(250);
    expect(steppedTo(edges, 250, -1)).toBe(50);
    expect(steppedTo(edges, 499, 0)).toBe(450);
  });

  it("goes on past what is drawn, for the view to follow", () => {
    expect(steppedTo(edges, 450, 1)).toBe(550);
    expect(steppedTo(edges, 50, -1)).toBe(-50);
    expect(steppedTo(edges, 900, -1)).toBe(800);
  });
});

describe("sharedTrack", () => {
  const [slotTime, finality] = PANELS.slots.host;
  const minute: HostRange = {
    ...range,
    series: [slotTime, finality].map(({ key }) => ({ key, mean: [2_000_000, null, null], max: [2_000_000, null, null] })),
  };
  const blocks = (keys: string[]): SlotChart => ({
    ...oneByOne,
    series: keys.map((key) => ({ ...chart.series[0], key })),
    each: { ...oneByOne.each!, values: keys.map(() => [9_000_000, 8_000_000, null, 32_000_000, null, 1_000_000]) },
  });
  const both = blocks([slotTime.key, finality.key]);
  const run = runOf(both);

  it("reads slot time from the blocks at any zoom, and finality only once each has a bar", () => {
    expect(sharedTrack(minute, both, slotTime, null)).toEqual(slotTrack(both, slotTime));
    expect(sharedTrack(minute, both, finality, null)).toEqual(hostTrack(minute, finality));
    expect(sharedTrack(minute, both, slotTime, run)?.mean).toEqual([9, 8, null, 32, null, 1]);
    expect(sharedTrack(minute, both, finality, run)?.edges).toBe(run?.starts);
  });

  it("falls back to the machine's where the blocks lack it, or are not in yet", () => {
    const none = blocks([]);
    expect(sharedTrack(minute, none, finality, run)).toEqual(hostTrack(minute, finality));
    expect(sharedTrack(minute, null, slotTime, null)).toEqual(hostTrack(minute, slotTime));
    expect(sharedTrack(null, null, slotTime, null)).toBeNull();
  });

  it("never reads a figure of the machine's alone from the blocks", () => {
    expect(sharedTrack(range, both, netIn, run)).toEqual(hostTrack(range, netIn));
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

  it("does not carry dropped packets into a second without a reading", () => {
    const mean = [0, 500, null, 0];
    const seconds = { ...range, step_ms: 1_000, series: [{ key: "udp_drops", mean, max: mean }] };
    expect(hostTrack(seconds, PANELS.network.host[2])?.mean).toEqual(mean);
  });

  it("draws over the second a reading drifted past, and leaves a real gap", () => {
    const mean = [null, 1, null, 3, null, null, 6, null].map((value) => value && value * 2 ** 20);
    const seconds = { ...range, step_ms: 1_000, series: [{ key: "net_in", mean, max: mean }] };
    expect(hostTrack(seconds, netIn)).toMatchObject({ mean: [null, 1, 1, 3, null, null, 6, null], latest: 6 });
    expect(hostTrack({ ...seconds, step_ms: 2_000 }, netIn)?.mean).toEqual([null, 1, null, 3, null, null, 6, null]);
  });
});

describe("reach", () => {
  it("keeps the highest reading on the chart where it leaves the line room", () => {
    expect(reach(track([10, 12], [20, 30]))).toEqual({ top: 50, cut: null });
  });

  it("cuts a lone reading that would flatten the line", () => {
    const mean = Array<number>(20).fill(10);
    expect(reach(track(mean, [...Array<number>(19).fill(15), 900]))).toEqual({ top: 50, cut: 900 });
  });

  it("does not cut where nearly every step reads zero", () => {
    expect(reach(track([0, 0], [0, 0]))).toEqual({ top: 1, cut: null });
  });

  it("does not cut a reading the rounded axis reaches", () => {
    const mean = [...Array<number>(19).fill(5), 23.7];
    expect(reach(track(mean, [...Array<number>(19).fill(6), 99.2]))).toEqual({ top: 100, cut: null });
  });
});

describe("reachOfLine", () => {
  it("follows the average whatever one block paid, and cuts an average that would flatten the rest", () => {
    expect(reachOfLine(track([4, 5], [80, 7800]))).toEqual({ top: 5, cut: null });
    const mean = [...Array<number>(19).fill(5), 90];
    expect(reachOfLine(track(mean, mean))).toEqual({ top: 10, cut: 90 });
  });
});

describe("reachOfBars", () => {
  it("reaches the highest count, or one where there are none", () => {
    expect(reachOfBars(track([0, 4, 60], [0, 4, 60]))).toEqual({ top: 100, cut: null });
    expect(reachOfBars(track([0, 0], [0, 0]))).toEqual({ top: 1, cut: null });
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
    const [, five] = PANELS.replay.windows;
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

describe("the slider", () => {
  const DAY = 86_400_000;
  const now = 10 * DAY;
  const start = now - 2 * DAY;
  const step = 390_000;

  it("places a moment along the recorded span, held to its ends", () => {
    expect(placed(now - DAY, start, now)).toBe(0.5);
    expect(placed(start - 1, start, now)).toBe(0);
    expect(placed(now + 1, start, now)).toBe(1);
    expect(placed(now, now, now)).toBe(1);
  });

  it("goes live within a pixel of the end, or a second where a pixel is less", () => {
    const pixel = (2 * DAY) / 300;
    expect(aimedAt(now - pixel, start, now, 300)).toBe("now");
    expect(aimedAt(now - 2 * pixel, start, now, 300)).toBe(now - 2 * pixel);
    expect(aimedAt(now - 1_000, now - 60_000, now, 300)).toBe("now");
    expect(aimedAt(now - 1_001, now - 60_000, now, 300)).toBe(now - 1_001);
  });

  it("moves a step from live and back to it by arrows", () => {
    expect(keyedTo("ArrowLeft", now, start, now, step)).toBe(now - step);
    expect(keyedTo("ArrowRight", now - 2 * step, start, now, step)).toBe(now - step);
    expect(keyedTo("ArrowRight", now - step, start, now, step)).toBe("now");
    expect(keyedTo("PageUp", now, start, now, step)).toBe(now - 10 * step);
  });

  it("stops at the ends, and leaves other keys alone", () => {
    expect(keyedTo("ArrowLeft", start + 1, start, now, step)).toBe(start);
    expect(keyedTo("Home", now, start, now, step)).toBe(start);
    expect(keyedTo("End", start, start, now, step)).toBe("now");
    expect(keyedTo("Tab", now, start, now, step)).toBeNull();
    expect(keyedTo("toString", now, start, now, step)).toBeNull();
  });
});
