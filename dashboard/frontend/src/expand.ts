/** The expanded view of a panel: its figures over a window, a chart each on one time axis. */

import { ceiling, figure as amount } from "./chart";
import type { EachSlot, HostRange, SkippedTurn, SlotChart } from "./types";
import { indexAt, slotStarts, type Span } from "./chartZoom";

export type Expandable = "slots" | "replay" | "network" | "machine" | "transactions";

export const EXPANDABLE: readonly Expandable[] = ["slots", "replay", "network", "machine", "transactions"];

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

export interface ChartWindow {
  label: string;
  millis: number;
  /** Divides the window, and is whole seconds, as the machine's readings are kept. */
  step: number;
  /** Holds an epoch's slots, so its length follows their pace; see `sized`. */
  epoch?: boolean;
  /** Keeps up with the newest slot or second; `millis` and `step` are for a panel that goes by the second. */
  live?: boolean;
}

/** A figure charted: the server's name for it, and how it is shown. */
export interface Figure {
  key: string;
  label: string;
  unit: string;
  /** From the server's unit to the one shown. */
  scale: number;
  /** As the rest of the dashboard colours it, where it does. */
  tone: "good" | "sky" | "apricot" | "lavender" | "rose" | "bad";
  /** A sum of SOL, far below one but for the odd block that pays hundreds of times the rest: shown to
   *  three figures, and drawn as the average alone, which the highest blocks would flatten. */
  sol?: boolean;
  /** Nought in most steps, so drawn as bars. */
  bars?: boolean;
  /** For one of the machine's that each block has too, by the same name: read from the blocks at any
   *  zoom, or only once each slot is drawn by itself. The machine's stands in where they lack it. */
  blocks?: "always" | "close";
  /** Said under the charts once it is drawn a bar a slot. */
  closeNote?: string;
  /** Its heading in the list of blocks, where the label alone would lack its unit. */
  column?: string;
  /** What follows the figure where its unit is not beside it. */
  suffix?: string;
}

/** The blocks listed, highest first by the first of `figures`, which also picks each step's block. */
interface Ranked {
  count: number;
  heading: string;
  figures: readonly Figure[];
}

export interface Panel {
  title: string;
  /** It opens on the first. */
  windows: readonly ChartWindow[];
  /** Read from the machine's history, drawn first. */
  host: readonly Figure[];
  /** Read from the blocks'. */
  slots: readonly Figure[];
  /** Drawn a bar a slot in the live window, in place of the others; without it that goes by the second. */
  live?: readonly Figure[];
  ranked: Ranked | null;
  /** Said before the slot a step is known by, its highest block or first skip; null where it has none. */
  here: string | null;
  /** Lists who skipped. */
  skips?: boolean;
  /** Said under the charts, after what the line and the shade are. */
  note?: string;
  /** Said instead once each slot has a bar of its own. */
  closeNote?: string;
}

/** As the network card counts them. */
const PER_MIB = 1 / 2 ** 20;
const PER_GIB = 1 / 2 ** 30;
const PER_SOL = 1 / 1e9;

const LIVE: ChartWindow = { label: "Live", millis: 2 * MINUTE, step: SECOND, live: true };
const HOUR_WINDOW: ChartWindow = { label: "1 hour", millis: HOUR, step: 20 * SECOND };
const SIX_HOURS: ChartWindow = { label: "6 hours", millis: 6 * HOUR, step: 2 * MINUTE };
const QUARTER: ChartWindow = { label: "15 min", millis: 15 * MINUTE, step: 5 * SECOND };
/** An epoch's slots, and how long they take at 216 ms each. */
const EPOCH_SLOTS = 432_000;
const EPOCH: ChartWindow = { label: "1 epoch", millis: 239 * 390 * SECOND, step: 390 * SECOND, epoch: true };

const MOST_POINTS = 240;
/** What the steps of an epoch are whole counts of. */
const ROUND_STEP = 10 * SECOND;

