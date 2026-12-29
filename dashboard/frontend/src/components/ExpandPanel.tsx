import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
} from "react";
import { bars, paths } from "../chart";
import {
  labelledSteps,
  panelOf,
  reach,
  reachOfBars,
  reachOfLine,
  shareText,
  skippedText,
  stepAt,
  valueText,
  type Aim,
  type ChartWindow,
  type Expandable,
  type Figure,
  type Panel,
  type Track,
} from "../expand";
import { clockTime, count, whenText } from "../format";
import { openAddress, plainClick, slotAddress } from "../route";
import type { SkippedTurn, SkipReport, TopBlock } from "../types";
import { useExpanded, type Drawn } from "../useExpand";
import { useRequests, useRewind, useStoreInstance, useStoreValue } from "../useStore";
import { MomentSlider } from "./MomentSlider";
import { WriterName } from "./WriterName";

/** How often the recorded span is asked for while a popup is open, as its oldest files age out. */
const SPAN_EVERY_MS = 600_000;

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

/** The moment pointed at, whether a click holds it, and the block it was picked by. */
interface Pick {
  time: number;
  held: boolean;
  slot?: number;
}

type OnPick = (next: Pick | null | ((was: Pick | null) => Pick | null)) => void;

/** A popup over the page; the page behind it takes no pointer or key until it closes. */
export const ExpandPanel = memo(function ExpandPanel({
  panel: name,
  onClose,
}: {
  panel: Expandable;
  onClose: () => void;
}): ReactElement {
  const hasTips = useStoreValue((store) => store.get("summary", "tip_rates") != null);
  const panel = panelOf(name, hasTips);
  const { title, windows, opens, host, slots, ranked } = panel;
  const [chosen, setChosen] = useState<ChartWindow>(opens);
  const { drawn, moving } = useExpanded(panel, chosen);
  const [pick, setPick] = useState<Pick | null>(null);
  const [aimed, setAimed] = useState<Aim | null>(null);
  const clock = useRequests().getClockOffset() ?? 0;
  const node = useRef<HTMLDialogElement>(null);
  const pressedOutside = useRef(false);
  const rewind = useRewind();
  useLeaders(drawn);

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

  // Listed while live too, for the slider and for whether the page can go back to a moment. A page
  // opened at this address has no connection to ask on before the first answer.
  const answered = drawn !== null;
  useEffect(() => {
    void rewind.archive.refresh();
    const timer = setInterval(() => void rewind.archive.refresh(), SPAN_EVERY_MS);
    return () => clearInterval(timer);
  }, [rewind, answered]);

  const choose = (next: ChartWindow): void => {
    setChosen(next);
    setPick(null);
  };
  const answer = drawn !== null && typeof drawn.slots === "object" ? drawn.slots : null;
  const shown = pick && drawn && pick.time >= drawn.from && pick.time < drawn.to ? pick : null;

  return (
    <dialog
      className="card expand"
      ref={node}
      aria-label={title}
      tabIndex={-1}
      onCancel={(event) => {
        // Escape lets the slider go first, then a held moment.
        event.preventDefault();
        if (aimed !== null) setAimed(null);
        else if (shown?.held) setPick(null);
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
          <MomentSlider
            covered={drawn ? drawn.to - drawn.from : chosen.millis}
            step={drawn?.step ?? chosen.step}
            aimed={aimed}
            onAim={setAimed}
            onMoved={() => setPick(null)}
          />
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
          {aimed !== null && (
            <p className="expand-aimed" aria-hidden="true">
              {aimed === "now" ? "live" : whenText(aimed - clock)}
            </p>
          )}
        </div>
        {drawn === null ? (
          <p className="expand-waiting" role="status">
            Reading the history…
          </p>
        ) : (
          <>
            {aimed === null ? (
              <Moment panel={panel} pick={shown} drawn={drawn} onRelease={() => setPick(null)} onClose={onClose} />
            ) : (
              <p className="expand-moment" />
            )}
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
                    ours={figure.key === "skipped" ? answer?.skips?.own.steps : undefined}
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
            {panel.skips && answer?.skips && <Skips skips={answer.skips} partHeld={isPartHeld(answer, drawn)} onPick={setPick} />}
            {ranked && answer !== null && answer.top.length > 0 && (
              <Ranked
                heading={ranked.heading}
                figures={ranked.figures}
                keys={answer.series.map(({ key }) => key)}
                blocks={answer.top}
                onPick={setPick}
              />
            )}
            <p className="expand-note">
              Line: average. Shade: highest.
              {panel.note && ` ${panel.note}`}
              {beginsText("Per-second readings", drawn.host, drawn)}
              {beginsText("Blocks held", drawn.slots, drawn)}
            </p>
          </>
        )}
      </div>
    </dialog>
  );
});

/** Asks for the names of leaders outside the peer table, and for the schedules of the past
 *  epochs the window reaches into, and draws again once either lands. */
function useLeaders(drawn: Drawn | null): void {
  const live = useRequests();
  useStoreValue((store) => store.getLeaderRevision());
  const epoch = live.get("epoch", "new")?.epoch;
  const oldest = drawn !== null && typeof drawn.slots === "object" ? drawn.slots.first_slot.find((slot) => slot !== null) : null;
  useEffect(() => {
    void live.loadDisplays().catch(() => undefined);
  }, [live]);
  useEffect(() => {
    // Without an answer the leaders stay unnamed.
    if (oldest != null) live.loadEpochsFrom(oldest).catch(() => undefined);
  }, [live, oldest, epoch]);
}

/** Whether a window reaches back past what is held by over a thirtieth of its length, more than an
 *  epoch's varies with the pace of slots. */
function isPartHeld({ held_from }: { held_from: number | null }, { from, to }: Drawn): boolean {
  return held_from !== null && held_from > from + (to - from) / 30;
}

function beginsText(what: string, answer: Drawn["host"], drawn: Drawn): string {
  if (answer === null || typeof answer === "string" || answer.held_from === null) return "";
  if (answer.held_from >= drawn.to) return ` ${what} begin after this window, at ${whenText(answer.held_from)}.`;
  return isPartHeld(answer, drawn) ? ` ${what} begin at ${whenText(answer.held_from)}.` : "";
}

const latestOf = (values: readonly (number | null)[]): number | null =>
  values.reduce<number | null>((held, value) => value ?? held, null);

/** The slot a moment stands for: the one it was picked by, the one its step is known by, or the
 *  one begun by then. `known` where it is the second. */
function slotOf(here: Panel["here"], drawn: Drawn, pick: Pick): { slot: number | null; known: boolean } {
  const picked = pick.slot ?? null;
  if (typeof drawn.slots === "string") return { slot: picked, known: false };
  const { from, step_ms, first_slot, series } = drawn.slots;
  const index = stepAt(from, step_ms, first_slot.length, pick.time);
  if (index === null) return { slot: picked, known: false };
  const known = here === null ? null : (series[0]?.max_slot[index] ?? null);
  const slot = picked ?? known ?? latestOf(first_slot.slice(0, index + 1));
  return { slot, known: slot !== null && slot === known };
}

/** The moment picked and where to go from it, in a height of its own so the charts do not move. */
function Moment({
  panel,
  pick,
  drawn,
  onRelease,
  onClose,
}: {
  panel: Panel;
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
  const { slot, known } = slotOf(panel.here, drawn, pick);
  const leader = slot === null ? null : store.leaderOf(slot, false);
  const at = pick.time + (live.getClockOffset() ?? 0);
  const earliest = rewind.earliest();
  return (
    <div className="expand-moment">
      <b>{whenText(pick.time)}</b>
      {slot !== null && (
        <span className="expand-moment-slot">
          {known && panel.here}slot {count(slot)}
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

/** Where the step's middle is along the chart, from 0 to 1. */
const stepCentre = (step: number, track: Track): number => (step + 0.5) / track.mean.length;

const TrackRow = memo(function TrackRow({
  figure,
  track,
  from,
  to,
  pick,
  onPick,
  first,
  ours,
}: {
  figure: Figure;
  track: Track;
  from: number;
  to: number;
  pick: number | null;
  onPick: OnPick;
  first: boolean;
  /** The steps holding a skip of ours. */
  ours?: readonly number[];
}): ReactElement {
  const index = pick === null ? null : stepAt(track.from, track.step, track.mean.length, pick);
  const mean = index === null ? null : track.mean[index];
  const high = index === null ? null : track.high[index];
  const latest = latestOf(track.mean);
  const drawn = useMemo(() => {
    if (figure.bars) {
      const { top, cut } = reachOfBars(track);
      return { top, cut, line: null, area: null, bars: bars(track.mean, top, WIDTH, HEIGHT) };
    }
    const { top, cut } = figure.sol ? reachOfLine(track) : reach(track);
    const clipped = (values: readonly (number | null)[]): (number | null)[] =>
      values.map((value) => (value === null ? null : Math.min(value, top)));
    return {
      top,
      cut,
      line: paths(clipped(track.mean), top, WIDTH, HEIGHT).line,
      area: figure.sol ? null : paths(clipped(track.high), top, WIDTH, HEIGHT).area,
      bars: null,
    };
  }, [figure, track]);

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
  const say = (value: number | null): string => (value === null ? "—" : valueText(figure, value));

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
          <button type="button" onClick={() => onPick({ time: track.peak.time, held: true, slot: track.peak.slot ?? undefined })}>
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
        {ours && ours.length > 0 && (
          <span className="expand-ours" aria-hidden="true">
            {labelledSteps(ours, track.mean.length).map((step) => (
              <i key={step} style={{ left: `clamp(16px, ${(stepCentre(step, track) * 100).toFixed(2)}%, calc(100% - 16px))` }}>
                yours
              </i>
            ))}
          </span>
        )}
        <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
          <line className="chart-grid" x1={0} x2={WIDTH} y1={0.5} y2={0.5} />
          <line className="chart-base" x1={0} x2={WIDTH} y1={HEIGHT - 0.5} y2={HEIGHT - 0.5} />
          {drawn.area !== null && <path className="chart-area" d={drawn.area} />}
          {drawn.line !== null && <path className="chart-line" d={drawn.line} />}
          {drawn.bars !== null && <path className="expand-bars" d={drawn.bars} />}
          {ours?.map((step) => {
            const at = stepCentre(step, track) * WIDTH;
            return <line key={step} className="expand-own" x1={at} x2={at} y1={0} y2={HEIGHT} />;
          })}
          {x !== null && <line className="chart-cross" x1={x} x2={x} y1={0} y2={HEIGHT} />}
          {x !== null && !first && <line className="chart-cross expand-cross-gap" x1={x} x2={x} y1={-14} y2={0} />}
        </svg>
        {drawn.cut !== null && (
          <span className="expand-cut">
            {figure.sol ? "average to" : "highest"} {say(drawn.cut)}, off the top
          </span>
        )}
      </div>
    </div>
  );
});

/** The window's blocks the panel lists. `keys` is the order of each block's values. */
function Ranked({
  heading,
  figures,
  keys,
  blocks,
  onPick,
}: {
  heading: string;
  figures: readonly Figure[];
  keys: readonly string[];
  blocks: readonly TopBlock[];
  onPick: OnPick;
}): ReactElement {
  const store = useStoreInstance();
  return (
    <div className="expand-ranked" style={{ "--figures": figures.length } as CSSProperties}>
      <h3>{heading}</h3>
      <div className="expand-row is-head" aria-hidden="true">
        <span>Slot</span>
        <span>Leader</span>
        <span>Time</span>
        {figures.map(({ key, label, column }) => (
          <span key={key}>{column ?? label}</span>
        ))}
      </div>
      {blocks.map((block) => (
        <RankedRow
          key={block.slot}
          figures={figures}
          keys={keys}
          block={block}
          leader={store.leaderOf(block.slot, false)}
          onPick={onPick}
        />
      ))}
    </div>
  );
}

function RankedRow({
  figures,
  keys,
  block: { slot, at, values },
  leader,
  onPick,
}: {
  figures: readonly Figure[];
  keys: readonly string[];
  block: TopBlock;
  leader: { key: string | null; name: string | null };
  onPick: OnPick;
}): ReactElement {
  return (
    <button type="button" className="expand-row" onClick={() => onPick({ time: at, held: true, slot })}>
      <span>{count(slot)}</span>
      <span className="expand-leader">{leader.key ? <WriterName name={leader.name} identity={leader.key} /> : "—"}</span>
      <span>{clockTime(at)}</span>
      {figures.map((figure) => {
        const value = values[keys.indexOf(figure.key)] ?? null;
        return (
          <span key={figure.key} data-label={figure.column ?? figure.label}>
            {value === null ? "—" : `${valueText(figure, value * figure.scale)}${figure.suffix ?? ""}`}
          </span>
        );
      })}
    </button>
  );
}

/** Our own skipped turns, then the leaders who skipped most while they were making blocks. */
function Skips({
  skips: { slots, own, leaders, down },
  partHeld,
  onPick,
}: {
  skips: SkipReport;
  partHeld: boolean;
  onPick: OnPick;
}): ReactElement {
  const store = useStoreInstance();
  return (
    <>
      <div className="expand-ranked">
        <h3>Your skipped turns</h3>
        {own.listed.map((turn) => (
          <OwnTurn key={turn.slot} turn={turn} onPick={onPick} />
        ))}
        {own.skipped === 0 && <p className="skip-none">{noneText(own.turns, partHeld)}</p>}
        {own.skipped > own.listed.length && (
          <p className="skip-none">
            The latest {own.listed.length} of {count(own.skipped)}.
          </p>
        )}
      </div>
      <div className="expand-ranked">
        <h3>Active leaders who skipped most</h3>
        {leaders.length === 0 && <p className="skip-none">None in this window.</p>}
        {(leaders.length > 0 || down.leaders > 0) && (
          <div className="skip-row is-head">
            <span>Leader</span>
            <span>Turns skipped</span>
            <span>Share of skips</span>
          </div>
        )}
        {leaders.map(({ identity, skipped, turns, slots: part }) => (
          <div key={identity} className="skip-row">
            <span className="expand-leader">
              <WriterName name={store.nameOf(identity)} identity={identity} />
            </span>
            <span>
              {count(skipped)} of {count(turns)}
            </span>
            <span>{shareText(part, slots)}</span>
          </div>
        ))}
        {down.leaders > 0 && (
          <div className="skip-row is-down">
            <span>
              {count(down.leaders)} {down.leaders === 1 ? "leader" : "leaders"} while down
            </span>
            <span>
              {count(down.turns)} of {count(down.turns)}
            </span>
            <span>{shareText(down.slots, slots)}</span>
          </div>
        )}
      </div>
    </>
  );
}

function noneText(turns: number, partHeld: boolean): string {
  if (partHeld) {
    if (turns === 0) return "No turns of yours held.";
    return turns === 1 ? "The one turn held was not skipped." : `None of the ${count(turns)} turns held was skipped.`;
  }
  if (turns === 0) return "You had no turns in this window.";
  return turns === 1 ? "Your one turn in this window was not skipped." : `None of your ${count(turns)} turns in this window.`;
}

function OwnTurn({ turn: { slot, at, turn, gap_ms }, onPick }: { turn: SkippedTurn; onPick: OnPick }): ReactElement {
  return (
    <button type="button" className="skip-row is-own" onClick={() => onPick({ time: at, held: true, slot })}>
      <span>{count(slot)}</span>
      <span>{whenText(at)}</span>
      <span>
        <TurnCircles turn={turn} />
      </span>
      {gap_ms !== null && <span>{count(gap_ms)} ms without a block</span>}
    </button>
  );
}

/** A circle for each slot of a turn, in order. */
function TurnCircles({ turn }: { turn: SkippedTurn["turn"] }): ReactElement {
  const text = skippedText(turn);
  return (
    <span className="turn-circles" role="img" aria-label={text} title={text}>
      {turn.map((skipped, index) => (
        <i key={index} className={skipped === null ? undefined : skipped ? "is-skipped" : "is-block"} />
      ))}
    </span>
  );
}
