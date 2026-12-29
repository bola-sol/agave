import { useCallback, useEffect, useRef, useState } from "react";
import {
  counted,
  evenEdges,
  hostRequests,
  isDue,
  runOf,
  sharedTrack,
  sized,
  slotKeys,
  slotTrack,
  spanAt,
  type ChartWindow,
  type Figure,
  type Panel,
  type SlotRun,
  type Track,
} from "./expand";
import type { Store } from "./store";
import type { HostRange, SlotChart } from "./types";
import { useRequests, useRewind } from "./useStore";
import { BEHIND_STEPS, SLOT_PX } from "./live";
import { CLOSEST_SLOTS, type Axis, type Span } from "./chartZoom";

const TICK_MS = 2_000;
/** How often the live window looks for a new second, and the least time between its readings: three
 *  requests each, of the four a second the server answers without holding up the feed. */
const LIVE_TICK_MS = 250;
const LIVE_WAIT_MS = 900;
/** Seconds it reads before those shown, for the charts to slide over and a short drag. */
const MARGIN_STEPS = BEHIND_STEPS + 3;
/** Seconds it reads ahead of a page played faster than one times, for each time: as long as a reading
 *  takes to come after the last. */
const AHEAD_STEPS = 2;
/** Seconds it reads after those shown to be dragged over on a past page. */
const MOST_AHEAD = 60;

/** What came of a request: its answer, a server without it, or none. */
type Answer<T> = T | "unsupported" | "failed";

export interface Drawn extends Span {
  step: number;
  /** The newest moment there was to read. */
  until: number;
  /** What the charts are drawn along: time, or slot by slot where there is a `run`. */
  axis: Axis;
  run: SlotRun | null;
  figures: readonly Figure[];
  /** One per figure; null where the window holds none. */
  tracks: (Track | null)[];
  host: Answer<HostRange> | null;
  slots: Answer<SlotChart>;
  /** Steps or slots drawn before those shown in the live window; none in another. */
  margin: number;
  /** Drawn with more on either side, to be dragged over. */
  wide: boolean;
}

/** When each cell of the live window begins, and the last ends. */
export const cellsOf = ({ run, from, to, step }: Drawn): readonly number[] =>
  run?.starts ?? evenEdges(from, step, Math.round((to - from) / step));

export interface Expanded {
  drawn: Drawn | null;
  /** Another window or moment is being read while the last one stays drawn. */
  moving: boolean;
}

/** A refusal comes back as a value without the series. */
async function answered<T extends HostRange | SlotChart>(request: Promise<T | null>): Promise<Answer<T>> {
  try {
    const reply = await request;
    return reply !== null && Array.isArray(reply.series) ? reply : "unsupported";
  } catch {
    return "failed";
  }
}

/** One answer of several over the same window, or the first that is none. */
function joined(answers: readonly Answer<HostRange>[]): Answer<HostRange> | null {
  const ranges = answers.filter((answer): answer is HostRange => typeof answer === "object");
  if (ranges.length < answers.length) return answers.find((answer) => typeof answer === "string") ?? null;
  return ranges.length === 0 ? null : { ...ranges[0], series: ranges.flatMap(({ series }) => series) };
}

const isAnswer = <T extends object>(answer: Answer<T> | null): answer is T => typeof answer === "object" && answer !== null;

const slotNanos = (live: Store): number | undefined =>
  live.get("summary", "observed_slot_duration_nanos") ?? live.get("summary", "estimated_slot_duration_nanos");

/** How long the closest zoom is, at the pace of slots now. */
export function leastSpan(live: Store): number {
  return (CLOSEST_SLOTS * (slotNanos(live) ?? 200e6)) / 1e6;
}

interface Reading extends Span {
  tip: number;
  points: number;
  step: number;
  until: number;
  /** The moment the page shows, short of `until` where it reads ahead. */
  page: number;
  /** The most slots to be sent one by one. */
  each: number;
  margin: number;
  wide: boolean;
}

