/** How one series goes with another: a reading of each per block, or per step where a host series
 *  is one of them, and the figures the page works out from those pairs. It says how closely they
 *  move together, never that one causes the other. */

import {
  amount,
  bucket,
  inSentence,
  wholeSpans,
  type Bins,
  type HostSeries,
  type Series,
  type SlotSeries,
} from "./ask";
import type { Figure } from "./askFigures";
import type { OwnReading } from "./askOwn";
import { figure } from "./chart";
import type { WireRow } from "./slotHistory";
import type { HostRange } from "./types";

export interface Pair {
  x: number;
  y: number;
  /** The block's slot, where a pair is one block. */
  slot?: number;
  /** When the block began or the step starts. */
  time?: number;
}

/** What a pair stands for: one block, or one span of host readings. */
export type PairedBy = "block" | "step";

/** A series' unit for one block: a rate's per-block count, otherwise its own unit less "per block". */
export function blockUnit(series: Series): string {
  if (series.source === "host") return series.unit;
  return series.rate ? "per block" : series.unit.replace(/ per block$/, "");
}

/** One pair per block in the window that holds both readings. */
export function blockPairs(
  rows: readonly (readonly [number, WireRow, number?])[],
  x: SlotSeries,
  y: SlotSeries,
  from: number,
  to: number,
): Pair[] {
  const pairs: Pair[] = [];
  for (const [time, row, slot] of rows) {
    if (time < from || time >= to) continue;
    const across = x.read(row);
    const up = y.read(row);
    if (across !== null && up !== null) pairs.push({ x: across, y: up, slot, time });
  }
  return pairs;
}

/** One pair per host step. A per-slot series is first put in the host's own steps, a rate's
 *  part-filled spans left out as its chart leaves them. */
export function stepPairs(
  rows: readonly (readonly [number, WireRow, number?])[] | null,
  range: HostRange,
  x: Series,
  y: Series,
  hostBins: (range: HostRange, series: HostSeries) => Bins | null,
): Pair[] {
  const steps = range.series[0]?.mean.length ?? 0;
  if (steps === 0) return [];
  const binsOf = (series: Series): (number | null)[] | null => {
    if (series.source === "host") return hostBins(range, series)?.values ?? null;
    if (!rows) return null;
    const bins = bucket(rows, series, range.from, range.to, steps);
    if (!bins) return null;
    return series.rate ? wholeSpans(bins) : bins.values;
  };
  const across = binsOf(x);
  const up = binsOf(y);
  if (!across || !up) return [];
  const pairs: Pair[] = [];
  for (let index = 0; index < Math.min(across.length, up.length); index += 1) {
    const a = across[index];
    const b = up[index];
    if (a !== null && b !== null) pairs.push({ x: a, y: b, time: range.from + index * range.step_ms });
  }
  return pairs;
}

/** Our blocks' readings of two series, joined by slot. */
export function ownPairs(x: readonly OwnReading[], y: readonly OwnReading[]): Pair[] {
  const ups = new Map(y.map((reading) => [reading.slot, reading.value]));
  return x.flatMap((reading) => {
    const up = ups.get(reading.slot);
    return up === undefined ? [] : [{ x: reading.value, y: up, slot: reading.slot, time: reading.time ?? undefined }];
  });
}

/** One axis: where it starts and ends. */
export interface Axis {
  low: number;
  top: number;
}

/** The far edge leaves out the farthest one in a hundred when that is well past the rest. */
function edge(sorted: readonly number[]): number {
  const max = sorted[sorted.length - 1];
  const high = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))];
  return max > high * 1.5 && high > 0 ? high : max;
}

/** A round step for an axis spanning `spread`. */
function roundStep(spread: number): number {
  if (!(spread > 0)) return 1;
  const power = 10 ** Math.floor(Math.log10(spread));
  return ([1, 2, 2.5, 5, 10].find((mult) => mult * power >= spread) ?? 10) * power;
}

/** An axis over the values: from nought, or from a round figure below the lowest where every value
 *  sits in the top quarter, to a round figure at or over the far edge. */
