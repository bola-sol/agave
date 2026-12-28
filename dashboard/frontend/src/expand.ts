/** The expanded view of a panel: its figures over a window, a chart each on one time axis. */

import { ceiling, figure as amount } from "./chart";
import type { HostRange, SkippedTurn, SlotChart, TopBlock } from "./types";

export type Expandable = "slots" | "replay" | "network" | "machine" | "transactions";

export const EXPANDABLE: readonly Expandable[] = ["slots", "replay", "network", "machine", "transactions"];

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

export interface ChartWindow {
  label: string;
  millis: number;
  /** Divides the window, and for the machine's readings is whole ten-second bins. */
  step: number;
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
  /** A count per step, most of them nought, drawn as bars. */
  bars?: boolean;
  /** Its heading in the list of blocks, where the label alone would lack its unit. */
  column?: string;
  /** Told by a circle for each slot of the turn. */
  circles?: boolean;
  /** What follows the figure where its unit is not beside it. */
  suffix?: string;
}

/** The blocks listed, highest first by the first of `figures`, which also picks each step's block. */
interface Ranked {
  /** Lists the latest skipped turns instead, each step's slot being its first one skipped. */
  turns?: boolean;
  count: number;
  heading: string;
  /** Said before the slot of a step's highest block. */
  here: string;
  figures: readonly Figure[];
}

export interface Panel {
  title: string;
  windows: readonly ChartWindow[];
  /** The window it opens on. */
  opens: ChartWindow;
  /** Read from the machine's history, drawn first. */
  host: readonly Figure[];
  /** Read from the blocks'. */
  slots: readonly Figure[];
  ranked: Ranked | null;
  /** Said under the charts, after what the line and the shade are. */
  note?: string;
}

/** As the network card counts them. */
const PER_MIB = 1 / 2 ** 20;
const PER_GIB = 1 / 2 ** 30;
const PER_SOL = 1 / 1e9;

const HOUR_WINDOW: ChartWindow = { label: "1 hour", millis: HOUR, step: 20 * SECOND };
const SIX_HOURS: ChartWindow = { label: "6 hours", millis: 6 * HOUR, step: 2 * MINUTE };
const REPLAY_QUARTER: ChartWindow = { label: "15 min", millis: 15 * MINUTE, step: 5 * SECOND };
const HOST_QUARTER: ChartWindow = { label: "15 min", millis: 15 * MINUTE, step: 10 * SECOND };
const DAY: ChartWindow = { label: "1 day", millis: 24 * HOUR, step: 6 * MINUTE };
/** All the server holds of the once-a-second readings. */
const TWO_DAYS: ChartWindow = { label: "2 days", millis: 48 * HOUR, step: 12 * MINUTE };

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

export const PANELS: Record<Expandable, Panel> = {
  slots: {
    title: "Slots over time",
    windows: [HOUR_WINDOW, SIX_HOURS, DAY],
    opens: DAY,
    host: [
      { key: "slot_time", label: "Slot time", unit: "ms a slot", scale: 1 / 1_000_000, tone: "good" },
      { key: "finality_from_leader", label: "Leader to finalized here", unit: "ms", scale: 1 / 1_000, tone: "sky" },
      { key: "behind_cluster", label: "Behind the cluster", unit: "blocks", scale: 1, tone: "lavender" },
    ],
    slots: [
      { key: "skipped", label: "Skipped", unit: "slots", scale: 1, tone: "bad", bars: true },
      { ...REPAIRED, tone: "apricot" },
    ],
    ranked: {
      turns: true,
      count: 5,
      heading: "Latest skipped turns in this window",
      here: "skipped here: ",
      figures: [
        { key: "skipped", label: "Skipped", unit: "slots", scale: 1, tone: "bad", circles: true },
        { key: "gap_ms", label: "Time without a block", unit: "ms", scale: 1, tone: "good", suffix: " ms" },
      ],
    },
  },
  replay: {
    title: "Replay over time",
    windows: [{ label: "5 min", millis: 5 * MINUTE, step: 2 * SECOND }, REPLAY_QUARTER, HOUR_WINDOW, SIX_HOURS],
    opens: REPLAY_QUARTER,
    host: [],
    slots: REPLAY_FIGURES,
    ranked: {
      count: 5,
      heading: "Slowest blocks in this window",
      here: "slowest here: ",
      figures: REPLAY_FIGURES,
    },
  },
  network: {
    title: "Host network over time",
    windows: [HOST_QUARTER, HOUR_WINDOW, SIX_HOURS],
    opens: HOUR_WINDOW,
    host: [
      { key: "net_in", label: "In", unit: "MB a second", scale: PER_MIB, tone: "sky" },
      { key: "net_out", label: "Out", unit: "MB a second", scale: PER_MIB, tone: "apricot" },
      { key: "udp_drops", label: "Dropped packets", unit: "a second", scale: 1, tone: "lavender" },
    ],
    slots: [REPAIRED],
    ranked: null,
  },
  machine: {
    title: "Machine over time",
    windows: [HOST_QUARTER, HOUR_WINDOW, SIX_HOURS, TWO_DAYS],
    opens: SIX_HOURS,
    host: [
      { key: "cpu", label: "CPU busy", unit: "% of all cores", scale: 100, tone: "sky" },
      { key: "memory", label: "Memory in use", unit: "GB", scale: PER_GIB, tone: "lavender" },
      { key: "disk_busy", label: "Busiest disk", unit: "% busy", scale: 100, tone: "apricot" },
      { key: "disk_used", label: "Fullest filesystem", unit: "% used", scale: 100, tone: "rose" },
    ],
    slots: [REPLAY_TIME],
    ranked: null,
  },
  transactions: {
    title: "Transactions over time",
    windows: [HOST_QUARTER, HOUR_WINDOW, SIX_HOURS, TWO_DAYS],
    opens: HOUR_WINDOW,
    host: [
      { key: "tps", label: "Transactions", unit: "a second", scale: 1, tone: "sky" },
      { key: "failed_tps", label: "Failed", unit: "a second", scale: 1, tone: "bad" },
    ],
    slots: [COMPUTE, FEES, TIPS],
    ranked: {
      count: 5,
      heading: "Busiest blocks in this window",
      here: "busiest here: ",
      figures: [
        { key: "transactions", label: "Transactions", unit: "a block", scale: 1, tone: "sky" },
        { key: "failed", label: "Failed", unit: "a block", scale: 1, tone: "bad" },
        FEES,
        TIPS,
      ],
    },
    note: "Fees and tips: the average alone, tips before Jito's cut.",
  },
};

