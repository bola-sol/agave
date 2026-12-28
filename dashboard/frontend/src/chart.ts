/** What every chart over a window draws with: its figures, its axis and its paths. */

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
): { line: string; area: string } {
  const step = values.length > 1 ? width / (values.length - 1) : 0;
  const x = (index: number): string => (index * step).toFixed(1);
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
