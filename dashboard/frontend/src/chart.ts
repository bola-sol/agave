/** What every chart over a window draws with: its figures, its axis and its paths. */

/** The box a chart over a window is drawn in, stretched to the room there is. */
export const PLOT_WIDTH = 1000;
export const PLOT_HEIGHT = 80;

export function figure(value: number): string {
  const size = Math.abs(value);
  const digits = size >= 100 ? 0 : size >= 10 ? 1 : size >= 1 ? 2 : 3;
  return value.toLocaleString("en-US", { maximumFractionDigits: digits });
}

/** The next round figure at or above the highest reading. */
export function ceiling(max: number): number {
  if (max <= 0) return 1;
  const step = 10 ** Math.floor(Math.log10(max));
  const nice = [1, 2, 2.5, 5, 10].find((mult) => mult * step >= max) ?? 10;
  return nice * step;
}

/** A chart's line and the area under it in a `width` by `height` box, each broken where a span has
 *  no reading. A reading alone between two gaps is a line to itself, which a round cap shows. */
export function paths(
  values: readonly (number | null)[],
  top: number,
  width: number,
  height: number,
  /** Where each value stands, from 0 to 1; evenly from edge to edge without it. */
  placed: (index: number) => number = (index) => (values.length > 1 ? index / (values.length - 1) : 0),
): { line: string; area: string } {
  const x = (index: number): string => (placed(index) * width).toFixed(1);
  let line = "";
  let area = "";
  let last: number | null = null;
  let run = 0;
  const close = (): void => {
    if (last === null) return;
    if (run === 1) line += `L${x(last)},${line.slice(line.lastIndexOf(",") + 1)}`;
    area += `L${x(last)},${height}Z`;
  };
  values.forEach((value, index) => {
    if (value === null) {
      close();
      last = null;
      run = 0;
      return;
    }
    const point = `${x(index)},${(height - (value / top) * height).toFixed(1)}`;
    line += `${last === null ? "M" : "L"}${point}`;
    area += last === null ? `M${x(index)},${height}L${point}` : `L${point}`;
    last = index;
    run += 1;
  });
  close();
  return { line, area };
}

/** A stroke up from the base in the middle of each step that has something to show. */
export function bars(values: readonly (number | null)[], top: number, width: number, height: number): string {
  const step = width / values.length;
  return values
    .map((value, index) =>
      value === null || value <= 0
        ? ""
        : `M${((index + 0.5) * step).toFixed(1)},${height}V${(height - (value / top) * height).toFixed(1)}`,
    )
    .join("");
}

/** The part of a cell left clear beside its block. */
const CLEAR = 0.18;

/** A block up from the base in each of the evenly spaced cells that has something to show, no taller
 *  than the box. */
export function blocks(values: readonly (number | null)[], top: number, width: number, height: number): string {
  const cell = width / values.length;
  return values
    .map((value, index) => {
      if (value === null || value <= 0) return "";
      const left = (index + CLEAR / 2) * cell;
      const up = height - (Math.min(value, top) / top) * height;
      return `M${left.toFixed(2)},${height}V${up.toFixed(1)}h${(cell * (1 - CLEAR)).toFixed(2)}V${height}Z`;
    })
    .join("");
}
