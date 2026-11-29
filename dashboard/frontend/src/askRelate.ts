/** How one series goes with another: a reading of each per block, or per step where a host series
 *  is one of them, and the figures the page works out from those pairs. It says how closely they
 *  move together, never that one causes the other. */

import { amount, bucket, figure, type Bins, type HostRange, type HostSeries, type Series, type SlotSeries } from "./ask";
import type { Figure } from "./askFigures";
import type { OwnReading } from "./askOwn";
import type { WireRow } from "./slotHistory";

export interface Pair {
  x: number;
  y: number;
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
  for (const [time, row] of rows) {
    if (time < from || time >= to) continue;
    const across = x.read(row);
    const up = y.read(row);
    if (across !== null && up !== null) pairs.push({ x: across, y: up });
  }
  return pairs;
}

/** One pair per host step: a per-slot series is first put in the host's own steps. */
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
    return bucket(rows, series, range.from, range.to, steps)?.values ?? null;
  };
  const across = binsOf(x);
  const up = binsOf(y);
  if (!across || !up) return [];
  const pairs: Pair[] = [];
  for (let index = 0; index < Math.min(across.length, up.length); index += 1) {
    const a = across[index];
    const b = up[index];
    if (a !== null && b !== null) pairs.push({ x: a, y: b });
  }
  return pairs;
}

/** Our blocks' readings of two series, joined by slot. */
export function ownPairs(x: readonly OwnReading[], y: readonly OwnReading[]): Pair[] {
  const ups = new Map(y.map((reading) => [reading.slot, reading.value]));
  return x.flatMap((reading) => {
    const up = ups.get(reading.slot);
    return up === undefined ? [] : [{ x: reading.value, y: up }];
  });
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

/** How closely two series move together, in words. */
export function strength(r: number): string {
  const size = Math.abs(r);
  if (size < 0.1) return "no clear link";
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

const withUnit = (value: number, unit: string): string => `${amount(value, unit)}${unit ? ` ${unit}` : ""}`;

/** Lower case for a label inside a sentence, but for a leading acronym. */
const inSentence = (label: string): string =>
  /^[A-Z][a-z]/.test(label) ? label.charAt(0).toLowerCase() + label.slice(1) : label;

/** The figure above a scatter: how closely the two move, the trend, and the medians at either end. */
export function relateFigure(
  related: Relation,
  x: Series,
  y: Series,
  context: { window: string; by: PairedBy },
): Figure | { unfit: string } {
  const things = context.by === "block" ? "blocks" : "steps";
  if (related.count < MIN_PAIRS) {
    return { unfit: `Too few ${things} hold both readings ${context.window} to compare them.` };
  }
  const xUnit = context.by === "block" ? blockUnit(x) : x.unit;
  const yUnit = context.by === "block" ? blockUnit(y) : y.unit;
  const label = `${y.label} against ${inSentence(x.label)}, ${context.window}`;
  if (related.r === null || related.slope === null) {
    return {
      label,
      value: "no spread to compare",
      detail: `${figure(related.count)} ${things}; one of the two holds the same value throughout`,
      warn: false,
    };
  }
  const xs = related.bands;
  const spread = xs.length > 0 ? xs[xs.length - 1].to - xs[0].from : 0;
  const step = trendStep(spread);
  const change = related.slope * step;
  const trend =
    Math.abs(related.r) < 0.1
      ? null
      : `about ${withUnit(Math.abs(change), yUnit)} ${change >= 0 ? "more" : "less"} per ${figure(step)} ${xUnit === "per block" ? inSentence(x.label) : xUnit}`;
  const ends =
    xs.length === 4
      ? `median ${withUnit(xs[0].median, yUnit)} in the lowest quarter by ${inSentence(x.label)}, ${withUnit(xs[3].median, yUnit)} in the highest`
      : null;
  return {
    label,
    value: `r = ${related.r.toFixed(2)}, ${strength(related.r)}`,
    detail: [trend, ends, `${figure(related.count)} ${things}`].filter(Boolean).join(" · "),
    warn: false,
  };
}

/** The axis top that leaves out the farthest one in a hundred, unless that cuts little. */
export function axisTop(values: readonly number[]): number {
  if (values.length === 0) return 1;
  const sorted = [...values].sort((a, b) => a - b);
  const max = sorted[sorted.length - 1];
  const high = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))];
  return max > high * 1.5 && high > 0 ? high : max;
}
