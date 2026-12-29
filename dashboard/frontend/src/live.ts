/** The newest slots as `slot.chart` would answer for them, from what the page already holds. */

import { slotStarts } from "./chartZoom";
import type { EachSlot, SlotChart, SlotEntry, SlotState, TopBlock } from "./types";

/** Slots drawn past the left edge, for the chart to slide over. */
export const MARGIN_SLOTS = 12;

const MOST_SLOTS = 240;
/** The least room a bar takes, in pixels. */
export const SLOT_PX = 3.4;
export const TURN = 4;

/** How far behind the page the charts that go by the second end, in seconds, so that each is read and
 *  its blocks are in before it shows. */
export const BEHIND_STEPS = 3;

/** How many slots a chart `width` pixels wide shows, in whole turns. */
export function slotsAcross(width: number): number {
  const fit = width > 0 ? Math.min(MOST_SLOTS, width / SLOT_PX) : MOST_SLOTS;
  return Math.max(TURN, Math.floor(fit / TURN) * TURN);
}

/** As the server's `FULL_REACH`. */
const FULL_REACH = 64;
/** As the server's `IN_STEP_SLOTS`: further behind than this, a validator is catching up. */
const IN_STEP_SLOTS = 4;

/** When the validator caught up, in milliseconds: null where it always was, `Infinity` before it has. */
export function caughtUpAt(caughtUpNanos: number | undefined, behind: number | null | undefined): number | null {
  if (caughtUpNanos !== undefined) return caughtUpNanos / 1e6;
  return (behind ?? 0) > IN_STEP_SLOTS ? Infinity : null;
}

/** A figure's sum, and the slots it covers. */
type Reading = [sum: number, slots: number];

/** Reads a slot's figures by the server's names and in its units, as `SeriesKey::read` does. */
class Reader {
  private readonly held: ReadonlyMap<number, SlotEntry>;

  constructor(
    slots: readonly SlotEntry[],
    private readonly caughtUp: number | null,
  ) {
    this.held = new Map(slots.map((entry) => [entry.slot, entry]));
  }

  entry(slot: number): SlotEntry | undefined {
    return this.held.get(slot);
  }

  /** Whether its times are the block's, and not the backlog's. */
  private isTimed({ time_millis, replayed_millis }: SlotEntry): boolean {
    return this.caughtUp === null || (time_millis !== null && time_millis + (replayed_millis ?? 0) > this.caughtUp);
  }

  state(slot: number): SlotState | null {
    const entry = this.held.get(slot);
    if (entry === undefined) return null;
    if (entry.level === "skipped") return "skipped";
    if (entry.level === "incomplete") return "arriving";
    return this.isTimed(entry) ? "block" : "catching_up";
  }

  private fullAt(slot: number): number | null {
    const entry = this.held.get(slot);
    if (!entry || entry.level === "skipped" || entry.time_millis === null || entry.shreds === null) return null;
    return this.isTimed(entry) ? entry.time_millis + entry.shreds.full_millis : null;
  }

  /** From the last block before it to fill, over the slots between. */
  private slotTime(slot: number): Reading | null {
    const filled = this.fullAt(slot);
    if (filled === null) return null;
    for (let back = 1; back <= FULL_REACH; back += 1) {
      const before = this.fullAt(slot - back);
      if (before !== null) return filled >= before ? [(filled - before) * 1e6, back] : null;
    }
    return null;
  }

  read(key: string, slot: number): Reading | null {
    const entry = this.held.get(slot);
    if (entry === undefined) return null;
    const { shreds, finality_from_leader_micros: finality } = entry;
    const block = entry.level === "skipped" ? null : entry.block;
    const one = (value: number | null | undefined): Reading | null => (value == null ? null : [value, 1]);
    switch (key) {
      case "replay":
        return this.isTimed(entry) ? one(block?.replay_micros) : null;
      case "fill":
        return this.isTimed(entry) ? one(shreds?.full_millis) : null;
      case "compute":
        return one(block?.block_cost);
      case "transactions":
        return one(block?.non_vote_transactions);
      case "failed":
        return one(block?.failed_transactions);
      case "fees":
        return one(block?.total_fees);
      case "tips":
        return one(block?.tips);
      case "repaired":
        return one(shreds?.repaired);
      case "slot_time":
        return this.slotTime(slot);
      case "finality_from_leader":
        // Kept there in whole milliseconds, at least one.
        return entry.level === "skipped" || finality === undefined
          ? null
          : one(Math.max(1, Math.floor((finality + 500) / 1_000)) * 1_000);
      default:
        return null;
    }
  }
}

const valueOf = ([sum, slots]: Reading): number => Math.floor(sum / slots);

