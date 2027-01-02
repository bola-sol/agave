import { count } from "./format";
import type { SkippedWindow, SkipReading, WindowSlot } from "./types";

/** Slots in a leader window. */
const WINDOW = 4;

export const windowOf = (slot: number): number => slot - (slot % WINDOW);

/** Consecutive slots of one window the cluster skipped. */
export interface SkipRun {
  /** Its newest slot, which keys its row. */
  key: number;
  first: number;
  last: number;
  window: SkippedWindow;
}

export type SkipState = "never" | "started" | "late" | "sent" | "go-ahead" | "moved";

export const SKIP_WORD: Record<SkipState, string> = {
  never: "never started",
  started: "started, then abandoned",
  late: "sent late",
  sent: "sent but skipped",
  "go-ahead": "go-ahead late",
  moved: "moved to another parent",
};

/** What the validator sets aside in each window to finish a block and send it: 6 and 50 ms in
 *  `block_creation_loop.rs`. */
const RESERVED_MS = 56;

/** Past this many slot lengths, a send is late. */
const LATE_SLOTS = 1.25;

export const slotMillis = (window: SkippedWindow): number => window.slot_nanos / 1e6;

/** When the block at `index` of the window must be finished, in milliseconds from its start. */
export const limitMillis = (window: SkippedWindow, index: number): number =>
  Math.max(0, (index + 1) * slotMillis(window) - RESERVED_MS);

export const sentMillis = (slot: WindowSlot): number | null =>
  slot.sent_micros === null ? null : slot.sent_micros / 1_000;

export function isLate(window: SkippedWindow, slot: WindowSlot): boolean {
  const sent = sentMillis(slot);
  return sent !== null && sent > LATE_SLOTS * slotMillis(window);
}

const opened = (slot: WindowSlot): boolean => slot.open_millis !== null || slot.sent_micros !== null;

export function skipRuns(windows: Iterable<SkippedWindow>): SkipRun[] {
  const runs: SkipRun[] = [];
  for (const window of windows) {
    let run: SkipRun | null = null;
    window.slots.forEach((slot, index) => {
      if (!slot.skipped) {
        run = null;
        return;
      }
      const at = window.slot + index;
      if (run) {
        run.key = at;
        run.last = at;
      } else {
        run = { key: at, first: at, last: at, window };
        runs.push(run);
      }
    });
  }
  return runs;
}

/** How long the window's first block was held open for the go-ahead, where that ran past the limit of
 *  the slot at `index`. */
export function heldOpen(window: SkippedWindow, index: number): number | null {
  const [slot] = window.slots;
  const open = slot?.fast_handover && !slot.skipped ? slot.open_millis : null;
  return open !== null && open > limitMillis(window, index) ? open : null;
}

/** How far the run got, by its first slot; `null` where the node was behind or nothing tells. */
export function skipState({ window, first, last }: SkipRun): SkipState | null {
  const run = window.slots.slice(first - window.slot, last - window.slot + 1);
  const [slot] = run;
  if (!slot || window.catching_up) return null;
  if (run.some((each) => each.parent_switched)) return "moved";
  if (first > window.slot && heldOpen(window, first - window.slot) !== null && !run.some(opened)) return "go-ahead";
  if (slot.sent_micros !== null) return isLate(window, slot) ? "late" : "sent";
  if (slot.open_millis !== null) return "started";
  return window.timed ? "never" : null;
}

/** Whether any of the window's slots got far enough for the chart to show. */
export const hasChart = (window: SkippedWindow): boolean => window.slots.some(opened);

/** When the run's first slot was due, in unix milliseconds. */
export const runAt = ({ window, first }: SkipRun): number | null =>
  window.at_millis === null ? null : window.at_millis + (first - window.slot) * slotMillis(window);

const over = (reading: SkipReading | null, ratio: number, margin: number): boolean =>
  reading !== null &&
  reading.usual !== null &&
  reading.value >= ratio * reading.usual &&
  reading.value - reading.usual >= margin;

export const timeIsOut = (reading: SkipReading | null): boolean => over(reading, 1.5, 50);
/** Microseconds. */
export const waitIsOut = (reading: SkipReading | null): boolean => over(reading, 1.5, 10_000);
export const busyIsOut = (reading: SkipReading | null): boolean => over(reading, 1, 0.25);

export const runHas = (run: SkipRun, slot: number): boolean => slot >= run.first && slot <= run.last;

/** Whether a searched number is part of any of the run's slots. */
export function runMatches(run: SkipRun, digits: string): boolean {
  for (let slot = run.first; slot <= run.last; slot += 1) if (String(slot).includes(digits)) return true;
  return false;
}

/** A search of the log for the window and the block before it. */
export function logSearch(window: SkippedWindow): string {
  const slots = [window.slot - 1, ...window.slots.map((_, index) => window.slot + index)];
  return `grep -E '${slots.join("|")}'`;
}

export const waitText = (micros: number): string => {
  const millis = micros / 1_000;
  return millis > 0 && millis < 1 ? "under 1 ms" : `${count(Math.round(millis))} ms`;
};
