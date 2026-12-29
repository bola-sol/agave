/** Where a popup's charts are zoomed to, and how a moment falls across them. Times are the validator's. */

export interface Span {
  from: number;
  to: number;
}

/** The moments an answer's cells begin, and the one its last ends, spaced evenly across a chart:
 *  one cell where it is drawn by time, a cell each where slots stand side by side. */
export type Axis = readonly number[];

export const lengthOf = ({ from, to }: Span): number => to - from;

/** The last cell begun by `time`, held to the first and last. */
function cellAt(edges: Axis, time: number): number {
  let low = 0;
  let high = edges.length - 2;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (edges[middle] <= time) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** The cell holding `time`, or null where none does. */
export function indexAt(edges: Axis, time: number): number | null {
  return time >= edges[0] && time < edges[edges.length - 1] ? cellAt(edges, time) : null;
}

/** How far along the axis `time` is, from 0 to 1, or past either end at the pace of the cell there. */
export function placeOf(axis: Axis, time: number): number {
  const cell = cellAt(axis, time);
  return (cell + (time - axis[cell]) / (axis[cell + 1] - axis[cell])) / (axis.length - 1);
}

/** The moment `place` stands for, the reverse of `placeOf`. */
export function timeOf(axis: Axis, place: number): number {
  const cells = axis.length - 1;
  const cell = Math.min(cells - 1, Math.max(0, Math.floor(place * cells)));
  return axis[cell] + (place * cells - cell) * (axis[cell + 1] - axis[cell]);
}

/** How long a slot is taken to last where only one of them has a clock. */
const USUAL_SLOT_MS = 200;

/** When each slot begins, and the last ends. One without a clock stands evenly between its
 *  neighbours, as does one clocked later than a slot after it. Null where none has a clock. */
export function slotStarts(at: readonly (number | null)[]): number[] | null {
  const clocked: number[] = [];
  let next = Infinity;
  for (let index = at.length - 1; index >= 0; index -= 1) {
    const time = at[index];
    if (time === null || time >= next) continue;
    next = time;
    clocked.unshift(index);
  }
  if (clocked.length === 0) return null;
  const first = clocked[0];
  const last = clocked[clocked.length - 1];
  const timeAt = (index: number): number => at[index] as number;
  const pace = last > first ? (timeAt(last) - timeAt(first)) / (last - first) : USUAL_SLOT_MS;
  let before = 0;
  return Array.from({ length: at.length + 1 }, (_, index) => {
    if (index <= first) return timeAt(first) - (first - index) * pace;
    if (index >= last) return timeAt(last) + (index - last) * pace;
    while (clocked[before + 1] <= index) before += 1;
    const [left, right] = [clocked[before], clocked[before + 1]];
    return timeAt(left) + ((index - left) / (right - left)) * (timeAt(right) - timeAt(left));
  });
}

/** The closest zoom, in slots: each is then wide enough to point at. */
export const CLOSEST_SLOTS = 64;

/** `view` moved, not cut, to lie within `bounds`. */
export function within(view: Span, bounds: Span): Span {
  const length = Math.min(lengthOf(view), lengthOf(bounds));
  const from = Math.min(bounds.to - length, Math.max(bounds.from, view.from));
  return { from, to: from + length };
}

/** `view` made `by` times as long with `time` kept where it is, no shorter than `least`; null once
 *  it takes in all of `bounds`. */
export function zoomed(view: Span, by: number, time: number, bounds: Span, least: number): Span | null {
  const length = Math.max(least, lengthOf(view) * by);
  if (length >= lengthOf(bounds)) return null;
  const from = time - ((time - view.from) / lengthOf(view)) * length;
  return within({ from, to: from + length }, bounds);
}

export function moved({ from, to }: Span, by: number, bounds: Span): Span {
  return within({ from: from + by, to: to + by }, bounds);
}

/** Whether what `held` spans is enough of `view` to be drawn for it until its own answer comes. */
export function covers(held: Span, view: Span): boolean {
  return Math.min(held.to, view.to) - Math.max(held.from, view.from) >= (lengthOf(view) * 2) / 3;
}

/** An axis as far as `view` shows it. */
export interface Frame {
  /** From 0 to 1 across the chart, or outside that where it does not show. */
  shareOf: (time: number) => number;
  timeOf: (share: number) => number;
  /** Puts what is drawn over the whole axis, `width` wide, in its place. */
  transform: (width: number) => string;
}

export function frameOf(axis: Axis, view: Span): Frame {
  const left = placeOf(axis, view.from);
  const wide = placeOf(axis, view.to) - left;
  return {
    shareOf: (time) => (placeOf(axis, time) - left) / wide,
    timeOf: (share) => timeOf(axis, left + share * wide),
    transform: (width) => `matrix(${1 / wide} 0 0 1 ${(-left / wide) * width} 0)`,
  };
}

/** How long a zoomed stretch is, in words. */
export function lengthText(millis: number): string {
  const seconds = Math.round(millis / 1_000);
  if (seconds < 120) return `${seconds} s`;
  return seconds < 7_200 ? `${(seconds / 60).toFixed(1)} min` : `${(seconds / 3_600).toFixed(1)} h`;
}

/** How a wheel's travel, in pixels, changes the length of what is seen. */
export function wheelFactor(travel: number): number {
  return Math.exp(Math.max(-300, Math.min(300, travel)) * 0.003);
}
