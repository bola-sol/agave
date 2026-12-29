import { useCallback, useLayoutEffect, useMemo, useRef, type RefObject } from "react";
import { steppedTo } from "./expand";
import { frameOf, lengthOf, moved, wheelFactor, within, zoomed, type Axis, type Frame, type Span } from "./chartZoom";

/** The moment pointed at, whether a click holds it, and the block it was picked by. */
export interface Pick {
  time: number;
  held: boolean;
  slot?: number;
}

export type OnPick = (next: Pick | null | ((was: Pick | null) => Pick | null)) => void;

/** How long a wheel rests before what it does is decided afresh: scroll the popup or zoom. */
const WHEEL_REST_MS = 400;
const LINE_PX = 32;
/** A trackpad's pinch comes as a wheel with small steps. */
const PINCH_GAIN = 5;
/** How far a press moves before it is a drag. */
const DRAG_PX = 5;
/** The closest two fingers count as, so they never divide by nothing. */
const LEAST_APART = 20;
const KEY_ZOOM = 1.6;

/** What is drawn, as far as the gestures need it. */
export interface Seen {
  axis: Axis;
  view: Span;
  /** The furthest a view reaches. */
  bounds: Span;
  /** The closest zoom, in milliseconds; as long as `bounds` or longer, there is none. */
  least: number;
  pick: Pick | null;
  /** How far right of its place a chart is drawn, as a part of its width. */
  slid?: () => number;
  /** Where a drag moves the page and not the view, told how far, as a part of a chart's width. */
  pull?: { start: () => void; by: (share: number) => void; end: (kept: boolean) => void };
}

export interface Zoom {
  /** One arrow key's move of the moment read along `edges`. */
  onStep: (edges: readonly number[], by: number) => void;
  /** Closer or further round the moment read, or the middle. */
  onKeyZoom: (closer: boolean) => void;
  zoomTo: (time: number, slot?: number) => void;
}

/** Zooms a popup's charts together by wheel, pinch and key, and moves along them by drag. A press
 *  that does neither holds a moment. `charts` holds the charts, within the `popup` that scrolls. */
