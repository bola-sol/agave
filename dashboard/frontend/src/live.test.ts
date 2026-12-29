import { describe, expect, it } from "vitest";
import { runOf, slotTrack, type Figure } from "./expand";
import { caughtUpAt, draggedTo, liveChart, MARGIN_SLOTS, newestSlot, reachable, slotsAcross } from "./live";
import type { BlockDetail, SlotChart, SlotEntry } from "./types";

const BLOCK: BlockDetail = {
  transactions: 500,
  non_vote_transactions: 400,
  failed_transactions: 90,
  entries: 64,
  block_cost: 21_000_000,
  block_cost_limit: 100_000_000,
  account_cost_limit: 12_000_000,
  total_fees: 5_000_000,
  priority_fees: 3_000_000,
  tips: 0,
  replay_micros: 8_000,
};

const FIRST = 1_000;
const at = (slot: number): number => 1_000_000 + (slot - FIRST) * 200;

const block = (slot: number, over: Partial<SlotEntry> = {}, detail: Partial<BlockDetail> = {}): SlotEntry => ({
  slot,
  level: "completed",
  mine: false,
  block: { ...BLOCK, ...detail },
  duration_nanos: null,
  time_millis: at(slot),
  shreds: { count: 100, repaired: 0, recovered: 2, full_millis: 180 },
  replayed_millis: 190,
  reward: null,
  left_out: null,
  ...over,
});
const skipped = (slot: number, over: Partial<SlotEntry> = {}): SlotEntry =>
  block(slot, { level: "skipped", block: null, time_millis: null, shreds: null, replayed_millis: null, ...over });

const SHOWN = 8;
const COUNT = SHOWN + MARGIN_SLOTS;
const LAST = FIRST + COUNT - 1;
/** As many blocks as are drawn, some of them replaced. */
const slotsWith = (...replaced: SlotEntry[]): SlotEntry[] =>
  Array.from({ length: COUNT }, (_, index) => replaced.find(({ slot }) => slot === FIRST + index) ?? block(FIRST + index));

const chartOf = (slots: readonly SlotEntry[], keys: string[], caughtUp: number | null = null, top = 0): SlotChart => {
  const chart = liveChart(slots, keys, SHOWN, top, caughtUp);
  if (chart === null) throw new Error("no chart");
  return chart;
};
/** One slot's figure, where only it is asked for. */
const read = (slots: readonly SlotEntry[], key: string, slot: number, caughtUp: number | null = null): number | null | undefined => {
  const { each } = chartOf(slots, [key], caughtUp);
  return each?.values[0][slot - each.first];
};

describe("liveChart", () => {
  it("gives each figure by the server's name, in its unit", () => {
    const slots = slotsWith(
      block(LAST, { shreds: { count: 100, repaired: 3, recovered: 0, full_millis: 210 }, finality_from_leader_micros: 154_500 }, { tips: 700 }),
    );
    const keys = ["replay", "fill", "compute", "transactions", "failed", "fees", "tips", "repaired", "slot_time", "finality_from_leader"];
    expect(keys.map((key) => read(slots, key, LAST))).toEqual([
      8_000, 210, 21_000_000, 400, 90, 5_000_000, 700, 3, 230_000_000, 155_000,
    ]);
  });

  it("tells no tips from tips not measured", () => {
    const slots = slotsWith(block(LAST, {}, { tips: null }));
    expect([LAST - 1, LAST].map((slot) => read(slots, "tips", slot))).toEqual([0, null]);
  });

  it("gives a skipped slot no block figures, but the shreds that came", () => {
    const shreds = { count: 9, repaired: 4, recovered: 0, full_millis: 300 };
    const slots = slotsWith(block(LAST - 1, { level: "skipped", shreds, finality_from_leader_micros: 90_000 }));
    const { each } = chartOf(slots, ["replay", "transactions", "finality_from_leader", "fill", "repaired"]);
    const index = COUNT - 2;
    expect([each?.state[index], each?.at[index]]).toEqual(["skipped", null]);
    expect(each?.values.map((row) => row[index])).toEqual([null, null, null, 300, 4]);
  });

  it("spreads slot time over the skips before a block, and weighs it by them", () => {
    const slots = slotsWith(skipped(LAST - 2), skipped(LAST - 1), block(LAST, { time_millis: at(LAST) + 90 }));
    expect([LAST - 2, LAST - 1, LAST].map((slot) => read(slots, "slot_time", slot))).toEqual([null, null, 230_000_000]);
    const [{ average, peak }] = chartOf(slots, ["slot_time"]).series;
    expect(average).toBeCloseTo((5 * 200e6 + 690e6) / 8, 0);
    expect(peak).toMatchObject({ value: 230_000_000, slot: LAST });
  });

  it("has no slot time where the block before filled later", () => {
    const late = { count: 100, repaired: 9, recovered: 0, full_millis: 900 };
    expect(read(slotsWith(block(LAST - 1, { shreds: late })), "slot_time", LAST)).toBeNull();
  });

  it("times no block replayed while catching up", () => {
    const caughtUp = at(LAST - 2) + 190;
    const slots = slotsWith();
    const { each } = chartOf(slots, ["replay", "compute"], caughtUp);
    expect(each?.state.slice(-3)).toEqual(["catching_up", "block", "block"]);
    expect(each?.values[0].slice(-3)).toEqual([null, 8_000, 8_000]);
    expect(each?.values[1].slice(-3)).toEqual([21_000_000, 21_000_000, 21_000_000]);
    expect(read(slots, "slot_time", LAST - 1, caughtUp)).toBeNull();
    expect(chartOf(slots, ["replay"], Infinity).series[0].average).toBeNull();
  });

  it("averages and ranks what is shown, the newest first of those alike", () => {
    const hidden = FIRST + MARGIN_SLOTS - 1;
    const slots = slotsWith(
      block(hidden, {}, { replay_micros: 90_000 }),
      block(LAST - 5, {}, { replay_micros: 20_000 }),
      block(LAST - 3, {}, { replay_micros: 20_000 }),
      block(LAST, {}, { replay_micros: null }),
    );
    const chart = chartOf(slots, ["replay", "transactions"], null, 3);
    expect(chart.series[0].average).toBeCloseTo((5 * 8_000 + 2 * 20_000) / 7, 6);
    expect(chart.series[0].peak).toEqual({ value: 20_000, slot: LAST - 3, at: at(LAST - 3) });
    expect(chart.top.map(({ slot }) => slot)).toEqual([LAST - 3, LAST - 5, LAST - 1]);
    expect(chart.top[0].values).toEqual([20_000, 400]);
  });

  it("ends at the newest slot decided, and leaves a slot not held blank", () => {
    const slots = [...slotsWith().filter(({ slot }) => slot !== LAST - 4), block(LAST + 1, { level: "incomplete", block: null })];
    const { each } = chartOf(slots, ["replay"]);
    expect([newestSlot(slots), each && each.first + each.state.length - 1]).toEqual([LAST, LAST]);
    expect(each?.state[COUNT - 5]).toBeNull();
    expect(each?.values[0][COUNT - 5]).toBeNull();
  });

  it("is drawn as an answer slot by slot is", () => {
    const figure: Figure = { key: "replay", label: "", unit: "", scale: 1 / 1_000, tone: "good" };
    const chart = chartOf(slotsWith(skipped(LAST)), ["replay"]);
    const run = runOf(chart);
    const track = slotTrack(chart, figure, run);
    expect(track?.edges).toBe(run?.starts);
    expect(track?.mean.slice(-2)).toEqual([8, null]);
    expect(chart.from).toBe(at(FIRST + MARGIN_SLOTS));
  });

  it("is null with nothing to place slots by", () => {
    expect(liveChart([], ["replay"], SHOWN, 0, null)).toBeNull();
    expect(liveChart([skipped(LAST)], ["replay"], SHOWN, 0, null)).toBeNull();
  });
});