/** The window at the pace of slots now, cut to whole steps so it does not reach past what is held. */
export function sized(window: ChartWindow, slotNanos: number): ChartWindow {
  if (!window.epoch) return window;
  const span = (EPOCH_SLOTS * slotNanos) / 1e6;
  const step = Math.max(1, Math.ceil(span / MOST_POINTS / ROUND_STEP)) * ROUND_STEP;
  return { ...window, step, millis: Math.max(1, Math.floor(span / step)) * step };
}

const REPLAY_TIME: Figure = {
  key: "replay",
  label: "Replay time",
  unit: "ms a block",
  scale: 1 / 1_000,
  tone: "good",
  suffix: " ms",
};

const COMPUTE: Figure = {
  key: "compute",
  label: "Compute",
  unit: "million CU a block",
  scale: 1 / 1_000_000,
  tone: "lavender",
  suffix: "M",
};

const REPLAY_FIGURES: readonly Figure[] = [
  REPLAY_TIME,
  { key: "fill", label: "Time to full", unit: "ms a block", scale: 1, tone: "apricot", suffix: " ms" },
  COMPUTE,
  { key: "transactions", label: "Transactions", unit: "a block", scale: 1, tone: "rose" },
];

const FEES: Figure = {
  key: "fees",
  label: "Fees",
  unit: "SOL a block",
  scale: PER_SOL,
  tone: "apricot",
  sol: true,
  column: "Fees, SOL",
};
const TIPS: Figure = {
  key: "tips",
  label: "Tips",
  unit: "SOL a block",
  scale: PER_SOL,
  tone: "rose",
  sol: true,
  column: "Tips, SOL",
};

const REPAIRED: Figure = {
  key: "repaired",
  label: "Repaired shreds",
  unit: "a block",
  scale: 1,
  tone: "rose",
};

const SLOT_TIME: Figure = {
  key: "slot_time",
  label: "Slot time",
  unit: "ms a slot",
  scale: 1 / 1_000_000,
  tone: "good",
  blocks: "always",
  closeNote: "Slot time: averaged over skips.",
};
const FINALITY: Figure = {
  key: "finality_from_leader",
  label: "Leader to finalized here",
  unit: "ms",
  scale: 1 / 1_000,
  tone: "sky",
  blocks: "close",
  closeNote: "Finalized: a turn's first slot only.",
};

const BLOCK_TRANSACTIONS: Figure = { key: "transactions", label: "Transactions", unit: "a block", scale: 1, tone: "sky" };
const BLOCK_FAILED: Figure = { key: "failed", label: "Failed", unit: "a block", scale: 1, tone: "bad" };