export function axisOf(values: readonly number[]): Axis {
  if (values.length === 0) return { low: 0, top: 1 };
  const sorted = [...values].sort((a, b) => a - b);
  const far = edge(sorted);
  const least = Math.max(0, sorted[0]);
  if (least > far * 0.75 && far > least) {
    const unit = 10 ** Math.floor(Math.log10(far - least));
    const low = Math.floor(least / unit) * unit;
    return { low, top: low + roundStep(far - low) };
  }
  return { low: 0, top: far > 0 ? roundStep(far) : 1 };
}

/** The pairs inside both axes, which the figures use, and how many fall outside. */
export function within(pairs: readonly Pair[], x: Axis, y: Axis): { kept: Pair[]; outside: number } {
  const kept = pairs.filter((pair) => pair.x >= x.low && pair.x <= x.top && pair.y >= y.low && pair.y <= y.top);
  return { kept, outside: pairs.length - kept.length };
}

export interface Band {
  from: number;
  to: number;
  median: number;
}

export interface Relation {
  count: number;
  /** Pearson's r, or null where either series holds one value only. */
  r: number | null;
  /** Least squares: y = slope · x + intercept. */
  slope: number | null;
  intercept: number | null;
  /** The pairs in four groups of equal count by x, with the median y of each. */
  bands: Band[];
}

/** The least pairs worth a figure. */
export const MIN_PAIRS = 8;

