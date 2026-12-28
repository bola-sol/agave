import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
} from "react";
import { figure as amount, paths } from "../chart";
import { PANELS, reach, stepAt, type ChartWindow, type Expandable, type Figure, type Track } from "../expand";
import { clockTime, count, dayText } from "../format";
import { openAddress, plainClick, slotAddress } from "../route";
import type { TopBlock } from "../types";
import { useExpanded, type Drawn } from "../useExpand";
import { useRequests, useRewind, useStoreInstance } from "../useStore";
import { WriterName } from "./WriterName";

export function ExpandButton({ title, onExpand }: { title: string; onExpand: () => void }): ReactElement {
  const action = `Expand ${title}`;
  return (
    <button
      type="button"
      className="expand-button"
      aria-haspopup="dialog"
      aria-label={action}
      title={action}
      onClick={(event) => {
        // A fold's head toggles on a click too.
        event.stopPropagation();
        onExpand();
      }}
    >
      <Binoculars />
    </button>
  );
}

function Binoculars(): ReactElement {
  return (
    <svg viewBox="0 0 18 16" width="17" height="15" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round">
        <circle cx="4.4" cy="11.2" r="3.2" />
        <circle cx="13.6" cy="11.2" r="3.2" />
        <path d="M1.5 9.8 3.3 3.1h3.2l1 6.9M16.5 9.8 14.7 3.1h-3.2l-1 6.9M7.3 6.2h3.4M7.6 11.2h2.8M3.7 1.4h2.4M11.9 1.4h2.4" />
      </g>
    </svg>
  );
}

/** The moment pointed at, and whether a click holds it. */
interface Pick {
  time: number;
  held: boolean;
}

type OnPick = (next: Pick | null | ((was: Pick | null) => Pick | null)) => void;

/** A popup over the page; the page behind it takes no pointer or key until it closes. */
export const ExpandPanel = memo(function ExpandPanel({
  panel,
  onClose,
}: {
  panel: Expandable;
  onClose: () => void;
}): ReactElement {
  const { title, windows, opens, host, slots, top } = PANELS[panel];
  const [chosen, setChosen] = useState<ChartWindow>(opens);
  const { drawn, moving } = useExpanded(panel, chosen);
  const [pick, setPick] = useState<Pick | null>(null);
  const node = useRef<HTMLDialogElement>(null);
  const pressedOutside = useRef(false);
  const rewind = useRewind();

  useLayoutEffect(() => {
    const dialog = node.current;
    if (dialog === null) return;
    dialog.showModal();
    // Not its first button, which would open ringed.
    dialog.focus();
    // The browser may close it past a refused cancel, as on Escape pressed twice. The event comes
    // late, so one from before a reopening finds it open.
    const closed = (): void => {
      if (!dialog.open) onClose();
    };
    dialog.addEventListener("close", closed);
    return () => {
      dialog.removeEventListener("close", closed);
      // Closed before it goes, which gives focus back to the button it was opened from.
      dialog.close();
    };
  }, [onClose]);

  // Listed while live too, so a moment knows whether the page can go back to it. A page opened at
  // this address has no connection to ask on before the first answer.
  const answered = drawn !== null;
  useEffect(() => {
    if (answered) void rewind.archive.refresh();
  }, [rewind, answered]);

  const choose = (next: ChartWindow): void => {
    setChosen(next);
    setPick(null);
  };
  const shown = pick && drawn && pick.time >= drawn.from && pick.time < drawn.to ? pick : null;

  return (
    <dialog
      className="card expand"
      ref={node}
      aria-label={title}
      tabIndex={-1}
      onCancel={(event) => {
        // Escape lets a held moment go first.
        event.preventDefault();
        if (shown?.held) setPick(null);
        else onClose();
      }}
      onPointerDown={(event) => {
        pressedOutside.current = event.target === node.current;
      }}
      onClick={(event) => {
        // Pressed there too, as a drag off a chart can end outside.
        if (pressedOutside.current && event.target === node.current) onClose();
      }}
    >
      <div className="expand-body">
        <div className="expand-head">
          <h2 className="card-title">{title}</h2>
          <div className="toggle-group" role="group" aria-label="Window">
            {windows.map((entry) => (
              <button key={entry.label} type="button" aria-pressed={entry === chosen} onClick={() => choose(entry)}>
                {entry.label}
              </button>
            ))}
          </div>
          <button type="button" className="misses-close" onClick={onClose}>
            close
          </button>
        </div>
        {drawn === null ? (
          <p className="expand-waiting" role="status">
            Reading the history…
          </p>
        ) : (
          <>
            <Moment panel={panel} pick={shown} drawn={drawn} onRelease={() => setPick(null)} onClose={onClose} />
            <div className={`expand-tracks${moving ? " is-moving" : ""}`} aria-busy={moving}>
              {[...host, ...slots].map((figure, index) => {
                const track = drawn.tracks[index];
                return track ? (
                  <TrackRow
                    key={figure.key}
                    figure={figure}
                    track={track}
                    from={drawn.from}
                    to={drawn.to}
                    pick={shown?.time ?? null}
                    onPick={setPick}
                    first={index === 0}
                  />
                ) : (
                  <EmptyRow key={figure.key} figure={figure} answer={index < host.length ? drawn.host : drawn.slots} />
                );
              })}
              <div className="expand-x" aria-hidden="true">
                <span>{whenText(drawn.from)}</span>
                <span>{whenText((drawn.from + drawn.to) / 2)}</span>
                <span>{whenText(drawn.to)}</span>
              </div>
            </div>
            {top > 0 && typeof drawn.slots === "object" && drawn.slots.top.length > 0 && (
              <Slowest figures={slots} blocks={drawn.slots.top} onPick={setPick} />
            )}
            <p className="expand-note">
              Line: average of each step. Shade: up to the highest {host.length === 0 ? "block" : "second or block"} in it.
              {beginsText("The machine's readings", drawn.host, drawn)}
              {beginsText("Blocks held", drawn.slots, drawn)}
            </p>
          </>
        )}
      </div>
    </dialog>
  );
});