export const PANELS: Record<Expandable, Panel> = {
  slots: {
    title: "Slots over time",
    windows: [LIVE, HOUR_WINDOW, SIX_HOURS, EPOCH],
    host: [
      SLOT_TIME,
      FINALITY,
      { key: "behind_cluster", label: "Behind the cluster", unit: "blocks", scale: 1, tone: "lavender" },
    ],
    slots: [
      { key: "skipped", label: "Active leaders' skips", unit: "%", scale: 1 / 10_000, tone: "bad", bars: true },
      { ...REPAIRED, tone: "apricot" },
    ],
    live: [
      SLOT_TIME,
      { ...FINALITY, closeNote: "Finalized: a turn's first slot only, seconds later." },
      { ...REPAIRED, tone: "apricot" },
    ],
    ranked: null,
    here: "skipped here: ",
    skips: true,
    note: "Finalized: the last minute's median.",
  },
  replay: {
    title: "Replay over time",
    windows: [LIVE, { label: "5 min", millis: 5 * MINUTE, step: 2 * SECOND }, QUARTER, HOUR_WINDOW, SIX_HOURS, EPOCH],
    host: [],
    slots: REPLAY_FIGURES,
    live: REPLAY_FIGURES,
    ranked: {
      count: 5,
      heading: "Slowest blocks in this window",
      figures: REPLAY_FIGURES,
    },
    here: "slowest here: ",
  },
  network: {
    title: "Host network over time",
    windows: [LIVE, QUARTER, HOUR_WINDOW, SIX_HOURS, EPOCH],
    host: [
      { key: "net_in", label: "In", unit: "MB a second", scale: PER_MIB, tone: "sky" },
      { key: "net_out", label: "Out", unit: "MB a second", scale: PER_MIB, tone: "apricot" },
      { key: "udp_drops", label: "Dropped packets", unit: "a second", scale: 1, tone: "lavender" },
    ],
    slots: [REPAIRED],
    ranked: null,
    here: null,
  },
  machine: {
    title: "Machine over time",
    windows: [LIVE, QUARTER, HOUR_WINDOW, SIX_HOURS, EPOCH],
    host: [
      { key: "cpu", label: "CPU busy", unit: "% of all cores", scale: 100, tone: "sky" },
      { key: "memory", label: "Memory in use", unit: "GB", scale: PER_GIB, tone: "lavender" },
      { key: "disk_busy", label: "Busiest disk", unit: "% busy", scale: 100, tone: "apricot" },
      { key: "disk_used", label: "Fullest filesystem", unit: "% used", scale: 100, tone: "rose" },
    ],
    slots: [REPLAY_TIME],
    ranked: null,
    here: null,
  },
  transactions: {
    title: "Transactions over time",
    windows: [LIVE, QUARTER, HOUR_WINDOW, SIX_HOURS, EPOCH],
    host: [
      { key: "tps", label: "Transactions", unit: "a second", scale: 1, tone: "sky" },
      { key: "failed_tps", label: "Failed", unit: "a second", scale: 1, tone: "bad" },
    ],
    slots: [COMPUTE, FEES, TIPS],
    live: [BLOCK_TRANSACTIONS, BLOCK_FAILED, COMPUTE, FEES, TIPS],
    ranked: {
      count: 5,
      heading: "Busiest blocks in this window",
      figures: [BLOCK_TRANSACTIONS, BLOCK_FAILED, FEES, TIPS],
    },
    here: "busiest here: ",
    note: "Fees and tips: the average alone, tips before Jito's cut.",
    closeNote: "Tips: before Jito's cut.",
  },
};

const untipped = (figures: readonly Figure[]): readonly Figure[] => figures.filter((figure) => figure !== TIPS);
const { transactions: tipped } = PANELS;
const UNTIPPED: Panel = {
  ...tipped,
  slots: untipped(tipped.slots),
  live: tipped.live && untipped(tipped.live),
  ranked: tipped.ranked && { ...tipped.ranked, figures: untipped(tipped.ranked.figures) },
  note: "Fees: the average alone.",
  closeNote: undefined,
};

/** The panel as this validator can fill it: one that does not know the tip accounts has no tips to chart. */
export function panelOf(key: Expandable, hasTips: boolean): Panel {
  return key === "transactions" && !hasTips ? UNTIPPED : PANELS[key];
}

/** What `slot.chart` is asked for: the ranking figure first, then every other one shown, each once.
 *  `close` where the slots may come one by one. */
export function slotKeys({ ranked, slots, host }: Panel, close: boolean): string[] {
  const listed = ranked?.figures ?? [];
  const shared = host.filter(({ blocks }) => blocks === "always" || (close && blocks === "close"));
  return [...new Set([...listed, ...slots, ...shared].map(({ key }) => key))];
}

/** What the live window reads of each slot, the ranking figure first. */
export function liveKeys({ ranked, live = [] }: Panel): string[] {
  return [...new Set([...(ranked?.figures ?? []), ...live].map(({ key }) => key))];
}

/** Which slots of a turn were skipped, in words. */
export function skippedText(turn: SkippedTurn["turn"]): string {
  const skipped = turn.flatMap((slot, index) => (slot === true ? [index + 1] : []));
  if (skipped.length === turn.length) return `All ${turn.length} slots skipped`;
  const last = skipped.pop();
  return skipped.length === 0
    ? `Slot ${last} of ${turn.length} skipped`
    : `Slots ${skipped.join(", ")} and ${last} of ${turn.length} skipped`;
}

/** A part of all the slots skipped. */
export function shareText(part: number, whole: number): string {
  const percent = whole > 0 ? (part / whole) * 100 : 0;
  if (percent > 0 && percent < 0.05) return "under 0.1%";
  return `${percent < 9.95 ? percent.toFixed(1) : Math.round(percent)}%`;
}

