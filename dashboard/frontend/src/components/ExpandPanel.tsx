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
  type ReactElement,
} from "react";
import { bars, blocks, paths, PLOT_HEIGHT as HEIGHT, PLOT_WIDTH as WIDTH } from "../chart";
import {
  cellTime,
  labelledShares,
  latestOf,
  panelOf,
  reach,
  reachOfBars,
  reachOfLine,
  seenOf,
  shareText,
  skippedText,
  slotsWithin,
  stepAt,
  valueText,
  type Aim,
  type ChartWindow,
  type Expandable,
  type Figure,
  type Panel,
  type SlotRun,
  type Track,
} from "../expand";
import { clockTime, count, whenText } from "../format";
import { BEHIND_STEPS, draggedTo, newestSlot, TURN } from "../live";
import { openAddress, plainClick, slotAddress } from "../route";
import { HAS_CLOCK } from "../slotHistory";
import type { SkippedTurn, SkipReport, SlotChart, SlotState, TopBlock } from "../types";
import { cellsOf, leastSpan, useClose, useExpanded, type Drawn } from "../useExpand";
import { useLiveSlots, useRoll, useSlowly } from "../useLive";
import { useMedia } from "../useMedia";
import { useNow } from "../useNow";
import { useRequests, useRewind, useRewindState, useStoreInstance, useStoreValue } from "../useStore";
import { useFrame, useZoom, type OnPick, type Pick, type Zoom } from "../useZoom";
import { covers, indexAt, lengthOf, lengthText, placeOf, type Axis, type Frame, type Span } from "../chartZoom";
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
  const { title, windows, host, ranked } = panel;
  const [chosen, setChosen] = useState<ChartWindow>(windows[0]);
  /** The stretch zoomed to, or null for the whole window. */
  const [view, setView] = useState<Span | null>(null);
  const [charts, setCharts] = useState<HTMLDivElement | null>(null);
  const width = useCallback(() => charts?.querySelector(".expand-plot > svg")?.getBoundingClientRect().width ?? 0, [charts]);
  const [pick, setPick] = useState<Pick | null>(null);
  /** Whether the mouse is over the list, which then holds still to be read. */
  const [reading, setReading] = useState(false);
  const isLive = chosen.live === true;
  const [drag, setDrag] = useState<Drag | null>(null);
  const isStill = isLive && (pick !== null || reading || drag !== null);
  const bySlot = isLive && panel.live !== undefined;
  const { live: isNow, going, loading } = useRewindState();
  const isGoing = going !== null || loading;
  const { drawn: read, moving } = useExpanded(panel, bySlot ? null : chosen, view !== null || isStill, drag !== null && drag.wide && !drag.landed);
  const newest = useLiveSlots(panel, bySlot, isStill, drag !== null && drag.wide, width);
  const slowly = useSlowly(isLive ? (newest ?? read) : null, drag !== null);
  const calm = useMedia("(prefers-reduced-motion: reduce)");
  const whole = newest === null ? read : calm && !isStill ? slowly : newest;
  const close = useClose(panel, view, width);
  // What the window was drawn with is stretched until the closer reading comes.
  const drawn = view !== null && close !== null && covers(spanOf(close), view) ? close : whole;
  /** Live, once it is drawn: until then the last window is. */
  const rolling = isLive && whole !== null && whole.margin > 0 ? whole : null;
  const cells = useMemo(() => rolling && cellsOf(rolling), [rolling]);
  const shownCells = rolling && cells ? cells.length - 1 - rolling.margin : 0;
  const live = useRequests();
  const clock = live.getClockOffset() ?? 0;
  const rewind = useRewind();
  /** Kept while the connection is lost, which has none. */
  const lastClock = useRef(0);
  /** The second the charts end at, where they go by the second. */
  const secondEnd = useCallback((): number => {
    lastClock.current = live.getClockOffset() ?? lastClock.current;
    return (rewind.headed() - lastClock.current) / chosen.step - BEHIND_STEPS;
  }, [live, rewind, chosen]);
  const bySecond = rolling !== null && rolling.run === null;
  const { back: short, slid } = useRoll(
    charts,
    rolling && (rolling.run ? rolling.run.first + rolling.run.state.length : rolling.to / rolling.step),
    bySecond ? secondEnd : null,
    shownCells,
    rolling?.margin ?? 0,
    isStill,
    drag?.cells ?? 0,
    calm,
  );
  // Let go, the charts stay as they were dragged until the page is there and they are read again.
  const isThere = drag !== null && drag.landed && !isGoing && (bySlot || (!moving && !read?.wide));
  useLayoutEffect(() => {
    if (isThere) setDrag(null);
  }, [isThere]);
  const [aimed, setAimed] = useState<Aim | null>(null);
  const node = useRef<HTMLDialogElement>(null);
  const escapedAt = useRef(-Infinity);
  const pressedOutside = useRef(false);
  useLeaders(whole);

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

  /** The drag under way, ahead of what is drawn, as the moves come faster than that. */
  const pulling = useRef<{ from: number; drag: Drag | null; aim: Aim | null } | null>(null);
  const reset = (): void => {
    pulling.current = null;
    setView(null);
    setPick(null);
    setReading(false);
    setDrag(null);
  };
  const choose = (next: ChartWindow): void => {
    setChosen(next);
    reset();
  };
  const run = drawn?.run ?? null;
  const own = pick && { ...pick, time: timeOfPick(run, pick) };
  const ownTime = own?.time ?? null;
  const kept = drag === null ? ownTime : null;
  const rolled = useMemo(() => cells && seenOf(cells, shownCells, short, kept), [cells, shownCells, short, kept]);
  const seen: Span | null = view ?? rolled ?? whole;
  const shown = own && seen && own.time >= seen.from && own.time < seen.to ? own : null;
  const frame = useFrame(drawn?.axis ?? null, seen);
  // Live has no closer view.
  const least = isLive ? Infinity : leastSpan(live);
  const settle = (aim: Aim): void => {
    if (aim === "now") rewind.goLive();
    else void rewind.goTo(aim);
    setAimed(null);
    reset();
  };
  const dropDrag = (): void => {
    pulling.current = null;
    setAimed(null);
    setDrag((was) => was && { ...was, cells: 0, landed: true });
  };
  /** Dragged, the live window goes back and forth as the slider does, in step with the charts. */
  const pull = {
    start: (): void => {
      pulling.current = { from: drag?.cells ?? 0, drag: null, aim: null };
    },
    by: (share: number): void => {
      const pulled = pulling.current;
      const earliest = rewind.earliest();
      if (pulled === null || rolling === null || cells === null || rolled === null || earliest === null) return;
      const stoppedShort = short - (drag?.cells ?? 0) + slid() * shownCells;
      const undragged = cells.length - 1 - stoppedShort;
      const momentAt = (back: number): number => momentOf(rolling, cellTime(cells, undragged - back)) + clock;
      const { cells: back, aim } = draggedTo(
        { from: pulled.from, share, shown: shownCells, cellMs: lengthOf(rolled) / shownCells },
        momentAt,
        { earliest, now: Date.now(), isLive: isNow },
      );
      // A line starts half a cell in.
      const isPastDrawn = back < 0 || stoppedShort + back > rolling.margin - 1;
      pulled.drag = { cells: back, wide: pulled.drag?.wide || isPastDrawn, landed: false };
      pulled.aim = aim;
      setDrag(pulled.drag);
      setAimed(aim);
    },
    end: (isKept: boolean): void => {
      const pulled = pulling.current;
      if (pulled === null || pulled.drag === null || pulled.aim === null) return;
      if (!isKept) {
        dropDrag();
        return;
      }
      settle(pulled.aim);
      setDrag({ ...pulled.drag, landed: true });
    },
  };
  const zoom = useZoom(
    node,
    charts,
    drawn && whole && seen
      ? {
          axis: drawn.axis,
          view: seen,
          // The newest step of a long window reaches ahead of now.
          bounds: rolled ?? { from: whole.from, to: Math.min(whole.to, whole.until) },
          least,
          pick: shown,
          slid,
          pull: rolling ? pull : undefined,
        }
      : null,
    setView,
    setPick,
  );
  const words = drag !== null || (rolling?.run && !isStill) ? slowly : drawn;
  const inView = run && seen ? slotsWithin(run, seen) : view !== null && drawn === close ? windowOf(close, view) : null;
  const answer = answerOf(drawn);
  const listed = answerOf(words);
  /** When the charts in view end: by the second, that is short of what is drawn. */
  const ends = bySecond && !isStill && !moving ? secondEnd() * chosen.step : (seen?.to ?? 0);
  const isMoving = moving && !bySlot && drag === null && !(rolling && isNow);
  /** One step back: the slider or a drag goes first, then a held moment, then the zoom. */
  const back = (): void => {
    if (aimed !== null) dropDrag();
    else if (shown?.held) setPick(null);
    else if (view !== null) setView(null);
    else onClose();
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      // Not left to `cancel`, which the browser skips on a second press.
      event.preventDefault();
      escapedAt.current = event.timeStamp;
      back();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "+" || event.key === "=") zoom.onKeyZoom(true);
    else if (event.key === "-") zoom.onKeyZoom(false);
    else if (event.key === "0") setView(null);
    else return;
    event.preventDefault();
  };

  return (
    <dialog
      className="card expand"
      ref={node}
      aria-label={title}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onCancel={(event) => {
        // A phone's own way back, or a key press already taken.
        event.preventDefault();
        if (event.timeStamp - escapedAt.current > SAME_PRESS_MS) back();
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
            covered={whole ? lengthOf(whole) : chosen.millis}
            view={view}
            step={whole?.step ?? chosen.step}
            aimed={aimed}
            onAim={setAimed}
            onLet={settle}
          />
          <h2 className="card-title">{title}</h2>
          <div className="expand-zoom">
            {view !== null && (
              <>
                <span>
                  <b className={inView ? "is-counted" : undefined}>
                    {lengthText(lengthOf(view))}
                    {inView && " · "}
                  </b>
                  {inView && <i>{count(inView[1] - inView[0] + 1)} slots</i>}
                </span>
                <button type="button" onClick={() => setView(null)}>
                  Reset
                </button>
              </>
            )}
          </div>
          <div className="toggle-group" role="group" aria-label="Window">
            {windows.map((entry) => (
              <button key={entry.label} type="button" aria-pressed={entry === chosen} onClick={() => choose(entry)}>
                {entry.live && <i className={isNow ? "live-dot" : "live-dot is-past"} aria-hidden="true" />}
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
        {drawn === null || words === null || seen === null || frame === null ? (
          <p className="expand-waiting" role="status">
            Reading the history…
          </p>
        ) : (
          <>
            {aimed === null ? (
              <Moment
                panel={panel}
                pick={shown}
                drawn={drawn}
                rolling={rolling !== null}
                still={isStill}
                onRelease={() => setPick(null)}
                onClose={onClose}
                onZoom={lengthOf(seen) > least * 1.5 ? zoom.zoomTo : null}
              />
            ) : (
              <p className="expand-moment" />
            )}
            <div
              className={`expand-tracks${isMoving ? " is-moving" : ""}${view === null && rolling === null ? "" : " is-dragged"}`}
              aria-busy={isMoving}
              ref={setCharts}
            >
              {drawn.figures.map((figure, index) => {
                const track = drawn.tracks[index];
                return track ? (
                  <TrackRow
                    key={figure.key}
                    figure={figure}
                    track={track}
                    words={words.tracks[index] ?? track}
                    settled={rolling?.run != null}
                    past={bySecond}
                    axis={drawn.axis}
                    run={run}
                    frame={frame}
                    view={seen}
                    pick={shown?.time ?? null}
                    onPick={setPick}
                    onStep={zoom.onStep}
                    first={index === 0}
                    ours={figure.key === "skipped" ? answer?.skips?.own : undefined}
                  />
                ) : (
                  <EmptyRow
                    key={figure.key}
                    figure={figure}
                    answer={host.includes(figure) && drawn.host !== null ? drawn.host : drawn.slots}
                    kept={view !== null || rolling !== null}
                  />
                );
              })}
              {rolling && !isStill && isNow ? (
                <div className="expand-x" aria-hidden="true">
                  <span>{Math.round(lengthOf(seen) / 1_000)} s ago</span>
                  <span>now</span>
                </div>
              ) : (
                <div className="expand-x" aria-hidden="true">
                  <span>{whenText(ends - lengthOf(seen))}</span>
                  {inView ? (
                    <span className="expand-x-slots">
                      slots {count(inView[0])} to {count(inView[1])}
                    </span>
                  ) : (
                    <span>{whenText(ends - lengthOf(seen) / 2)}</span>
                  )}
                  <span>{whenText(ends)}</span>
                </div>
              )}
            </div>
            {panel.skips && answer?.skips && <Skips skips={answer.skips} partHeld={isPartHeld(answer, drawn)} onPick={setPick} />}
            {ranked && listed !== null && listed.top.length > 0 && (
              <Ranked
                heading={ranked.heading}
                figures={ranked.figures}
                keys={listed.series.map(({ key }) => key)}
                blocks={listed.top}
                onPick={setPick}
                onHover={setReading}
              />
            )}
            <p className="expand-note">
              {run ? "A bar a slot, each turn banded. Red: skipped." : "Line: average. Shade: highest."}
              {run ? closeNotes(panel, drawn, run).map((note) => ` ${note}`) : panel.note && ` ${panel.note}`}
              {beginsText("Per-second readings", drawn.host, drawn)}
              {beginsText("Blocks held", drawn.slots, drawn)}
            </p>
          </>
        )}
      </div>
    </dialog>
  );
});

/** A live window dragged. */
interface Drag {
  /** How far back, in slots or seconds. */
  cells: number;
  /** Whether it has gone past what the window draws by itself. */
  wide: boolean;
  /** Let go, but the page is not there yet. */
  landed: boolean;
}

/** How long after a slot ends the next is still on its way here, so the page shows none after it. */
const NEXT_MS = 250;

/** The moment the page shows, on the validator's clock, for its live window to end at `to`. */
const momentOf = ({ run, step }: Drawn, to: number): number => to + (run ? NEXT_MS : BEHIND_STEPS * step);

/** A `cancel` this soon after Escape is of the same press. */
const SAME_PRESS_MS = 50;

/** When the slot picked begins, where it is drawn by itself: a skipped one was picked by the time of
 *  the block after it. */
function timeOfPick(run: SlotRun | null, { time, slot }: Pick): number {
  return (slot !== undefined && run?.starts.slice(0, -1)[slot - run.first]) || time;
}

const answerOf = (drawn: Drawn | null): SlotChart | null =>
  drawn !== null && typeof drawn.slots === "object" ? drawn.slots : null;

/** What is said of the figures drawn a bar a slot. */
function closeNotes({ closeNote }: Panel, { figures, tracks }: Drawn, run: SlotRun): string[] {
  const notes = figures.map((figure, index) => (tracks[index]?.edges === run.starts ? figure.closeNote : undefined));
  return [...notes, closeNote].filter((note) => note !== undefined);
}

/** The lowest and highest slot an answer names, once it is for `view` and not the one before. */
function windowOf(drawn: Drawn | null, view: Span): [number, number] | null {
  if (drawn === null || typeof drawn.slots === "string") return null;
  return drawn.from === Math.round(view.from) && drawn.to === Math.round(view.to) ? (drawn.slots.window ?? null) : null;
}

/** What an answer holds, past what was asked for where it comes slot by slot. */
function spanOf({ from, to, run }: Drawn): Span {
  return run ? { from: Math.min(from, run.starts[0]), to: Math.max(to, run.starts[run.starts.length - 1]) } : { from, to };
}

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

/** What a slot drawn by itself did, where that is not simply a block. */
function stateText(state: SlotState | null): string {
  switch (state) {
    case "block":
      return "";
    case "skipped":
      return ", skipped";
    case "arriving":
      return ", still arriving";
    case "catching_up":
      return ", replayed while catching up";
    case null:
      return ", not held";
  }
}

/** The slot a moment stands for: the one it was picked by, the one drawn there by itself, the one
 *  its step is known by, or the one begun by then. `known` where it is the third. */
function slotOf(here: Panel["here"], drawn: Drawn, pick: Pick): { slot: number | null; known: boolean; did?: string } {
  const at = drawn.run && indexAt(drawn.run.starts, pick.time);
  if (drawn.run && at !== null) {
    const slot = drawn.run.first + at;
    return { slot, known: false, did: `, ${(slot % TURN) + 1} of ${TURN}${stateText(drawn.run.state[at])}` };
  }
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
  rolling,
  still,
  onRelease,
  onClose,
  onZoom,
}: {
  panel: Panel;
  pick: Pick | null;
  drawn: Drawn;
  /** Live, and whether it is stopped there. */
  rolling: boolean;
  still: boolean;
  onRelease: () => void;
  onClose: () => void;
  /** Null once zoomed as close as it goes. */
  onZoom: Zoom["zoomTo"] | null;
}): ReactElement {
  const rewind = useRewind();
  const live = useRequests();
  const store = useStoreInstance();
  const { live: isNow } = useRewindState();
  if (pick === null) {
    return (
      <p className="expand-moment is-hint">
        {!rolling ? (
          "Point at a chart to read every one at that moment; click to hold it, scroll or pinch to zoom."
        ) : still ? (
          <Behind drawn={drawn} />
        ) : (
          "Point at a chart to stop them all and read that moment; click to hold it, drag to go back."
        )}
      </p>
    );
  }
  const { slot, known, did } = slotOf(panel.here, drawn, pick);
  const leader = slot === null ? null : store.leaderOf(slot, false);
  const at = pick.time + (live.getClockOffset() ?? 0);
  const earliest = rewind.earliest();
  return (
    <div className="expand-moment">
      <span>
        <b>{whenText(pick.time)}</b> {rolling && <Behind drawn={drawn} />}
      </span>
      {slot !== null && (
        <span className="expand-moment-slot">
          {known && panel.here}slot {count(slot)}
          {did}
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
          {slot !== null && onZoom && (
            <button
              type="button"
              onClick={() => {
                // A step's slot comes without its time.
                if (known && pick.slot === undefined) void clockOf(live, slot).then((time) => onZoom(time ?? pick.time, slot));
                else onZoom(pick.time, pick.slot);
              }}
            >
              Zoom to slot
            </button>
          )}
          <button type="button" onClick={onRelease}>
            {rolling && isNow ? "Back to live" : "Release"}
          </button>
        </span>
      )}
    </div>
  );
}

/** How far the page has gone on past a stopped chart. */
function Behind({ drawn: { run, to, step } }: { drawn: Drawn }): ReactElement {
  const live = useRequests();
  const now = useNow(step);
  const newest = useStoreValue((store) => (run ? newestSlot(store.getSlots()) : null));
  const slots = run && newest !== null ? newest - (run.first + run.state.length - 1) : null;
  // It was drawn up to the last whole second.
  const behind = slots ?? Math.floor((now - (live.getClockOffset() ?? 0) - to) / step) - 1;
  const unit = slots === null ? "s" : behind === 1 ? "slot" : "slots";
  return <span className="expand-behind">{behind > 0 ? `stopped, ${count(behind)} ${unit} behind` : "stopped"}</span>;
}

/** When `slot` began to arrive, or the next with a clock where it was skipped; null where none has. */
async function clockOf(live: ReturnType<typeof useRequests>, slot: number): Promise<number | null> {
  try {
    const { rows } = await live.request("slot.range", { first_slot: slot, count: 4 * TURN });
    return rows.find((row) => row !== null && (row[1] & HAS_CLOCK) !== 0)?.[8] ?? null;
  } catch {
    return null;
  }
}

function EmptyRow({
  figure,
  answer,
  kept,
}: {
  figure: Figure;
  answer: Drawn["host"];
  /** Whether it keeps a chart's place, to zoom out over and so the others stay put. */
  kept: boolean;
}): ReactElement {
  const why = (
    <p className="expand-empty">
      {answer === "failed"
        ? "The validator did not answer."
        : answer === "unsupported"
          ? "This validator keeps no history of it."
          : "No readings in this window."}
    </p>
  );
  return (
    <div className={`expand-track is-${figure.tone}`}>
      <div className="expand-figures">
        <span className="expand-label">
          <i className="expand-swatch" aria-hidden="true" />
          {figure.label} <i>{figure.unit}</i>
        </span>
        {kept && (
          <>
            <span className="expand-value">—</span>
            <span className="expand-sub">&nbsp;</span>
          </>
        )}
      </div>
      {kept ? (
        <div className="expand-plot">
          <svg aria-hidden="true" />
          {why}
        </div>
      ) : (
        why
      )}
    </div>
  );
}

/** How tall a skipped slot's mark stands, of `HEIGHT`. */
const MARK = 5;

/** Every other turn of a run, and its skipped slots, across the whole axis. */
function runPaths({ first, state }: SlotRun): { turns: string; skipped: string } {
  const cell = WIDTH / state.length;
  const box = (from: number, slots: number, height: number): string =>
    `M${(from * cell).toFixed(2)},${HEIGHT}v${-height}h${(slots * cell).toFixed(2)}v${height}Z`;
  let turns = "";
  for (let slot = first - (first % (2 * TURN)); slot < first + state.length; slot += 2 * TURN) turns += box(slot - first, TURN, HEIGHT);
  const skipped = state.map((did, index) => (did === "skipped" ? box(index, 1, MARK) : "")).join("");
  return { turns, skipped };
}

const TrackRow = memo(function TrackRow({
  figure,
  track,
  words,
  settled,
  past,
  axis,
  run,
  frame,
  view,
  pick,
  onPick,
  onStep,
  first,
  ours,
}: {
  figure: Figure;
  track: Track;
  /** The track its latest, average and highest are read from. */
  words: Track;
  /** Whether the average stands in for the latest, which would change too fast to read. */
  settled: boolean;
  /** Whether its line runs on past the chart's edges. */
  past: boolean;
  /** What the chart is drawn along, of which `frame` shows the part in `view`. */
  axis: Axis;
  run: SlotRun | null;
  frame: Frame;
  view: Span;
  pick: number | null;
  onPick: OnPick;
  onStep: Zoom["onStep"];
  first: boolean;
  /** Our skips, marked. */
  ours?: SkipReport["own"];
}): ReactElement {
  const { edges } = track;
  const { latest } = words;
  const index = pick === null ? null : indexAt(edges, pick);
  const mean = index === null ? null : track.mean[index];
  const high = index === null ? null : track.high[index];
  const isSlots = run !== null && edges === run.starts;
  const drawn = useMemo(() => {
    if (isSlots) {
      const { top, cut } = reachOfBars(track);
      return { top, cut, line: null, area: null, bars: null, blocks: blocks(track.mean, top, WIDTH, HEIGHT) };
    }
    const last = track.mean.length - 1;
    const middle = (step: number): number => (edges[step] + edges[step + 1]) / 2;
    if (figure.bars) {
      const { top, cut } = reachOfBars(track);
      return { top, cut, line: null, area: null, bars: bars(track.mean, top, WIDTH, HEIGHT), blocks: null };
    }
    const { top, cut } = figure.sol ? reachOfLine(track) : reach(track);
    const clipped = (values: readonly (number | null)[]): (number | null)[] =>
      values.map((value) => (value === null ? null : Math.min(value, top)));
    // Each reading over its step's middle, but the first and last out to the edges of a chart that ends there.
    const placed = (step: number): number =>
      placeOf(axis, past || (step > 0 && step < last) ? middle(step) : step === 0 ? edges[0] : edges[last + 1]);
    return {
      top,
      cut,
      line: paths(clipped(track.mean), top, WIDTH, HEIGHT, placed).line,
      area: figure.sol ? null : paths(clipped(track.high), top, WIDTH, HEIGHT, placed).area,
      bars: null,
      blocks: null,
    };
  }, [figure, track, axis, edges, isSlots, past]);
  const behind = useMemo(() => (run ? runPaths(run) : null), [run]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const steps: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, PageDown: 10, PageUp: -10 };
    if (!(event.key in steps)) return;
    event.preventDefault();
    onStep(edges, steps[event.key]);
  };
  /** The slot picked, where each is drawn by itself; every chart's line stands on its middle. */
  const picked = run && pick !== null ? indexAt(run.starts, pick) : null;
  const x = pick === null ? null : frame.shareOf(run && picked !== null ? (run.starts[picked] + run.starts[picked + 1]) / 2 : pick) * WIDTH;
  const marks = useMemo(() => {
    if (!ours) return [];
    const times = isSlots
      ? ours.listed.map(({ slot }) => slot - run.first).filter((slot) => slot >= 0 && slot < edges.length - 1)
      : ours.steps;
    return times
      .map((step) => frame.shareOf((edges[step] + edges[step + 1]) / 2))
      .filter((share) => share >= 0 && share <= 1)
      .sort((a, b) => a - b);
  }, [ours, isSlots, run, edges, frame]);
  const say = (value: number | null): string => (value === null ? "—" : valueText(figure, value));

  return (
    <div className={`expand-track is-${figure.tone}`}>
      <div className="expand-figures">
        <span className="expand-label">
          <i className="expand-swatch" aria-hidden="true" />
          {figure.label} <i>{figure.unit}</i>
        </span>
        <span className="expand-value">
          {say(pick !== null ? mean : settled ? words.average : latest)}
          <i>{pick === null ? (settled ? "mean" : "latest") : high === null || say(high) === say(mean) ? "" : `to ${say(high)}`}</i>
        </span>
        <span className="expand-sub">
          {(!settled || pick !== null) && `mean ${say(words.average)} · `}
          <button type="button" onClick={() => onPick({ time: words.peak.time, held: true, slot: words.peak.slot ?? undefined })}>
            highest {say(words.peak.value)}
          </button>
        </span>
      </div>
      <div
        className="expand-plot"
        tabIndex={0}
        role="slider"
        aria-label={`${figure.label} ${figure.unit}`}
        aria-keyshortcuts="Plus - 0"
        aria-valuemin={Math.round(view.from)}
        aria-valuemax={Math.round(view.to)}
        aria-valuenow={Math.round(pick ?? view.to)}
        aria-valuetext={pick === null ? (settled ? `mean ${say(words.average)}` : `latest ${say(latest)}`) : `${whenText(pick)}, ${say(mean)}`}
        onKeyDown={onKeyDown}
      >
        <span className="expand-tick is-top">{say(drawn.top)}</span>
        <span className="expand-tick is-base">0</span>
        {marks.length > 0 && (
          <span className="expand-ours" aria-hidden="true">
            {labelledShares(marks).map((share) => (
              <i key={share} style={{ left: `clamp(16px, ${(share * 100).toFixed(2)}%, calc(100% - 16px))` }}>
                yours
              </i>
            ))}
          </span>
        )}
        <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
          {/* Clips what is stretched past the chart; the lines over it are not. */}
          <svg width={WIDTH} height={HEIGHT}>
            <g className="expand-roll">
              <g transform={frame.transform(WIDTH)}>
                {behind && <path className="expand-turns" d={behind.turns} />}
                {run && picked !== null && <TurnBox run={run} at={picked} />}
                {drawn.area !== null && <path className="chart-area" d={drawn.area} />}
                {drawn.line !== null && <path className="chart-line" d={drawn.line} />}
                {drawn.bars !== null && <path className="expand-bars" d={drawn.bars} />}
                {drawn.blocks !== null && <path className="expand-blocks" d={drawn.blocks} />}
                {isSlots && picked !== null && (
                  <path className="expand-block" d={blocks(track.mean.map((value, at) => (at === picked ? value : null)), drawn.top, WIDTH, HEIGHT)} />
                )}
                {isSlots && behind && <path className="expand-gone" d={behind.skipped} />}
              </g>
            </g>
          </svg>
          <line className="chart-grid" x1={0} x2={WIDTH} y1={0.5} y2={0.5} />
          <line className="chart-base" x1={0} x2={WIDTH} y1={HEIGHT - 0.5} y2={HEIGHT - 0.5} />
          {marks.map((share) => (
            <line key={share} className="expand-own" x1={share * WIDTH} x2={share * WIDTH} y1={0} y2={HEIGHT} />
          ))}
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

/** The turn of the slot picked, behind its bars. */
function TurnBox({ run: { first, state }, at }: { run: SlotRun; at: number }): ReactElement {
  const cell = WIDTH / state.length;
  const start = at - ((first + at) % TURN);
  return <rect className="expand-turn" x={start * cell} width={TURN * cell} y={0} height={HEIGHT} />;
}

/** The window's blocks the panel lists. `keys` is the order of each block's values. */
function Ranked({
  heading,
  figures,
  keys,
  blocks,
  onPick,
  onHover,
}: {
  heading: string;
  figures: readonly Figure[];
  keys: readonly string[];
  blocks: readonly TopBlock[];
  onPick: OnPick;
  /** Told as the mouse comes over the list and leaves it. */
  onHover: (over: boolean) => void;
}): ReactElement {
  const store = useStoreInstance();
  return (
    <div
      className="expand-ranked"
      style={{ "--figures": figures.length } as CSSProperties}
      onPointerEnter={({ pointerType }) => onHover(pointerType === "mouse")}
      onPointerLeave={() => onHover(false)}
    >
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