const untipped = (figures: readonly Figure[]): readonly Figure[] => figures.filter((figure) => figure !== TIPS);
const { transactions: tipped } = PANELS;
const UNTIPPED: Panel = {
  ...tipped,
  slots: untipped(tipped.slots),
  ranked: tipped.ranked && { ...tipped.ranked, figures: untipped(tipped.ranked.figures) },
  note: "Fees: the average alone.",
};

/** The panel as this validator can fill it: one that does not know the tip accounts has no tips to chart. */
export function panelOf(key: Expandable, hasTips: boolean): Panel {
  return key === "transactions" && !hasTips ? UNTIPPED : PANELS[key];
}

/** What `slot.chart` is asked for: the ranking figure or the skips first, then every other one shown, each once. */
export function slotKeys({ ranked, slots }: Panel): string[] {
  const listed = ranked === null || ranked.turns ? [] : ranked.figures;
  return [...new Set([...listed, ...slots].map(({ key }) => key))];
}

/** A row of the panel's list: a block, or a turn with slots skipped. */
export interface Listed extends TopBlock {
  turn?: SkippedTurn["turn"];
}

/** What the panel lists of an answer, and the figure each value of a row is. */
export function listed({ ranked }: Panel, chart: SlotChart): { keys: string[]; rows: Listed[] } {
  return ranked?.turns
    ? {
        keys: ["gap_ms"],
        rows: chart.skipped_turns.map(({ slot, at, turn, gap_ms }) => ({ slot, at, turn, values: [gap_ms] })),
      }
    : { keys: chart.series.map(({ key }) => key), rows: chart.top };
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

/** A value already in the figure's unit, as the charts and the list print it. */
export function valueText({ sol }: Figure, value: number): string {
  return sol && Math.abs(value) < 1
    ? value.toLocaleString("en-US", { maximumSignificantDigits: 3 })
    : amount(value);
}

/** One chart: each step's mean and its highest reading, in the unit shown. */
export interface Track {
  from: number;
  step: number;
  mean: (number | null)[];
  high: (number | null)[];
  /** The slot of each step's highest, for a block's figure. */
  highSlot: (number | null)[] | null;
  average: number;
  /** `slot` for a block's figure alone. */
  peak: { value: number; time: number; slot: number | null };
}

const scaled = (values: readonly (number | null)[], scale: number): (number | null)[] =>
  values.map((value) => (value === null ? null : value * scale));

/** Null where the window holds no reading of the figure. */
export function slotTrack(chart: SlotChart, figure: Figure): Track | null {
  const held = chart.series.find((entry) => entry.key === figure.key);
  if (!held || held.average === null || held.peak === null) return null;
  return {
    from: chart.from,
    step: chart.step_ms,
    mean: scaled(held.mean, figure.scale),
    high: scaled(held.max, figure.scale),
    highSlot: held.max_slot,
    average: held.average * figure.scale,
    peak: { value: held.peak.value * figure.scale, time: held.peak.at, slot: held.peak.slot },
  };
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
  return {
    from: range.from,
    step: range.step_ms,
    mean,
    high,
    highSlot: null,
    average: real.reduce((sum, value) => sum + value, 0) / real.length,
    peak,
  };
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

/** The axis of counts drawn as bars, none of them cut. */
export function reachOfBars({ peak }: Track): { top: number; cut: number | null } {
  return { top: ceiling(peak.value), cut: null };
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