/** How much of the chart's width parts one label from the next. */
const LABEL_APART = 0.15;

/** Which of `shares`, each from 0 to 1 across the chart, are labelled, so that no label covers another. */
export function labelledShares(shares: readonly number[]): number[] {
  const labelled: number[] = [];
  for (const share of shares) {
    const last = labelled.at(-1);
    if (last === undefined || share - last >= LABEL_APART) labelled.push(share);
  }
  return labelled;
}

/** A value already in the figure's unit, as the charts and the list print it. */
export function valueText({ sol }: Figure, value: number): string {
  return sol && Math.abs(value) < 1
    ? value.toLocaleString("en-US", { maximumSignificantDigits: 3 })
    : amount(value);
}

/** Slots drawn one by one, some either side of what was asked for among them. */
export interface SlotRun {
  first: number;
  state: EachSlot["state"];
  /** When each begins, and the last ends. */
  starts: number[];
}

/** Null where the answer holds no slots one by one. */
export function runOf({ each }: SlotChart): SlotRun | null {
  const starts = each ? slotStarts(each.at) : null;
  return each && starts ? { first: each.first, state: each.state, starts } : null;
}

/** When `cell`, or a part of the way through it, begins, at the pace of the end cells past either end. */
export function cellTime(edges: readonly number[], cell: number): number {
  const at = Math.min(edges.length - 2, Math.max(0, Math.floor(cell)));
  return edges[at] + (cell - at) * (edges[at + 1] - edges[at]);
}

/** What shows of a chart `shown` cells wide, `back` cells short of the end of what is drawn, or moved
 *  just as far as brings `time` into it. */
export function seenOf(edges: readonly number[], shown: number, back: number, time: number | null): Span {
  const at = time === null ? null : indexAt(edges, time);
  let first = edges.length - 1 - shown - back;
  if (time !== null && at !== null) {
    if (time < cellTime(edges, first)) first = at;
    else if (time >= cellTime(edges, first + shown)) first = at + 1 - shown;
  }
  return { from: cellTime(edges, first), to: cellTime(edges, first + shown) };
}

/** The first and last slot of `run` begun in `view`, or null for none. */
export function slotsWithin({ first, starts }: SlotRun, { from, to }: Span): [number, number] | null {
  const begun = starts.slice(0, -1).flatMap((start, index) => (start >= from && start < to ? [index] : []));
  return begun.length === 0 ? null : [first + begun[0], first + begun[begun.length - 1]];
}

/** One chart: each step's mean and its highest reading, in the unit shown, or each slot's own figure
 *  as both. */
export interface Track {
  /** When each step or slot begins, and the last ends. */
  edges: readonly number[];
  mean: (number | null)[];
  high: (number | null)[];
  /** The newest reading of the window. */
  latest: number | null;
  /** The slot of each step's highest, for a block's figure. */
  highSlot: (number | null)[] | null;
  average: number;
  /** `slot` for a block's figure alone. */
  peak: { value: number; time: number; slot: number | null };
}

/** The last value that is one. */
export const latestOf = (values: readonly (number | null)[]): number | null =>
  values.reduce<number | null>((held, value) => value ?? held, null);

export const evenEdges = (from: number, step: number, count: number): number[] =>
  Array.from({ length: count + 1 }, (_, index) => from + index * step);

const scaled = (values: readonly (number | null)[], scale: number): (number | null)[] =>
  values.map((value) => (value === null ? null : value * scale));

