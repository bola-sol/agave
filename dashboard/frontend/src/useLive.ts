import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { PLOT_WIDTH } from "./chart";
import { liveKeys, runOf, slotTrack, type Panel } from "./expand";
import { caughtUpAt, liveChart, MARGIN_SLOTS, newestSlot, reachable, slotsAcross } from "./live";
import type { SlotEntry } from "./types";
import type { Drawn } from "./useExpand";
import { useRequests, useStoreInstance } from "./useStore";

/** The newest slots a bar each, redrawn as they change but for while `still`. `width` is the charts',
 *  in pixels. Drawn once with all the page has held either side while `wide`, to be dragged over. Null
 *  for a panel that does not go by the slot, or a page with no slots yet. */
export function useLiveSlots(panel: Panel, on: boolean, still: boolean, wide: boolean, width: () => number): Drawn | null {
  const store = useStoreInstance();
  const live = useRequests();
  const [drawn, setDrawn] = useState<Drawn | null>(null);
  /** What the drags before passed over. */
  const passed = useRef<readonly SlotEntry[]>([]);

  // Before paint, so the window chosen before does not show for a moment.
  useLayoutEffect(() => {
    const figures = panel.live;
    if (!on || figures === undefined) {
      setDrawn(null);
      return;
    }
    if (still && !wide) return;
    let last: { slots: readonly SlotEntry[]; shown: number; caughtUp: number | null } | null = null;
    const draw = (): void => {
      const slots = store.getSlots();
      const shown = slotsAcross(width());
      const caughtUp = caughtUpAt(store.get("summary", "caught_up_time_nanos"), store.get("summary", "behind_cluster"));
      if (last !== null && last.slots === slots && last.shown === shown && last.caughtUp === caughtUp) return;
      last = { slots, shown, caughtUp };
      const edge = newestSlot(slots);
      if (edge === null) return;
      const held = wide ? reachable([slots, passed.current, live.getSlots()], edge, shown) : { slots, margin: MARGIN_SLOTS, last: edge };
      if (wide) passed.current = held.slots;
      const chart = liveChart(held.slots, liveKeys(panel), shown, panel.ranked?.count ?? 0, caughtUp, held.margin, held.last);
      const run = chart && runOf(chart);
      if (chart === null || run === null) return;
      setDrawn({
        from: run.starts[0],
        to: chart.to,
        step: 1_000,
        until: chart.to,
        axis: run.starts,
        run,
        figures,
        tracks: figures.map((figure) => slotTrack(chart, figure, run)),
        host: null,
        slots: chart,
        margin: held.margin,
        wide,
      });
    };
    draw();
    return wide ? undefined : store.subscribe(draw);
  }, [store, live, panel, on, still, wide, width]);

  return drawn;
}

const WORDS_MS = 1_000;

/** `drawn` as it was at most a second ago, for figures that would change too fast to read, or as it
 *  was before it was `held` or drawn wide. */
export function useSlowly(drawn: Drawn | null, held: boolean): Drawn | null {
  const [slow, setSlow] = useState(drawn);
  const taken = useRef(-Infinity);
  const isHeld = held || drawn?.wide === true;
  useLayoutEffect(() => {
    if (isHeld) {
      // What comes after is taken at once.
      taken.current = -Infinity;
      return;
    }
    const take = (): void => {
      taken.current = performance.now();
      setSlow(drawn);
    };
    const wait = taken.current + WORDS_MS - performance.now();
    if (wait <= 0) {
      take();
      return;
    }
    const timer = setTimeout(take, wait);
    return () => clearTimeout(timer);
  }, [drawn, isHeld]);
  // One of other figures has nothing to say of these.
  return slow !== null && slow.figures === drawn?.figures ? slow : drawn;
}

/** How fast the charts close on where they belong, and when they are as good as there, in cells. */
const EASE_MS = 260;
const THERE = 0.02;

export interface Roll {
  /** How many cells short of the end of what is drawn the charts show. */
  back: number;
  /** How far right of its place a chart is drawn, as a part of its width. */
  slid: () => number;
}

/** Slides every `.expand-roll` in `charts` left into place as `edge`, the count of cells to the end of
 *  what is drawn, moves on, or with the clock to the cell `endsAt` gives. While `still` they stay where
 *  they were, but for the `pulled` cells they are dragged back by. */
export function useRoll(
  charts: HTMLElement | null,
  edge: number | null,
  endsAt: (() => number) | null,
  shown: number,
  margin: number,
  still: boolean,
  pulled: number,
  calm: boolean,
): Roll {
  /** The cell the charts were stopped at. */
  const [stop, setStop] = useState<number | null>(null);
  const stopped = useRef<number | null>(null);
  /** The cell they last ended at while still. */
  const left = useRef<number | null>(null);
  const by = useRef(0);
  const was = useRef<number | null>(null);
  const frame = useRef(0);
  const across = useRef(shown);

  useLayoutEffect(() => {
    across.current = shown;
    const place = (): void => {
      const x = shown > 0 ? (by.current / shown) * PLOT_WIDTH : 0;
      charts?.querySelectorAll(".expand-roll").forEach((group) => group.setAttribute("transform", `translate(${x.toFixed(2)} 0)`));
    };
    /** How far right of the end of what is drawn they belong; null while that is of another stretch. */
    const belongs = (): number | null => {
      if (edge === null || endsAt === null) return 0;
      const cells = edge - endsAt();
      return cells > margin ? null : Math.max(0, cells);
    };
    /** `cells` from the end, or straight to where they belong: at first, from too far, or by the slot
     *  while `calm`. */
    const slideFrom = (cells: number): number =>
      (calm && endsAt === null) || was.current === null || cells < 0 || cells > margin ? (belongs() ?? 0) : cells;
    if (edge === null) {
      stopped.current = null;
      left.current = null;
      by.current = 0;
    } else if (still) {
      const short = slideFrom(by.current + edge - (was.current ?? edge));
      stopped.current ??= edge - (endsAt === null ? Math.round(short) : short);
      left.current = stopped.current - pulled;
      by.current = 0;
    } else {
      by.current = slideFrom(left.current === null ? by.current + edge - (was.current ?? edge) : edge - left.current);
      stopped.current = null;
      left.current = null;
    }
    was.current = edge;
    setStop(stopped.current);
    place();
    cancelAnimationFrame(frame.current);
    if (edge === null || still || (endsAt === null && by.current === 0)) return;
    let at = performance.now();
    let off = by.current - (belongs() ?? by.current);
    const step = (now: number): void => {
      const cells = belongs();
      off *= Math.exp(-Math.max(0, now - at) / EASE_MS);
      at = now;
      if (Math.abs(off) < THERE) off = 0;
      // The page has moved elsewhere, and they wait for what is drawn there.
      if (cells !== null) {
        by.current = Math.max(0, cells + off);
        place();
      }
      if (endsAt !== null || off !== 0) frame.current = requestAnimationFrame(step);
    };
    frame.current = requestAnimationFrame(step);
  }, [charts, edge, endsAt, shown, margin, still, pulled, calm]);

  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  const slid = useCallback(() => (across.current > 0 ? by.current / across.current : 0), []);
  return { back: still && stop !== null && edge !== null ? edge - stop + pulled : 0, slid };
}
