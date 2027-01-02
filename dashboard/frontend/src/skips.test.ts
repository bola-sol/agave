import { describe, expect, it } from "vitest";
import {
  busyIsOut,
  limitMillis,
  logSearch,
  runAt,
  runHas,
  runMatches,
  skipRuns,
  skipState,
  timeIsOut,
  waitIsOut,
  waitText,
  type SkipRun,
} from "./skips";
import { skippedWindow, windowSlot } from "./skips.fixture";
import type { SkippedWindow, WindowSlot } from "./types";

const landed = (over: Partial<WindowSlot> = {}) =>
  windowSlot({ skipped: false, open_millis: 200, sent_micros: 200_000, ...over });

function only(window: SkippedWindow): SkipRun {
  const [run, ...rest] = skipRuns([window]);
  if (!run || rest.length > 0) throw new Error("not one run");
  return run;
}

const stateOf = (slots: WindowSlot[], over: Partial<SkippedWindow> = {}) =>
  skipState(only(skippedWindow(100, { slots, ...over })));

describe("skipRuns", () => {
  it("joins neighbours in a window and keys each run by its newest slot", () => {
    const slots = [windowSlot(), landed(), windowSlot(), windowSlot()];
    const runs = skipRuns([skippedWindow(100, { slots }), skippedWindow(104)]);
    expect(runs.map(({ key, first, last }) => [key, first, last])).toEqual([
      [100, 100, 100],
      [103, 102, 103],
      [107, 104, 107],
    ]);
  });

  it("finds a run by any of its slots, and times its first", () => {
    const run = only(skippedWindow(100, { slots: [landed(), landed(), windowSlot(), windowSlot()] }));
    expect([101, 102, 103, 104].map((slot) => runHas(run, slot))).toEqual([false, true, true, false]);
    expect([runMatches(run, "102"), runMatches(run, "101")]).toEqual([true, false]);
    expect(runAt(run)).toBe(1_000_400);
    expect(runAt(only(skippedWindow(100, { at_millis: null })))).toBeNull();
  });
});

describe("skipState", () => {
  it("says never started only where our timings were being reported", () => {
    expect(skipState(only(skippedWindow(100)))).toBe("never");
    expect(skipState(only(skippedWindow(100, { timed: false })))).toBeNull();
    expect(skipState(only(skippedWindow(100, { catching_up: true })))).toBeNull();
  });

  it("tells a late send from one in time, and a block never sent", () => {
    const last = (slot: WindowSlot) => stateOf([landed(), landed(), landed(), slot]);
    expect(last(windowSlot({ open_millis: 200, sent_micros: 388_000 }))).toBe("late");
    expect(last(windowSlot({ open_millis: 200, sent_micros: 250_000 }))).toBe("sent");
    expect(last(windowSlot({ open_millis: 90 }))).toBe("started");
  });

  it("blames the go-ahead only where the first block was held open past its limit", () => {
    const after = (open_millis: number, fast_handover = true) =>
      stateOf([landed({ open_millis, fast_handover }), windowSlot(), windowSlot(), windowSlot()]);
    expect(after(435)).toBe("go-ahead");
    expect(after(150)).toBe("never");
    expect(after(345)).toBe("go-ahead");
    expect(after(435, false)).toBe("never");
    const later = [landed({ open_millis: 435, fast_handover: true }), landed(), windowSlot(), windowSlot()];
    expect(stateOf(later)).toBe("never");
  });

  it("puts a moved parent first", () => {
    const moved = windowSlot({ parent_switched: true, open_millis: 200, sent_micros: 400_000 });
    expect(stateOf([moved, windowSlot(), windowSlot(), windowSlot()])).toBe("moved");
  });
});

describe("limits and readings", () => {
  it("takes each limit from the slot length", () => {
    const window = skippedWindow(100);
    expect([0, 1, 3].map((index) => limitMillis(window, index))).toEqual([144, 344, 744]);
    expect(limitMillis(skippedWindow(100, { slot_nanos: 400_000_000 }), 0)).toBe(344);
  });

  it("marks a reading only well past its usual", () => {
    expect(timeIsOut({ value: 813, usual: 392 })).toBe(true);
    expect(timeIsOut({ value: 257, usual: 228 })).toBe(false);
    expect(timeIsOut({ value: 60, usual: 20 })).toBe(false);
    expect(timeIsOut({ value: 813, usual: null })).toBe(false);
    expect(waitIsOut({ value: 244_000, usual: 600 })).toBe(true);
    expect(waitIsOut({ value: 4_000, usual: 600 })).toBe(false);
    expect([busyIsOut({ value: 0.97, usual: 0.01 }), busyIsOut({ value: 0.2, usual: 0.01 })]).toEqual([true, false]);
  });

  it("writes the wait and the log search", () => {
    expect([244_000, 600, 0].map(waitText)).toEqual(["244 ms", "under 1 ms", "0 ms"]);
    expect(logSearch(skippedWindow(488776728))).toBe(
      "grep -E '488776727|488776728|488776729|488776730|488776731'",
    );
  });
});