/** Null where the window holds no reading of the figure. By the slot where there is a `run`. */
export function slotTrack(chart: SlotChart, figure: Figure, run: SlotRun | null = null): Track | null {
  const index = chart.series.findIndex((entry) => entry.key === figure.key);
  const held = chart.series[index];
  if (!held || held.average === null || held.peak === null) return null;
  const average = held.average * figure.scale;
  const peak = { value: held.peak.value * figure.scale, time: held.peak.at, slot: held.peak.slot };
  const each = run && chart.each?.values[index];
  if (run && each) {
    const values = scaled(each, figure.scale);
    const inWindow = values.map((value, at) => (run.starts[at] >= chart.from && run.starts[at] < chart.to ? value : null));
    // A step's share of slots skipped is no more than what one slot of it reads.
    const above = inWindow.findIndex((value) => value !== null && value > peak.value);
    return {
      edges: run.starts,
      mean: values,
      high: values,
      latest: latestOf(inWindow),
      highSlot: null,
      average,
      peak: above < 0 ? peak : { value: inWindow[above] ?? 0, time: run.starts[above], slot: run.first + above },
    };
  }
  const mean = scaled(held.mean, figure.scale);
  return {
    edges: evenEdges(chart.from, chart.step_ms, mean.length),
    mean,
    high: scaled(held.max, figure.scale),
    latest: latestOf(mean),
    highSlot: held.max_slot,
    average,
    peak,
  };
}

/** The readings drift past the second, so one second in a few hundred has none of its own. */
function bridged(values: (number | null)[]): (number | null)[] {
  return values.map((value, index) =>
    value === null && (values[index + 1] ?? null) !== null ? (values[index - 1] ?? null) : value,
  );
}

/** Null where the window holds no reading of the figure. */
export function hostTrack(range: HostRange, figure: Figure): Track | null {
  const held = range.series.find((entry) => entry.key === figure.key);
  if (!held) return null;
  const mean = scaled(held.mean, figure.scale);
  const high = scaled(held.max, figure.scale);
  const real = mean.filter((value) => value !== null);
  if (real.length === 0) return null;
  let peak: Track["peak"] = { value: -Infinity, time: range.from, slot: null };
  high.forEach((value, index) => {
    // The step's middle, as its start can be the step before once the window moves on.
    if (value !== null && value > peak.value) {
      peak = { value, time: range.from + (index + 0.5) * range.step_ms, slot: null };
    }
  });
  // A count is not carried over: it would show drops twice.
  const isBridged = range.step_ms === SECOND && figure.key !== "udp_drops";
  const drawn = (values: (number | null)[]): (number | null)[] => (isBridged ? bridged(values) : values);
  return {
    edges: evenEdges(range.from, range.step_ms, mean.length),
    mean: drawn(mean),
    high: drawn(high),
    latest: latestOf(mean),
    highSlot: null,
    average: real.reduce((sum, value) => sum + value, 0) / real.length,
    peak,
  };
}

/** The track with its latest from before `page`, and its highest from there back to `from`. */
export function counted(track: Track, from: number, page: number): Track {
  const { edges, mean } = track;
  const latest = latestOf(mean.filter((_, index) => edges[index] < page));
  return { ...track, latest, peak: peakIn(track, from, page) };
}

function peakIn(track: Track, from: number, page: number): Track["peak"] {
  if (track.peak.time >= from && track.peak.time < page) return track.peak;
  const { edges, high, highSlot } = track;
  let peak: Track["peak"] | null = null;
  high.forEach((value, index) => {
    if (value === null || edges[index] < from || edges[index] >= page || (peak !== null && value <= peak.value)) return;
    peak = { value, time: (edges[index] + edges[index + 1]) / 2, slot: highSlot?.[index] ?? null };
  });
  return peak ?? track.peak;
}

/** One of the machine's figures, from the blocks where they are to be read and have it. */
export function sharedTrack(host: HostRange | null, slots: SlotChart | null, figure: Figure, run: SlotRun | null): Track | null {
  const isBlocks = figure.blocks === "always" || (figure.blocks === "close" && run !== null);
  return (slots && isBlocks ? slotTrack(slots, figure, run) : null) ?? (host && hostTrack(host, figure));
}

/** The most figures one `host.range` answers. */
const HOST_FIGURES = 3;

/** The figures in as many requests as the server's limit takes. */
export function hostRequests(figures: readonly Figure[]): string[][] {
  const keys = figures.map(({ key }) => key);
  return Array.from({ length: Math.ceil(keys.length / HOST_FIGURES) }, (_, index) =>
    keys.slice(index * HOST_FIGURES, (index + 1) * HOST_FIGURES),
  );
}

/** How far past the highest mean, or the usual step's highest, the axis reaches for a lone reading. */
const MEAN_REACH = 4;
const HIGH_REACH = 2;

