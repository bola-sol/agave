/** Which point of an Ask chart a pointer, a touch or the arrow keys pick. Fractions run from nought
 *  to one across the plot, left to right and top to bottom. */

/** The line's point nearest a fraction across, skipping spans without a reading; none off the
 *  drawing, as over the tick labels beside it. */
export function nearestIndex(fraction: number, values: readonly (number | null)[]): number | null {
  if (values.length === 0 || fraction < 0 || fraction > 1) return null;
  const at = Math.round(fraction * (values.length - 1));
  for (let offset = 0; offset < values.length; offset += 1) {
    if (values[at - offset] != null) return at - offset;
    if (values[at + offset] != null) return at + offset;
  }
  return null;
}

/** The bar under a fraction across, bars spaced evenly; none off the drawing. */
export function barIndex(fraction: number, count: number): number | null {
  if (count === 0 || fraction < 0 || fraction > 1) return null;
  return Math.min(count - 1, Math.floor(fraction * count));
}

/** The point nearest a place on the plot, by distance on screen, or null past `reach` pixels. */
export function nearestPoint(
  x: number,
  y: number,
  points: readonly { x: number; y: number }[],
  size: { width: number; height: number },
  reach = 24,
): number | null {
  let best: number | null = null;
  let bestDistance = reach * reach;
  for (let index = 0; index < points.length; index += 1) {
    const dx = (points[index].x - x) * size.width;
    const dy = (points[index].y - y) * size.height;
    const distance = dx * dx + dy * dy;
    if (distance <= bestDistance) {
      bestDistance = distance;
      best = index;
    }
  }
  return best;
}

/** The next index with a reading `step` places on, held to the ends; from none, the first or last. */
export function stepIndex(current: number | null, step: number, values: readonly (number | null)[]): number | null {
  const has = (index: number): boolean => values[index] != null;
  if (current === null) {
    const order = step > 0 ? values.keys() : [...values.keys()].reverse();
    for (const index of order) if (has(index)) return index;
    return null;
  }
  const direction = Math.sign(step) || 1;
  let index = current;
  let moved = 0;
  let last = current;
  while (moved < Math.abs(step)) {
    index += direction;
    if (index < 0 || index >= values.length) break;
    if (has(index)) {
      last = index;
      moved += 1;
    }
  }
  return last;
}
