import type { CSSProperties, ReactElement } from "react";
import { aimedAt, keyedTo, placed, type Aim } from "../expand";
import { whenText } from "../format";
import { useWallClock } from "../useNow";
import { useRequests, useRewind, useRewindState } from "../useStore";
import type { Span } from "../chartZoom";

const LEAST_HELD_MS = 60_000;

/** The handle's width in `.rw-range`; its middle travels the bar less this. */
const HANDLE = 14;

/** The least of the bar marked, so a few seconds of two days still show. */
const LEAST_MARK = 3;

const along = (share: number): string => `calc(${HANDLE / 2}px + ${share} * (100% - ${HANDLE}px))`;

/** Every moment recorded, up to now, with the stretch the charts cover marked behind the handle.
 *  The page moves when it is let go. */
export function MomentSlider({
  covered,
  view,
  step,
  aimed,
  onAim,
  onMoved,
}: {
  covered: number;
  /** The part of it the charts are zoomed to, marked instead, on the validator's clock. */
  view: Span | null;
  step: number;
  aimed: Aim | null;
  onAim: (aim: Aim | null) => void;
  onMoved: () => void;
}): ReactElement | null {
  const rewind = useRewind();
  const { live, playing, going } = useRewindState();
  const clock = useRequests().getClockOffset() ?? 0;
  const now = useWallClock(true, playing ? 250 : 1_000);
  const start = rewind.earliest();
  if (start === null || !rewind.archive.isEnabled() || now - start < LEAST_HELD_MS) return null;

  const atNow = aimed === "now" || (aimed === null && live && going === null);
  const at = atNow ? now : Math.min(now, Math.max(start, typeof aimed === "number" ? aimed : rewind.headed()));
  const place = (moment: number): number => placed(moment, start, now);
  const marked = view !== null && aimed === null ? view : { from: at - covered - clock, to: at - clock };
  const release = (): void => {
    if (aimed === null) return;
    if (aimed === "now") rewind.goLive();
    else void rewind.goTo(aimed);
    onAim(null);
    onMoved();
  };

  return (
    <div className={atNow ? "expand-slider" : "expand-slider is-past"}>
      <input
        type="range"
        className="rw-range"
        aria-label="Moment shown"
        aria-valuetext={atNow ? "live" : whenText(at - clock)}
        min={start}
        max={now}
        step="any"
        value={at}
        style={{ "--from": along(place(marked.from + clock)), "--to": `max(${along(place(marked.to + clock))}, ${along(place(marked.from + clock))} + ${LEAST_MARK}px)` } as CSSProperties}
        onChange={({ target }) => onAim(aimedAt(Number(target.value), start, now, target.clientWidth - HANDLE))}
        onKeyDown={(event) => {
          const next = keyedTo(event.key, at, start, now, step);
          if (next === null) return;
          event.preventDefault();
          onAim(next);
        }}
        onPointerUp={release}
        onPointerCancel={() => onAim(null)}
        onKeyUp={release}
        onBlur={release}
      />
      {rewind.archive
        .gaps()
        .filter(([from, to]) => to > start && from < now)
        .map(([from, to]) => (
          <span
            key={from}
            className="rw-gap"
            style={{ left: along(place(from)), width: `calc(${place(to) - place(from)} * (100% - ${HANDLE}px))` }}
          />
        ))}
    </div>
  );
}