/** Reads a panel's figures over one stretch of time. */
async function readPanel(live: Store, panel: Panel, reading: Reading): Promise<Drawn> {
  const { from, to, tip, points, step, until, page, each, margin, wide } = reading;
  const [host, slots] = await Promise.all([
    Promise.all(
      hostRequests(panel.host).map((series) => answered(live.request("host.range", { series, from, to, points }))),
    ).then(joined),
    answered(
      live.request("slot.chart", {
        series: slotKeys(panel, each > 0),
        before: tip + 1,
        from,
        to,
        points,
        top: panel.ranked?.count ?? 0,
        identity: live.get("summary", "identity_key"),
        each,
      }),
    ),
  ]);
  const run = isAnswer(slots) ? runOf(slots) : null;
  const tracks = [
    ...panel.host.map((figure) => sharedTrack(isAnswer(host) ? host : null, isAnswer(slots) ? slots : null, figure, run)),
    ...panel.slots.map((figure) => (isAnswer(slots) ? slotTrack(slots, figure, run) : null)),
  ];
  /** The first step that can show without a drag. */
  const first = from + (margin - BEHIND_STEPS) * step - (until - page);
  return {
    from,
    to,
    step,
    until,
    axis: run?.starts ?? [from, to],
    run,
    figures: [...panel.host, ...panel.slots],
    tracks: margin > 0 ? tracks.map((track) => track && counted(track, first, page)) : tracks,
    host,
    slots,
    margin,
    wide,
  };
}

const isLost = ({ host, slots }: Drawn): boolean => host === "failed" || slots === "failed";

/** What a panel's expanded view draws, up to the moment the page shows, kept up while it is open
 *  but for while `still`. Reads at once when the page moves, and again for another `panel`
 *  object, so it should be one of the module's own. Without a `window` it leaves what was drawn. The
 *  live window is read once with as much more as an answer holds while `wide`, to be dragged over. */
export function useExpanded(panel: Panel, window: ChartWindow | null, still: boolean, wide: boolean): Expanded {
  const live = useRequests();
  const rewind = useRewind();
  const [expanded, setExpanded] = useState<Expanded>({ drawn: null, moving: false });
  const isStill = useRef(still);
  /** When the live window was last asked for, its own pace and that of what a drag asks for. */
  const rolledAt = useRef(-Infinity);
  useEffect(() => {
    isStill.current = still;
  }, [still]);

  useEffect(() => {
    if (window === null) return;
    const isRolling = window.live === true;
    let stale = false;
    /** The end of the window being read. */
    let reading: number | null = null;
    /** The page moved off that window meanwhile, so its answer is not drawn. */
    let again = false;
    let asked = -Infinity;
    /** The page moved too soon after the last reading to be read at once. */
    let owed = false;
    let last: { to: number; at: number } | null = null;
    // Sized once: the pace of slots wavers, and each new size would cut the chart into other steps.
    let span: ChartWindow | null = null;
    setExpanded((was) => ({ ...was, moving: was.drawn !== null }));

    const setMoving = (moving: boolean): void =>
      setExpanded((was) => (was.drawn === null || was.moving === moving ? was : { ...was, moving }));

    const read = async (isMove: boolean): Promise<void> => {
      const moved = isMove || owed;
      const offset = live.getClockOffset();
      const tip = live.get("summary", "completed_slot");
      if (offset === null || tip === undefined || live.getConnection() !== "open") return;
      const pace = slotNanos(live);
      // The first reading is of a window just chosen or let go, which is wanted all the same.
      if (pace === undefined || (last !== null && ((isStill.current && !moved) || wide))) return;
      const at = Date.now();
      if (isRolling && !moved && document.hidden) return;
      if (isRolling && reading === null && at - rolledAt.current < LIVE_WAIT_MS) {
        owed = moved;
        if (moved) setMoving(true);
        return;
      }
      owed = false;
      span ??= sized(window, pace);
      const { step } = span;
      const { live: isLive, going, playing, speed } = rewind.getState();
      const most = wide ? MOST_AHEAD : isRolling && playing && speed > 1 ? speed * AHEAD_STEPS : 0;
      const ahead = Math.max(0, Math.min(most, Math.floor((at - rewind.headed()) / step)));
      const margin = wide ? MOST_POINTS - span.millis / step : isRolling ? MARGIN_STEPS + ahead : 0;
      const points = span.millis / step + margin;
      // Live, the second still filling is left for the next reading.
      const page = rewind.headed() - offset - (isRolling ? step : 0);
      const until = page + ahead * step;
      const { from: shown, to } = spanAt(span, until);
      const from = shown - margin * step;
      if (reading !== null) {
        if (!moved) return;
        again = to !== reading;
        if (again) setMoving(true);
        return;
      }
      if (!isDue(last, to, at, isLive && going === null, step)) {
        setMoving(false);
        return;
      }
      if (moved) setMoving(true);
      reading = to;
      asked = at;
      if (isRolling) rolledAt.current = at;
      const drawn = await readPanel(live, panel, { from, to, tip, points, step, until, page, each: 0, margin, wide });
      reading = null;
      if (stale) return;
      if (again) {
        again = false;
        void read(true);
        return;
      }
      // Stopped meanwhile, so it is left as it was.
      if (isRolling && isStill.current && !moved && last !== null) return;
      const lost = isLost(drawn);
      // A lost connection is asked again on the next tick, and leaves what is drawn.
      if (!lost) last = { to, at };
      setExpanded((was) => (lost && was.drawn !== null ? was : { drawn, moving: false }));
    };
    void read(false);
    const timer = setInterval(() => void read(false), isRolling ? LIVE_TICK_MS : TICK_MS);
    const unfollow = rewind.subscribe(() => {
      const { playing, going } = rewind.getState();
      void read(!playing || going !== null);
    });
    // A page opened at this address mounts before its socket does, so the first read waits on the feed.
    const unsubscribe = live.subscribe(() => {
      if (asked < 0) void read(false);
    });
    return () => {
      stale = true;
      clearInterval(timer);
      unfollow();
      unsubscribe();
    };
  }, [live, rewind, panel, window, wide]);

  return expanded;
}