export function useZoom(
  popup: RefObject<HTMLElement>,
  charts: HTMLElement | null,
  seen: Seen | null,
  onView: (view: Span | null) => void,
  onPick: OnPick,
): Zoom {
  // The gestures come faster than the page draws, so each reads what the last one left.
  const now = useRef(seen);
  useLayoutEffect(() => {
    now.current = seen;
  });

  const show = useCallback(
    (view: Span | null): void => {
      if (now.current === null) return;
      now.current = { ...now.current, view: view ?? now.current.bounds };
      onView(view);
    },
    [onView],
  );

  const zoom = useCallback(
    (by: number, time: number): void => {
      if (now.current === null) return;
      const { view, bounds, least } = now.current;
      show(zoomed(view, by, time, bounds, least));
    },
    [show],
  );

  useLayoutEffect(() => {
    const scroller = popup.current;
    if (charts === null || scroller === null) return;

    const isPlot = (target: EventTarget | null): boolean => target instanceof Element && target.closest(".expand-plot") !== null;
    const box = (): DOMRect | null => {
      const drawn = charts.querySelector(".expand-plot > svg")?.getBoundingClientRect();
      return drawn && drawn.width > 0 ? drawn : null;
    };
    const timeAt = (x: number): number | null => {
      const chart = box();
      if (chart === null || now.current === null) return null;
      const slid = now.current.slid?.() ?? 0;
      const share = Math.min(0.9999, Math.max(0, (x - chart.left) / chart.width) - slid);
      return frameOf(now.current.axis, now.current.view).timeOf(share);
    };
    const isZoomed = (): boolean => now.current !== null && lengthOf(now.current.view) < lengthOf(now.current.bounds) - 1;
    /** Moves along by a part of the chart's width, from `view`. */
    const pan = (view: Span, share: number): void => {
      if (now.current !== null) show(moved(view, share * lengthOf(view), now.current.bounds));
    };

    const wheel = { at: -Infinity, scrolls: false };
    const onWheel = (event: WheelEvent): void => {
      const rested = event.timeStamp - wheel.at >= WHEEL_REST_MS;
      wheel.at = event.timeStamp;
      // A wheel already scrolling the popup is not taken over by a chart that comes under it.
      const isFixed = now.current !== null && now.current.least >= lengthOf(now.current.bounds);
      if (!isPlot(event.target) || isFixed || (!rested && wheel.scrolls && !event.ctrlKey)) {
        wheel.scrolls = true;
        return;
      }
      wheel.scrolls = false;
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? LINE_PX : 1;
      const across = event.deltaX * unit;
      const down = event.deltaY * unit;
      const chart = box();
      if (chart === null || now.current === null) return;
      if (!event.ctrlKey && (event.shiftKey || Math.abs(across) > Math.abs(down))) {
        if (!isZoomed()) return;
        event.preventDefault();
        pan(now.current.view, (across || down) / chart.width);
        return;
      }
      if (down > 0 && !isZoomed() && !event.ctrlKey) {
        // Out as far as it goes, the same turn of the wheel does not run on into scrolling.
        if (rested) wheel.scrolls = true;
        else event.preventDefault();
        return;
      }
      event.preventDefault();
      const time = timeAt(event.clientX);
      if (time !== null && (down < 0 || isZoomed())) zoom(wheelFactor(down * (event.ctrlKey ? PINCH_GAIN : 1)), time);
    };

    const fingers = new Map<number, number>();
    let press: { x: number; view: Span } | null = null;
    let pinch: { apart: number; time: number; length: number } | null = null;
    /** Where two fingers are, and how far apart. */
    const spread = (): { middle: number; apart: number } => {
      const [a = 0, b = 0] = fingers.values();
      return { middle: (a + b) / 2, apart: Math.max(LEAST_APART, Math.abs(a - b)) };
    };
    const clearHover = (): void => onPick((was) => (was?.held ? was : null));

    const onDown = (event: PointerEvent): void => {
      if (!isPlot(event.target) || event.button !== 0 || now.current === null) return;
      fingers.set(event.pointerId, event.clientX);
      if (fingers.size === 1) {
        press = { x: event.clientX, view: now.current.view };
        return;
      }
      press = null;
      const { middle, apart } = spread();
      const time = timeAt(middle);
      pinch = fingers.size === 2 && time !== null ? { apart, time, length: lengthOf(now.current.view) } : null;
    };
    let dragging = false;
    const letGo = (pointer: number, kept: boolean): boolean => {
      if (!fingers.delete(pointer)) return false;
      if (dragging) now.current?.pull?.end(kept);
      press = null;
      pinch = null;
      dragging = false;
      return true;
    };
    const onMove = (event: PointerEvent): void => {
      const chart = box();
      if (chart === null || now.current === null) return;
      // Let go outside the charts, which hear of it only now.
      if (event.buttons === 0) letGo(event.pointerId, true);
      if (fingers.has(event.pointerId)) {
        fingers.set(event.pointerId, event.clientX);
        if (pinch !== null) {
          const { middle, apart } = spread();
          const { bounds, least } = now.current;
          const length = Math.max(least, (pinch.length * pinch.apart) / apart);
          const from = pinch.time - ((middle - chart.left) / chart.width) * length;
          show(length >= lengthOf(bounds) ? null : within({ from, to: from + length }, bounds));
          return;
        }
        if (press !== null && (isZoomed() || now.current.pull) && (dragging || Math.abs(event.clientX - press.x) >= DRAG_PX)) {
          if (!dragging) {
            dragging = true;
            charts.setPointerCapture(event.pointerId);
            clearHover();
            now.current.pull?.start();
          }
          const share = (event.clientX - press.x) / chart.width;
          if (now.current.pull) now.current.pull.by(share);
          else pan(press.view, -share);
          return;
        }
      }
      if (event.pointerType !== "mouse") return;
      const time = isPlot(event.target) ? timeAt(event.clientX) : null;
      if (time === null) clearHover();
      else onPick((was) => (was?.held ? was : { time, held: false }));
    };
    const onEnd = (event: PointerEvent): void => {
      const time = event.type === "pointerup" && press !== null && !dragging ? timeAt(event.clientX) : null;
      if (letGo(event.pointerId, event.type === "pointerup") && time !== null) onPick({ time, held: true });
    };
    const onLeave = (): void => {
      if (!dragging) clearHover();
    };

    // React's own wheel listener is passive, so it could not keep the popup from scrolling too.
    scroller.addEventListener("wheel", onWheel, { passive: false });
    charts.addEventListener("pointerdown", onDown);
    charts.addEventListener("pointermove", onMove);
    charts.addEventListener("pointerup", onEnd);
    charts.addEventListener("pointercancel", onEnd);
    charts.addEventListener("pointerleave", onLeave);
    return () => {
      scroller.removeEventListener("wheel", onWheel);
      charts.removeEventListener("pointerdown", onDown);
      charts.removeEventListener("pointermove", onMove);
      charts.removeEventListener("pointerup", onEnd);
      charts.removeEventListener("pointercancel", onEnd);
      charts.removeEventListener("pointerleave", onLeave);
    };
  }, [popup, charts, show, zoom, onPick]);

  return useMemo(
    () => ({
      onStep: (edges, by) => {
        if (now.current === null) return;
        const { view, bounds, pick, slid } = now.current;
        // The last step in view, or the one before where it is not half in.
        const end = view.to - 1 - (slid?.() ?? 0) * lengthOf(view);
        const last = steppedTo(edges, end, 0);
        const next = pick !== null ? steppedTo(edges, pick.time, by) : last < end ? last : steppedTo(edges, end, -1);
        const time = Math.min(bounds.to - 1, Math.max(bounds.from, next));
        onPick({ time, held: true });
        now.current = { ...now.current, pick: { time, held: true } };
        if (time < view.from || time >= view.to) show(moved(view, Math.sign(time - view.from) * (lengthOf(view) / 4), bounds));
      },
      onKeyZoom: (closer) => {
        if (now.current === null) return;
        const { view, pick } = now.current;
        zoom(closer ? 1 / KEY_ZOOM : KEY_ZOOM, pick?.time ?? (view.from + view.to) / 2);
      },
      zoomTo: (time, slot) => {
        if (now.current === null) return;
        const { bounds, least } = now.current;
        show(within({ from: time - least / 2, to: time + least / 2 }, bounds));
        onPick({ time, held: true, slot });
      },
    }),
    [show, zoom, onPick],
  );
}

/** How `view` shows the axis, the same object until either changes. */
export function useFrame(axis: Axis | null, view: Span | null): Frame | null {
  const from = view?.from;
  const to = view?.to;
  return useMemo(
    () => (axis !== null && from !== undefined && to !== undefined ? frameOf(axis, { from, to }) : null),
    [axis, from, to],
  );
}