function median(sorted: readonly number[]): number {
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

export function relation(pairs: readonly Pair[]): Relation {
  const count = pairs.length;
  if (count < 2) return { count, r: null, slope: null, intercept: null, bands: [] };
  let sumX = 0;
  let sumY = 0;
  for (const pair of pairs) {
    sumX += pair.x;
    sumY += pair.y;
  }
  const meanX = sumX / count;
  const meanY = sumY / count;
  let xx = 0;
  let yy = 0;
  let xy = 0;
  for (const pair of pairs) {
    const dx = pair.x - meanX;
    const dy = pair.y - meanY;
    xx += dx * dx;
    yy += dy * dy;
    xy += dx * dy;
  }
  const slope = xx > 0 ? xy / xx : null;
  const r = xx > 0 && yy > 0 ? Math.max(-1, Math.min(1, xy / Math.sqrt(xx * yy))) : null;
  const sorted = [...pairs].sort((a, b) => a.x - b.x);
  const groups = count >= MIN_PAIRS ? 4 : 1;
  const bands: Band[] = [];
  for (let group = 0; group < groups; group += 1) {
    const part = sorted.slice(Math.floor((group * count) / groups), Math.floor(((group + 1) * count) / groups));
    if (part.length === 0) continue;
    bands.push({
      from: part[0].x,
      to: part[part.length - 1].x,
      median: median(part.map((pair) => pair.y).sort((a, b) => a - b)),
    });
  }
  return { count, r, slope, intercept: slope === null ? null : meanY - slope * meanX, bands };
}

/** How closely two series move together, in words. An r that chance alone could give over this
 *  many pairs, about two over the root of the count, is no clear link. */
export function strength(r: number, count: number): string {
  const size = Math.abs(r);
  if (size < 0.1 || size < 2 / Math.sqrt(count)) return "no clear link";
  const kind = size < 0.3 ? "a weak" : size < 0.6 ? "a moderate" : "a strong";
  return `${kind} ${r > 0 ? "link" : "inverse link"}`;
}

/** A round step of x to give the trend per: about a quarter of the spread, at 1, 2 or 5 times a
 *  power of ten. */
export function trendStep(spread: number): number {
  if (!(spread > 0)) return 1;
  const quarter = spread / 4;
  const power = 10 ** Math.floor(Math.log10(quarter));
  return ([1, 2, 5, 10].find((mult) => mult * power >= quarter) ?? 10) * power;
}

/** A unit as a step or axis names it: "ms per block" as "ms", "percent of the busiest disk" as
 *  "percent". Null for a bare count per second or block, or an average, which the series' own name
 *  says better: "per 500 transactions", not "per 500 per second". */
export function measureOf(unit: string): string | null {
  const bare = unit.replace(/ per block$/, "").replace(/^percent of .*$/, "percent");
  return bare === "" || /^per /.test(bare) || /average$/.test(bare) ? null : bare;
}

/** A small step keeps two significant digits, so 0.0002 SOL is not shown as nought. */
const stepText = (step: number): string =>
  step < 1 ? step.toLocaleString("en-US", { maximumSignificantDigits: 2 }) : figure(step);

const withUnit = (value: number, unit: string): string => `${amount(value, unit)}${unit ? ` ${unit}` : ""}`;

/** What the figure is over: its names for the two series and what a pair is. */
export interface RelateContext {
  window: string;
  by: PairedBy;
  /** The series as their figures name them, where they differ from the labels, as for our blocks. */
  names?: { x: string; y: string };
  ours?: boolean;
  /** Pairs past the axes, which the figures leave out. */
  outside: number;
}

/** The figure above a scatter: how closely the two move, the trend, and the medians at either end. */
export function relateFigure(related: Relation, x: Series, y: Series, context: RelateContext): Figure | { unfit: string } {
  const things = context.by === "step" ? "steps" : context.ours ? "of our blocks" : "blocks";
  if (related.count < MIN_PAIRS) {
    return { unfit: `Too few ${context.by === "step" ? "steps" : "blocks"} hold both readings ${context.window} to compare them.` };
  }
  const xName = inSentence(context.names?.x ?? x.label);
  const yName = context.names?.y ?? y.label;
  const xUnit = context.by === "block" ? blockUnit(x) : x.unit;
  const yUnit = context.by === "block" ? blockUnit(y) : y.unit;
  const label = `${yName} against ${xName}, ${context.window}`;
  const counted = [`${figure(related.count)} ${things}`, context.outside > 0 ? `${figure(context.outside)} past the axes left out` : null];
  if (related.r === null || related.slope === null) {
    return {
      label,
      value: "no spread to compare",
      detail: ["one of the two holds the same value throughout", ...counted].filter(Boolean).join(" · "),
      warn: false,
    };
  }
  const words = strength(related.r, related.count);
  const bands = related.bands;
  const spread = bands.length > 0 ? bands[bands.length - 1].to - bands[0].from : 0;
  const step = trendStep(spread);
  const change = related.slope * step;
  const per = `${stepText(step)} ${measureOf(xUnit) ?? xName}`;
  const trend =
    words === "no clear link" ? null : `about ${withUnit(Math.abs(change), yUnit)} ${change >= 0 ? "more" : "less"} per ${per}`;
  const ends =
    bands.length === 4
      ? `median ${withUnit(bands[0].median, yUnit)} in the lowest quarter by ${xName}, ${withUnit(bands[3].median, yUnit)} in the highest`
      : null;
  const r = Math.abs(related.r) < 0.005 ? 0 : related.r;
  return {
    label,
    value: `r = ${r.toFixed(2)}, ${words}`,
    detail: [trend, ends, ...counted].filter(Boolean).join(" · "),
    warn: false,
  };
}

/** The trend segment inside the plot, in axis units, or null where it misses the plot. */
export function trendSegment(
  slope: number,
  intercept: number,
  x: Axis,
  y: Axis,
): { x1: number; y1: number; x2: number; y2: number } | null {
  const at = (value: number): number => slope * value + intercept;
  let x1 = x.low;
  let x2 = x.top;
  if (slope !== 0) {
    // Where the line crosses the bottom and the top of the plot.
    const a = (y.low - intercept) / slope;
    const b = (y.top - intercept) / slope;
    x1 = Math.max(x1, Math.min(a, b));
    x2 = Math.min(x2, Math.max(a, b));
  } else if (intercept < y.low || intercept > y.top) {
    return null;
  }
  if (!(x2 > x1)) return null;
  return { x1, y1: at(x1), x2, y2: at(x2) };
}