/** How long a wheel, a drag or a key rests before what it left in view is read. */
const REST_MS = 250;
/** How long after a view ending now its newest slots are read again: decided by the first, and with
 *  their finality, which votor reports ten seconds at a time, by the second. */
const SETTLE_MS = [5_000, 20_000];
const MOST_POINTS = 240;
/** More than the closest zoom holds, however narrow the chart, as the pace of slots wavers. */
const LEAST_EACH = 80;

/** What a zoomed `view` is drawn from once it has rested: finer steps, or each slot. One stretch is
 *  read at a time, and the newest one asked for next. `width` is the charts', in pixels. */
export function useClose(panel: Panel, view: Span | null, width: () => number): Drawn | null {
  const live = useRequests();
  const rewind = useRewind();
  const [close, setClose] = useState<Drawn | null>(null);
  const wanted = useRef<Span | null>(null);
  const reading = useRef(false);
  const due = useRef(false);
  const retry = useRef<ReturnType<typeof setTimeout>>();

  const read = useCallback(async (): Promise<void> => {
    const view = wanted.current;
    const offset = live.getClockOffset();
    const tip = live.get("summary", "completed_slot");
    if (view === null || offset === null || tip === undefined) return;
    if (reading.current) {
      due.current = true;
      return;
    }
    clearTimeout(retry.current);
    reading.current = true;
    due.current = false;
    const from = Math.round(view.from);
    const to = Math.round(view.to);
    // The machine's readings come by whole seconds, so one more than fit.
    const points = Math.min(MOST_POINTS, Math.ceil((to - from) / 1_000) + 1);
    const each = Math.min(MOST_POINTS, Math.max(LEAST_EACH, Math.floor(width() / SLOT_PX)));
    const step = Math.ceil((to - from) / points);
    const until = rewind.headed() - offset;
    const drawn = await readPanel(live, panel, { from, to, tip, points, step, until, page: until, each, margin: 0, wide: false });
    reading.current = false;
    if (isLost(drawn)) retry.current = setTimeout(() => void read(), TICK_MS);
    else if (wanted.current !== null) setClose(drawn);
    if (due.current) void read();
  }, [live, rewind, panel, width]);

  useEffect(() => {
    wanted.current = view;
    if (view === null) {
      setClose(null);
      return;
    }
    const timers = [setTimeout(() => void read(), REST_MS)];
    if (rewind.getState().live) {
      const age = Date.now() - (live.getClockOffset() ?? 0) - view.to;
      for (const settle of SETTLE_MS) {
        if (age < settle) timers.push(setTimeout(() => void read(), REST_MS + settle));
      }
    }
    return () => timers.forEach(clearTimeout);
  }, [live, rewind, view, read]);

  useEffect(
    () => () => {
      wanted.current = null;
    },
    [],
  );
  return close;
}