/** The newest slot decided, or null where none is held. */
export function newestSlot(slots: readonly SlotEntry[]): number | null {
  for (let index = slots.length - 1; index >= 0; index -= 1) {
    if (slots[index].level !== "incomplete") return slots[index].slot;
  }
  return null;
}

/** The `shown` slots up to `last` by themselves, with `margin` more before them that count towards
 *  nothing. `top` blocks are ranked by the first of `keys`. Null where no slot has a clock. */
export function liveChart(
  slots: readonly SlotEntry[],
  keys: readonly string[],
  shown: number,
  top: number,
  caughtUp: number | null,
  margin = MARGIN_SLOTS,
  last = newestSlot(slots),
): SlotChart | null {
  if (last === null) return null;
  const reader = new Reader(slots, caughtUp);
  const first = Math.max(0, last - shown - margin + 1);
  const run = Array.from({ length: last - first + 1 }, (_, index) => first + index);
  const state = run.map((slot) => reader.state(slot));
  const at = run.map((slot, index) => (state[index] === "skipped" ? null : (reader.entry(slot)?.time_millis ?? null)));
  const starts = slotStarts(at);
  if (starts === null) return null;
  const readings = keys.map((key) => run.map((slot) => reader.read(key, slot)));
  const values = readings.map((row) => row.map((reading) => reading && valueOf(reading)));

  // Newest first, so that of those alike the newest is kept.
  const counted = [...at.keys()].reverse().filter((index) => index >= margin && at[index] !== null);
  const series = keys.map((key, row): SlotChart["series"][number] => {
    let [sum, count] = [0, 0];
    let highest: number | null = null;
    for (const index of counted) {
      const reading = readings[row][index];
      if (reading === null) continue;
      sum += reading[0];
      count += reading[1];
      if (highest === null || (values[row][index] ?? 0) > (values[row][highest] ?? 0)) highest = index;
    }
    return {
      key,
      mean: [],
      max: [],
      max_slot: [],
      average: count > 0 ? sum / count : null,
      peak: highest === null ? null : { value: values[row][highest] ?? 0, slot: run[highest], at: starts[highest] },
    };
  });
  const ranked = counted
    .filter((index) => values[0]?.[index] != null)
    .sort((a, b) => (values[0][b] ?? 0) - (values[0][a] ?? 0))
    .slice(0, top)
    .map((index): TopBlock => ({ slot: run[index], at: starts[index], values: values.map((row) => row[index]) }));
  const each: EachSlot = { first, at, state, values };
  const from = starts[Math.min(margin, run.length - 1)];
  const to = starts[run.length];
  return { from, to, step_ms: to - from, held_from: null, first_slot: [first], series, top: ranked, skips: null, each };
}

/** The most slots drawn either side of where a drag began: as many as the page holds. */
const REACH = 512;

/** What a drag from `edge` can pass over: the slots of `sources` near it, a later one's in place of an
 *  earlier's, and how far they reach. */
export function reachable(
  sources: readonly (readonly SlotEntry[])[],
  edge: number,
  shown: number,
): { slots: SlotEntry[]; margin: number; last: number } {
  const near = sources
    .flat()
    .filter(({ slot, level }) => level !== "incomplete" && slot <= edge + REACH && slot > edge - shown - REACH);
  const slots = [...new Map(near.map((entry) => [entry.slot, entry])).values()].sort((a, b) => a.slot - b.slot);
  const last = Math.max(edge, slots.at(-1)?.slot ?? edge);
  const margin = Math.max(MARGIN_SLOTS, last - shown + 1 - (slots[0]?.slot ?? last));
  return { slots, margin, last };
}

/** Let go within this of now, in slots or seconds, the page is live. */
const NOW_CELLS = 2;

/** Where a chart `shown` cells wide goes, dragged right by `share` of its width from `from` cells back:
 *  no further than `earliest` and `now`. `momentAt` says when the page shows it so many cells back. */
export function draggedTo(
  { from, share, shown, cellMs }: { from: number; share: number; shown: number; cellMs: number },
  momentAt: (cells: number) => number,
  { earliest, now, isLive }: { earliest: number; now: number; isLive: boolean },
): { cells: number; aim: number | "now" } {
  const furthest = Math.max(0, (momentAt(0) - earliest) / cellMs);
  const nearest = Math.min(0, (momentAt(0) - now) / cellMs);
  const cells = Math.min(furthest, Math.max(nearest, from + share * shown));
  const moment = momentAt(cells);
  // On a live page, one hardly moved is no going back.
  const isNow = now - moment <= NOW_CELLS * cellMs || (isLive && Math.abs(cells) <= NOW_CELLS);
  return { cells, aim: isNow ? "now" : moment };
}