/** Said where a window reaches back past what is held. */
function beginsText(what: string, answer: Drawn["host"], drawn: Drawn): string {
  if (answer === null || typeof answer === "string" || answer.held_from === null) return "";
  if (answer.held_from >= drawn.to) return ` ${what} begin after this window, at ${whenText(answer.held_from)}.`;
  return answer.held_from > drawn.from + drawn.step ? ` ${what} begin at ${whenText(answer.held_from)}.` : "";
}

function whenText(millis: number): string {
  return new Date(millis).toDateString() === new Date().toDateString()
    ? clockTime(millis)
    : `${dayText(millis)} ${clockTime(millis)}`;
}

const latestOf = (values: readonly (number | null)[]): number | null =>
  values.reduce<number | null>((held, value) => value ?? held, null);

/** The slot a moment stands for, and whether it is its step's slowest or only the one begun by then. */
function slotOf(panel: Expandable, drawn: Drawn, time: number): { slot: number | null; slowest: boolean } {
  if (typeof drawn.slots === "string") return { slot: null, slowest: false };
  const { from, step_ms, first_slot, series } = drawn.slots;
  const index = stepAt(from, step_ms, first_slot.length, time);
  if (index === null) return { slot: null, slowest: false };
  const slowest = panel === "replay" ? (series[0]?.max_slot[index] ?? null) : null;
  if (slowest !== null) return { slot: slowest, slowest: true };
  return { slot: latestOf(first_slot.slice(0, index + 1)), slowest: false };
}