/** The value nine steps in ten are at or under. */
function usual(values: readonly (number | null)[]): number {
  const held = values.filter((value) => value !== null).sort((a, b) => a - b);
  return held[Math.floor(held.length * 0.9)] ?? 0;
}

/** The axis top, a round figure at or above `highest` unless that would flatten the line. `cut` is the
 *  highest value drawn where the axis stops short of it. */
function axis(highest: number, limit: number): { top: number; cut: number | null } {
  const top = ceiling(limit > 0 ? Math.min(limit, highest) : highest);
  return { top, cut: highest > top ? highest : null };
}

/** The axis of a line under the shade of its steps' highest readings. */
export function reach(track: Track): { top: number; cut: number | null } {
  const mean = Math.max(...track.mean.map((value) => value ?? 0));
  return axis(track.peak.value, Math.max(mean * MEAN_REACH, usual(track.high) * HIGH_REACH));
}

/** The axis of a line drawn alone. */
export function reachOfLine({ mean }: Track): { top: number; cut: number | null } {
  return axis(Math.max(...mean.map((value) => value ?? 0)), usual(mean) * HIGH_REACH);
}

/** The axis of bars, none of them cut. */
export function reachOfBars({ peak }: Track): { top: number; cut: number | null } {
  return { top: ceiling(peak.value), cut: null };
}

/** Where an arrow key puts the moment read: the middle of the step or slot `by` on from the one
 *  holding `time`, or as far past those drawn. */
export function steppedTo(edges: readonly number[], time: number, by: number): number {
  const last = edges.length - 2;
  const index = indexAt(edges, time);
  if (index === null || index + by < 0 || index + by > last) return time + by * (edges[last + 1] - edges[last]);
  return (edges[index + by] + edges[index + by + 1]) / 2;
}

/** The step holding `time`, or null where the steps do not cover it. */
export function stepAt(from: number, step: number, count: number, time: number): number | null {
  const index = Math.floor((time - from) / step);
  return index >= 0 && index < count ? index : null;
}

/** The window ending at `now`, its end rounded up to a whole step so the steps stay put as it moves. */
export function spanAt(window: ChartWindow, now: number): { from: number; to: number } {
  const to = Math.ceil(now / window.step) * window.step;
  return { from: to - window.millis, to };
}

const LEAST_WAIT = 2 * SECOND;
const MOST_WAIT = 10 * SECOND;

/** Whether to read again: when the window has moved on, or, live, once its newest step has filled some more. */
export function isDue(
  last: { to: number; at: number } | null,
  to: number,
  now: number,
  live: boolean,
  step: number,
): boolean {
  if (last === null || last.to !== to) return true;
  return live && now - last.at >= Math.min(MOST_WAIT, Math.max(LEAST_WAIT, step));
}

/** Where the slider is aimed; `"now"` follows the clock, and let go there the page is live. */
export type Aim = number | "now";

/** How far along the slider a moment is, from 0 to 1. */
export function placed(moment: number, start: number, now: number): number {
  return now > start ? Math.min(1, Math.max(0, (moment - start) / (now - start))) : 1;
}

/** A dragged slider's moment, or now within a pixel of its `travel` or a second of the end. */
export function aimedAt(moment: number, start: number, now: number, travel: number): Aim {
  const pixel = travel > 0 ? (now - start) / travel : 0;
  return now - moment <= Math.max(SECOND, pixel) ? "now" : moment;
}

const KEY_STEPS: Record<string, number> = {
  ArrowRight: 1,
  ArrowUp: 1,
  ArrowLeft: -1,
  ArrowDown: -1,
  PageDown: 10,
  PageUp: -10,
  Home: -Infinity,
  End: Infinity,
};

/** Where a key moves the slider, by the charts' steps; null for a key that does not. */
export function keyedTo(key: string, at: number, start: number, now: number, step: number): Aim | null {
  if (!Object.hasOwn(KEY_STEPS, key)) return null;
  const next = at + KEY_STEPS[key] * step;
  return next >= now ? "now" : Math.max(start, next);
}
