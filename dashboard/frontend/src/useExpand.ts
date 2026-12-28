import { useEffect, useState } from "react";
import {
  hostRequests,
  hostTrack,
  isDue,
  sized,
  slotKeys,
  slotTrack,
  spanAt,
  type ChartWindow,
  type Panel,
  type Track,
} from "./expand";
import type { HostRange, SlotChart } from "./types";
import { useRequests, useRewindGeneration, useStoreInstance } from "./useStore";

const TICK_MS = 2_000;

/** What came of a request: its answer, a server without it, or none. */
type Answer<T> = T | "unsupported" | "failed";

export interface Drawn {
  from: number;
  to: number;
  step: number;
  /** One per figure, the machine's first; null where the window holds none. */
  tracks: (Track | null)[];
  host: Answer<HostRange> | null;
  slots: Answer<SlotChart>;
}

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

/** What a panel's expanded view draws, up to the moment the page shows, kept up while it is open.
 *  Reads again for another `panel` object, so it should be one of the module's own. */
export function useExpanded(panel: Panel, window: ChartWindow): Expanded {
  const live = useRequests();
  const shown = useStoreInstance();
  const generation = useRewindGeneration();
  const [expanded, setExpanded] = useState<Expanded>({ drawn: null, moving: false });

  useEffect(() => {
    const { host, slots, ranked } = panel;
    let stale = false;
    let busy = false;
    let asked = false;
    let last: { to: number; at: number } | null = null;
    // Sized once: the pace of slots wavers, and each new size would cut the chart into other steps.
    let span: ChartWindow | null = null;
    setExpanded((was) => ({ ...was, moving: was.drawn !== null }));

    const read = async (): Promise<void> => {
      const offset = live.getClockOffset();
      const tip = live.get("summary", "completed_slot");
      if (busy || offset === null || tip === undefined || live.getConnection() !== "open") return;
      const pace = live.get("summary", "observed_slot_duration_nanos") ?? live.get("summary", "estimated_slot_duration_nanos");
      if (pace === undefined) return;
      const at = Date.now();
      span ??= sized(window, pace);
      const { step } = span;
      const points = span.millis / step;
      const { from, to } = spanAt(span, shown.now() - offset);
      if (!isDue(last, to, at, shown.isLive(), step)) return;
      busy = true;
      asked = true;
      const [hostAnswer, slotAnswer] = await Promise.all([
        Promise.all(
          hostRequests(host).map((series) => answered(live.request("host.range", { series, from, to, points }))),
        ).then(joined),
        answered(
          live.request("slot.chart", {
            series: slotKeys(panel),
            before: tip + 1,
            from,
            to,
            points,
            top: ranked?.count ?? 0,
            identity: live.get("summary", "identity_key"),
          }),
        ),
      ]);
      busy = false;
      if (stale) return;
      const lost = slotAnswer === "failed" || hostAnswer === "failed";
      // A lost connection is asked again on the next tick, and leaves what is drawn.
      if (!lost) last = { to, at };
      setExpanded((was) =>
        lost && was.drawn !== null
          ? was
          : {
              drawn: {
                from,
                to,
                step,
                tracks: [
                  ...host.map((figure) => (isAnswer(hostAnswer) ? hostTrack(hostAnswer, figure) : null)),
                  ...slots.map((figure) => (isAnswer(slotAnswer) ? slotTrack(slotAnswer, figure) : null)),
                ],
                host: hostAnswer,
                slots: slotAnswer,
              },
              moving: false,
            },
      );
    };
    void read();
    const timer = setInterval(() => void read(), TICK_MS);
    // A page opened at this address mounts before its socket does, so the first read waits on the feed.
    const unsubscribe = live.subscribe(() => {
      if (!asked) void read();
    });
    return () => {
      stale = true;
      clearInterval(timer);
      unsubscribe();
    };
  }, [live, shown, panel, window, generation]);

  return expanded;
}