/** The moment picked and where to go from it, in a height of its own so the charts do not move. */
function Moment({
  panel,
  pick,
  drawn,
  onRelease,
  onClose,
}: {
  panel: Expandable;
  pick: Pick | null;
  drawn: Drawn;
  onRelease: () => void;
  onClose: () => void;
}): ReactElement {
  const rewind = useRewind();
  const live = useRequests();
  const store = useStoreInstance();
  if (pick === null) {
    return <p className="expand-moment is-hint">Point at a chart to read every one at that moment; click to hold it.</p>;
  }
  const { slot, slowest } = slotOf(panel, drawn, pick.time);
  const leader = slot === null ? null : store.leaderOf(slot, false);
  const at = pick.time + (live.getClockOffset() ?? 0);
  const earliest = rewind.earliest();
  return (
    <div className="expand-moment">
      <b>{whenText(pick.time)}</b>
      {slot !== null && (
        <span className="expand-moment-slot">
          {slowest && "slowest here: "}slot {count(slot)}
        </span>
      )}
      {leader?.key && (
        <span className="expand-moment-slot">
          by <WriterName name={leader.name} identity={leader.key} />
        </span>
      )}
      {pick.held && (
        <span className="expand-moment-go">
          {earliest !== null && at >= earliest && (
            <button
              type="button"
              onClick={() => {
                void rewind.goTo(at);
                // The page behind is what goes back.
                onClose();
              }}
            >
              Rewind to here
            </button>
          )}
          {slot !== null && (
            <a
              href={slotAddress(slot)}
              onClick={(event) => {
                if (!plainClick(event)) return;
                event.preventDefault();
                openAddress(slotAddress(slot));
              }}
            >
              In Schedule
            </a>
          )}
          <button type="button" onClick={onRelease}>
            Release
          </button>
        </span>
      )}
    </div>
  );
}

function EmptyRow({ figure, answer }: { figure: Figure; answer: Drawn["host"] }): ReactElement {
  return (
    <div className={`expand-track is-${figure.tone}`}>
      <div className="expand-figures">
        <span className="expand-label">
          <i className="expand-swatch" aria-hidden="true" />
          {figure.label} <i>{figure.unit}</i>
        </span>
      </div>
      <p className="expand-empty">
        {answer === "failed"
          ? "The validator did not answer."
          : answer === "unsupported"
            ? "This validator keeps no history of it."
            : "No readings in this window."}
      </p>
    </div>
  );
}

const WIDTH = 1000;
const HEIGHT = 80;