describe("reachable", () => {
  it("joins what was held before and after, the last word on a slot kept", () => {
    const older = [block(LAST - 30), block(LAST - 1), block(LAST)];
    const now = [block(LAST - 1, { level: "rooted" }), block(LAST + 2), block(LAST + 3, { level: "incomplete" })];
    const { slots, margin, last } = reachable([older, now], LAST, SHOWN);
    expect(slots.map(({ slot }) => slot - LAST)).toEqual([-30, -1, 0, 2]);
    expect(slots[1].level).toBe("rooted");
    expect([last - LAST, margin]).toEqual([2, 25]);
    const each = liveChart(slots, ["replay"], SHOWN, 0, null, margin, last)?.each;
    expect([each?.first, each?.state.length]).toEqual([LAST - 30, 33]);
  });

  it("does not lose a block to one still arriving", () => {
    const { slots } = reachable([[block(LAST)], [block(LAST, { level: "incomplete", block: null })]], LAST, SHOWN);
    expect(slots.map(({ level }) => level)).toEqual(["completed"]);
  });

  it("leaves out what is far from where the drag began", () => {
    const { slots, margin, last } = reachable([[block(5), ...slotsWith(), block(LAST + 9_000)]], LAST, SHOWN);
    expect([slots.length, margin, last]).toEqual([COUNT, MARGIN_SLOTS, LAST]);
  });
});

describe("caughtUpAt", () => {
  it("is when the validator says, or never while it trails without saying", () => {
    expect([caughtUpAt(5_000_000, 90), caughtUpAt(undefined, 90), caughtUpAt(undefined, 4), caughtUpAt(undefined, null)]).toEqual([
      5,
      Infinity,
      null,
      null,
    ]);
  });
});

describe("slotsAcross", () => {
  it("is whole turns, as many as have room", () => {
    expect([936, 288, 243, 0, 5].map(slotsAcross)).toEqual([240, 84, 68, 240, 4]);
  });
});

describe("draggedTo", () => {
  const STOPPED = 97_000;
  const momentAt = (cells: number): number => STOPPED - cells * 1_000;
  const drag = (share: number, { from = 0, isLive = true, earliest = 0 } = {}) =>
    draggedTo({ from, share, shown: 120, cellMs: 1_000 }, momentAt, { earliest, now: 100_000, isLive });

  it("goes back by what it is dragged, on from the drag before", () => {
    expect(drag(0.25)).toEqual({ cells: 30, aim: 67_000 });
    expect(drag(0.25, { from: 10 })).toEqual({ cells: 40, aim: 57_000 });
  });

  it("stops at the earliest moment", () => {
    expect(drag(1, { earliest: 50_000 })).toEqual({ cells: 47, aim: 50_000 });
  });

  it("reaches now from charts stopped a while ago, and no further", () => {
    expect(drag(-0.01)).toEqual({ cells: -1.2, aim: "now" });
    expect(drag(-0.5)).toEqual({ cells: -3, aim: "now" });
    expect(drag(-0.5, { isLive: false })).toEqual({ cells: -3, aim: "now" });
  });

  it("leaves a live page live when hardly moved, but moves a past one", () => {
    expect(drag(0.01).aim).toBe("now");
    expect(drag(0.01, { isLive: false }).aim).toBe(95_800);
  });
});