const TrackRow = memo(function TrackRow({
  figure,
  track,
  from,
  to,
  pick,
  onPick,
  first,
}: {
  figure: Figure;
  track: Track;
  from: number;
  to: number;
  pick: number | null;
  onPick: OnPick;
  first: boolean;
}): ReactElement {
  const index = pick === null ? null : stepAt(track.from, track.step, track.mean.length, pick);
  const mean = index === null ? null : track.mean[index];
  const high = index === null ? null : track.high[index];
  const latest = latestOf(track.mean);
  const drawn = useMemo(() => {
    const { top, cut } = reach(track);
    const clipped = track.high.map((value) => (value === null ? null : Math.min(value, top)));
    return {
      top,
      cut,
      line: paths(track.mean, top, WIDTH, HEIGHT).line,
      area: paths(clipped, top, WIDTH, HEIGHT).area,
    };
  }, [track]);

  const timeAt = useCallback(
    (event: PointerEvent<HTMLDivElement>): number | null => {
      const box = event.currentTarget.querySelector("svg")?.getBoundingClientRect();
      if (!box || box.width === 0) return null;
      const share = Math.min(0.9999, Math.max(0, (event.clientX - box.left) / box.width));
      return from + share * (to - from);
    },
    [from, to],
  );
  const step = (by: number): void =>
    onPick((was) => {
      const time = (was?.time ?? to - track.step / 2) + (was ? by * track.step : 0);
      return { time: Math.min(to - 1, Math.max(from, time)), held: true };
    });
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const steps: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, PageDown: 10, PageUp: -10 };
    if (!(event.key in steps)) return;
    event.preventDefault();
    step(steps[event.key]);
  };
  const x = pick === null ? null : ((pick - from) / (to - from)) * WIDTH;
  const say = (value: number | null): string => (value === null ? "—" : amount(value));

  return (
    <div className={`expand-track is-${figure.tone}`}>
      <div className="expand-figures">
        <span className="expand-label">
          <i className="expand-swatch" aria-hidden="true" />
          {figure.label} <i>{figure.unit}</i>
        </span>
        <span className="expand-value">
          {say(pick === null ? latest : mean)}
          <i>{pick === null ? "latest" : high === null ? "" : `to ${say(high)}`}</i>
        </span>
        <span className="expand-sub">
          mean {say(track.average)} ·{" "}
          <button type="button" onClick={() => onPick({ time: track.peak.time, held: true })}>
            highest {say(track.peak.value)}
          </button>
        </span>
      </div>
      <div
        className="expand-plot"
        tabIndex={0}
        role="slider"
        aria-label={`${figure.label} ${figure.unit}`}
        aria-valuemin={from}
        aria-valuemax={to}
        aria-valuenow={Math.round(pick ?? to)}
        aria-valuetext={pick === null ? `latest ${say(latest)}` : `${whenText(pick)}, ${say(mean)}`}
        onKeyDown={onKeyDown}
        onPointerMove={(event) => {
          const time = timeAt(event);
          if (time !== null && event.pointerType === "mouse") onPick((was) => (was?.held ? was : { time, held: false }));
        }}
        onPointerLeave={() => onPick((was) => (was?.held ? was : null))}
        onPointerUp={(event) => {
          const time = timeAt(event);
          if (time !== null) onPick({ time, held: true });
        }}
      >
        <span className="expand-tick is-top">{say(drawn.top)}</span>
        <span className="expand-tick is-base">0</span>
        <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
          <line className="chart-grid" x1={0} x2={WIDTH} y1={0.5} y2={0.5} />
          <line className="chart-base" x1={0} x2={WIDTH} y1={HEIGHT - 0.5} y2={HEIGHT - 0.5} />
          <path className="chart-area" d={drawn.area} />
          <path className="chart-line" d={drawn.line} />
          {x !== null && <line className="chart-cross" x1={x} x2={x} y1={0} y2={HEIGHT} />}
          {x !== null && !first && <line className="chart-cross expand-cross-gap" x1={x} x2={x} y1={-14} y2={0} />}
        </svg>
        {drawn.cut && <span className="expand-cut">highest {say(track.peak.value)}, off the top</span>}
      </div>
    </div>
  );
});

/** The window's blocks that took the longest to replay, with the figures the charts draw. */
function Slowest({
  figures,
  blocks,
  onPick,
}: {
  figures: readonly Figure[];
  blocks: readonly TopBlock[];
  onPick: OnPick;
}): ReactElement {
  const store = useStoreInstance();
  return (
    <div className="expand-slowest">
      <h3>Slowest blocks in this window</h3>
      <div className="expand-row is-head" aria-hidden="true">
        <span>Slot</span>
        <span>Leader</span>
        <span>Time</span>
        {figures.map(({ key, label }) => (
          <span key={key}>{label}</span>
        ))}
      </div>
      {blocks.map((block) => (
        <SlowRow
          key={block.slot}
          figures={figures}
          block={block}
          leader={store.leaderOf(block.slot, false)}
          onPick={onPick}
        />
      ))}
    </div>
  );
}

function SlowRow({
  figures,
  block: { slot, at, values },
  leader,
  onPick,
}: {
  figures: readonly Figure[];
  block: TopBlock;
  leader: { key: string | null; name: string | null };
  onPick: OnPick;
}): ReactElement {
  return (
    <button type="button" className="expand-row" onClick={() => onPick({ time: at, held: true })}>
      <span>{count(slot)}</span>
      <span className="expand-leader">{leader.key ? <WriterName name={leader.name} identity={leader.key} /> : "—"}</span>
      <span>{clockTime(at)}</span>
      {figures.map(({ key, label, scale, suffix }, index) => {
        const value = values[index] ?? null;
        return (
          <span key={key} data-label={label}>
            {value === null ? "—" : `${amount(value * scale)}${suffix ?? ""}`}
          </span>
        );
      })}
    </button>
  );
}
