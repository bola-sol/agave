/** One box that takes a request in plain words and answers it with charts from the slot history and
 *  the host's readings, and a figure where one is asked for. A hosted model the owner set up reads the
 *  request through this dashboard; otherwise the browser's own model picks the series and operation
 *  and nothing typed leaves the browser. The page works every figure out itself. */

import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
  type RefObject,
} from "react";
import {
  amount,
  asksWhy,
  BIN_COUNT,
  bucket,
  inSentence,
  HOST_SERIES,
  HOST_STEP_MILLIS,
  hostBins,
  leftOut,
  namesSeries,
  notDrawnNote,
  onWholeSpans,
  readWindow,
  recordedList,
  SERIES,
  SLOT_SERIES,
  windowLabel,
  windowOf,
  WINDOWS,
  windowShort,
  type Bins,
  type Series,
  type WindowRows,
  anchorOf,
  slotAfter,
  spanLabel,
} from "../ask";
import { ceiling, figure, paths } from "../chart";
import type { SlotRange } from "../slotHistory";
import {
  answerFigure,
  lasting,
  readAs,
  shareFigure,
  sharePair,
  withoutThreshold,
  type Answered as Worked,
  type FigureContext,
  type Mark,
  type Operation,
  type ThresholdRead,
} from "../askFigures";
import {
  earlierOn,
  hostedOff,
  modelName,
  useHosted,
  useViewerKeysAllowed,
  withEarlier,
  type EarlierHeld,
  type HostedFailure,
  type Route,
} from "../askHosted";
import { fits, forgetKey, saveKey, useViewerKey, type ViewerKey } from "../askKey";
import { ownerStepper, runLoop, toolRunner, viewerStepper, type Read } from "../askLoop";
import { anthropic } from "../askProvider";
import {
  encodeKept,
  hostedCharts,
  MAX_ITEMS,
  readKept,
  writeKept,
  type CardSet,
  type Charted,
  type ChartsAnswered,
} from "../askKept";
import { readingLine, readsPhrase } from "../askReads";
import { askModel, useAskModel, type AskModelSnapshot } from "../askModel";
import {
  earningsLine,
  OWN_KEYS,
  ownAmount,
  ownEmpty,
  ownFigure,
  ownLabel,
  ownReadings,
  production,
  readOwnBlocks,
  type OwnReading,
  type OwnWindow,
} from "../askOwn";
import {
  axisOf,
  blockPairs,
  blockUnit,
  measureOf,
  ownPairs,
  relateFigure,
  relation,
  stepPairs,
  trendSegment,
  within,
  type Axis,
  type Pair,
  type PairedBy,
} from "../askRelate";
import { readAsLine, readTyped, type Decline } from "../askSpec";
import { useBalancesHidden } from "../balances";
import { clockTime, count, dayText } from "../format";
import { barIndex, nearestIndex, nearestPoint, stepIndex } from "../askPick";
import { heldShortLabel, type BlockHead } from "../produced";
import { HOME, openAddress, plainClick, routeAddress, slotAddress } from "../route";
import type { Store } from "../store";
import type { EpochEarnings, HostRange, LeaderSlotCounts, TipRates } from "../types";
import { useRequests } from "../useStore";

type Answered =
  | { kind: "asking"; reading?: string }
  | ChartsAnswered
  | { kind: "why" }
  | { kind: "none" }
  | { kind: "offtopic" }
  | { kind: "failed"; reason: "timeout" | "model" | HostedFailure };

interface Item {
  id: number;
  typed: string;
  answer: Answered;
  /** The hosted model asked, or null for Chrome's. */
  hosted: string | null;
  /** What the viewer set on the card, kept with it. */
  set: CardSet;
  /** Kept from an earlier visit, so read only once scrolled to. */
  restored: boolean;
}

/** The chart answers kept in this browser, newest first. */
function restore(): Item[] {
  const kept = readKept();
  return kept.map(({ typed, answer, set }, index) => ({
    id: kept.length - index,
    typed,
    answer,
    hosted: answer.by,
    set,
    restored: true,
  }));
}

const EXAMPLES: readonly string[] = [
  "Shreds per second over the past hour",
  "Replay time, last 15 minutes",
  "Total fees over the past 6 hours",
  "CPU use over the past hour",
];

/** Earlier questions a hosted model is shown with a new one. */
const MAX_EARLIER = 3;

const DECLINED: Record<Decline, Answered> = {
  not_recorded: { kind: "none" },
  unclear: { kind: "failed", reason: "unclear" },
  off_topic: { kind: "offtopic" },
};

export function AskPage(): ReactElement {
  const model = useAskModel();
  const hosted = useHosted();
  const viewerKeys = useViewerKeysAllowed();
  const allowed = viewerKeys === true;
  // Said not used only once the server has answered, so a key in use is never offered for forgetting.
  const unused = viewerKeys === false;
  const viewer = useViewerKey();
  // A viewer's own key comes first, then the owner's, then Chrome's model.
  const mine = allowed ? viewer : null;
  const remote = mine ? mine.model : hosted;
  const [typed, setTyped] = useState("");
  const [items, setItems] = useState<Item[]>(restore);
  const nextId = useRef(items.length + 1);
  const written = useRef<string | null>(null);
  const stop = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const answers = useRef<HTMLDivElement>(null);
  const earlier = useRef<EarlierHeld>({ route: null, list: [] });
  const live = useRequests();

  const nano = model.state === "ready";
  const ready = remote !== null || nano;
  useEffect(() => {
    if (!nano || remote !== null) return;
    askModel.warm();
    askModel.warmFigures();
  }, [nano, remote]);
  useEffect(() => () => stop.current?.abort(), []);
  // Chart answers are kept until closed; what was restored is already stored.
  useEffect(() => {
    const text = encodeKept(items);
    const before = written.current;
    written.current = text;
    if (before !== null && before !== text) writeKept(text);
  }, [items]);

  // Until the operation is read too, so the two prompts of one request never queue behind another's.
  const busy = items.some(
    (item) => item.answer.kind === "asking" || (item.answer.kind === "charts" && item.answer.operation === "pending"),
  );
  const open = ready && !busy;

  /** Puts an answer in place of the request's, or takes the request away for null. */
  const settleFor =
    (id: number) =>
    (answer: Answered | null): void =>
      setItems((held) =>
        answer === null
          ? held.filter((item) => item.id !== id)
          : held.map((item) => (item.id === id ? { ...item, answer } : item)),
      );

  const ask = (text: string): void => {
    const request = text.trim();
    if (!request || !open) return;
    const id = nextId.current;
    nextId.current += 1;
    const settle = settleFor(id);
    const add = (answer: Answered): void =>
      setItems((held) => [{ id, typed: request, answer, hosted: remote, set: {}, restored: false }, ...held].slice(0, MAX_ITEMS));
    setTyped("");
    // Chrome's model cannot read the records, so a cause is answered with a fixed line.
    if (remote === null && asksWhy(request)) {
      add({ kind: "why" });
      return;
    }
    add({ kind: "asking" });
    const controller = new AbortController();
    stop.current = controller;
    if (remote === null) {
      askNano(request, id, controller);
      return;
    }
    const began = performance.now();
    const route: Route = mine ? "viewer" : "owner";
    const before = earlierOn(earlier.current, route);
    const newest = live.get("summary", "completed_slot") ?? null;
    const stepper = mine
      ? viewerStepper(anthropic, request, before, newest, mine.key, mine.model, toolRunner(live))
      : ownerStepper(request, before);
    const onReads = (reads: readonly Read[]): void =>
      setItems((held) =>
        held.map((item) =>
          item.id === id && item.answer.kind === "asking" ? { ...item, answer: { kind: "asking", reading: readingLine(reads) } } : item,
        ),
      );
    void runLoop(stepper, controller.signal, onReads).then((reply) => {
      if (reply.kind === "stopped") {
        settle(null);
        return;
      }
      if (reply.kind === "failed") {
        if (reply.reason === "off" && !mine) hostedOff();
        // The owner's allowance is spent for the day: Chrome's model answers where it can.
        if (!mine && (reply.reason === "capped" || reply.reason === "off") && nano) {
          setItems((held) => held.map((item) => (item.id === id ? { ...item, hosted: null } : item)));
          if (asksWhy(request)) settle({ kind: "why" });
          else askNano(request, id, controller);
        } else settle({ kind: "failed", reason: reply.reason });
        return;
      }
      if (reply.kind === "decline") {
        settle(DECLINED[reply.reason]);
        return;
      }
      const millis = performance.now() - began;
      const { spec } = reply;
      if (spec.series.length === 0 && !spec.leaderSlots && !spec.earnings) {
        settle({ kind: "none" });
        return;
      }
      earlier.current = withEarlier(earlier.current, route, { question: request, read_as: readAsLine(spec) }, MAX_EARLIER);
      settle(hostedCharts(spec, remote, mine !== null, reply.reads, millis));
    });
  };

  /** Chrome's model picks the series and the operation; the rest is read from the words. */
  const askNano = (request: string, id: number, controller: AbortController): void => {
    const settle = settleFor(id);
    const began = performance.now();
    // Asked at once; whichever lands first waits for the other in these.
    let operation: Operation | null | "pending" = "pending";
    let operationMillis: number | null = null;
    void askModel.pickOperation(request, controller.signal).then((read) => {
      operation = read;
      operationMillis = performance.now() - began;
      setItems((held) =>
        held.map((item) =>
          item.id === id && item.answer.kind === "charts"
            ? { ...item, answer: { ...item.answer, operation: read, operationMillis } }
            : item,
        ),
      );
    });
    const reading = readTyped(request);
    void askModel.pickSeries(request, controller.signal).then((picked) => {
      // A question about our leader slots takes no series the request does not name, as "skips" is none.
      const production = reading.production;
      const unnamed = picked.kind === "series" && !picked.series.some((series) => namesSeries(request, series));
      if (picked.kind === "series" && !(production && unnamed)) {
        settle({
          kind: "charts",
          charts: picked.series.map((series) => ({ series, closest: !namesSeries(request, series) })),
          // The values compared against are no window, as "under 5 s" would read.
          asked: windowOf(picked.series.reduce((text, series) => withoutThreshold(text, series), request)),
          pickedMillis: performance.now() - began,
          note: notDrawnNote(leftOut(request, picked.series, SERIES), picked.unmatched),
          operation,
          operationMillis,
          reading,
          by: null,
          yours: false,
          reads: [],
          spec: null,
        });
        return;
      }
      // Our leader slots and what we earned are answered without a series of the slot history.
      if (picked.kind !== "failed" && (production || reading.earned)) {
        settle({
          kind: "charts",
          charts: [],
          asked: windowOf(request),
          pickedMillis: performance.now() - began,
          note: null,
          operation,
          operationMillis,
          reading,
          by: null,
          yours: false,
          reads: [],
          spec: null,
        });
        return;
      }
      // Nothing to work a figure out for.
      controller.abort();
      if (picked.kind === "failed") settle(picked.reason === "stopped" ? null : { kind: "failed", reason: picked.reason });
      else settle({ kind: "none" });
    });
  };

  const close = (id: number): void => {
    const at = items.findIndex((item) => item.id === id);
    const item = items[at];
    if (!item) return;
    // A request still being read is stopped, so the box opens again.
    if (item.answer.kind === "asking" || (item.answer.kind === "charts" && item.answer.operation === "pending")) {
      stop.current?.abort();
    }
    setItems((held) => held.filter((one) => one.id !== id));
    // The focus goes to the next answer's close button, or back to the box.
    const next = items[at + 1] ?? items[at - 1];
    requestAnimationFrame(() => {
      const button = next && answers.current?.querySelector<HTMLButtonElement>(`[data-item="${next.id}"] > .ask-close`);
      (button ?? input.current)?.focus();
    });
  };

  const setCard = (id: number, patch: CardSet): void =>
    setItems((held) => held.map((item) => (item.id === id ? { ...item, set: { ...item.set, ...patch } } : item)));

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    ask(typed);
  };

  // Answers already given stay on screen when the hosted model goes away.
  if (model.state === "unavailable" && remote === null && !allowed && items.length === 0) {
    return (
      <div className="ask">
        <section className="card ask-box">
          <h2 className="card-title">Ask</h2>
          <p className="ask-plain">Ask needs the language model built into desktop Chrome, which this browser does not offer.</p>
          {unused && viewer && <UnusedKey />}
        </section>
      </div>
    );
  }

  return (
    <div className="ask">
      <section className="card ask-box">
        <div className="card-head">
          <h2 className="card-title">Ask</h2>
          <ModelPill remote={remote} yours={mine !== null} chrome={model.state !== "unavailable"} />
        </div>
        <form className="ask-form" onSubmit={submit}>
          <input
            ref={input}
            className="ask-input"
            type="search"
            value={typed}
            disabled={!ready}
            onChange={(event) => setTyped(event.target.value)}
            placeholder="Ask for a chart or a figure"
            aria-label="Request"
            maxLength={remote === null ? 200 : 300}
          />
          <button type="submit" className="ask-send" disabled={!open || !typed.trim()}>
            Ask
          </button>
        </form>
        <div className="ask-examples">
          {EXAMPLES.map((example) => (
            <button key={example} type="button" className="ask-example" disabled={!open} onClick={() => ask(example)}>
              {example}
            </button>
          ))}
        </div>
        {!ready && model.state !== "unavailable" && <AskDownload model={model} />}
        {!ready && model.state === "unavailable" && allowed && (
          <p className="ask-plain">Add an Anthropic key below to ask from this browser.</p>
        )}
        {allowed && <KeySettings held={viewer} />}
        {unused && viewer && <UnusedKey />}
      </section>
      <div className="ask-answers" ref={answers}>
        {items.map((item) => (
          <AnswerItem key={item.id} item={item} onClose={close} onSet={setCard} />
        ))}
      </div>
    </div>
  );
}

/** Which model answers, with where the questions go on hover. */
function ModelPill({ remote, yours, chrome }: { remote: string | null; yours: boolean; chrome: boolean }): ReactElement {
  const [label, where] =
    remote !== null
      ? yours
        ? [`Model: ${modelName(remote)} · your key`, "Questions, and the records read to answer them, go from this browser to Anthropic with your key."]
        : [`Model: ${modelName(remote)}`, "Questions, and the records read to answer them, are sent to Anthropic."]
      : chrome
        ? ["Model: Chrome built-in", "Answered on this device; nothing typed leaves the browser."]
        : ["No model", "No model answers in this browser now."];
  return (
    <span className="ask-model" title={where}>
      {label}
    </span>
  );
}

/** A key kept from a visit when viewers could give one, which this dashboard no longer takes. */
function UnusedKey(): ReactElement {
  return (
    <p className="ask-plain ask-key-unused">
      An Anthropic key kept in this browser is not used here.{" "}
      <button type="button" className="ask-key-forget" onClick={forgetKey}>
        Forget it
      </button>
    </p>
  );
}

/** Where a viewer gives their own Anthropic key, which this browser alone sends, to Anthropic. */
function KeySettings({ held }: { held: ViewerKey | null }): ReactElement {
  const [key, setKey] = useState("");
  const [model, setModel] = useState(held?.model ?? anthropic.defaultModel);
  const [remember, setRemember] = useState(held?.remembered ?? false);
  const next = key.trim() || held?.key || "";
  const savable = fits(next, model.trim());
  const save = (event: FormEvent): void => {
    event.preventDefault();
    if (!savable) return;
    saveKey({ key: next, model: model.trim(), remembered: remember });
    setKey("");
  };
  return (
    <details className="ask-key">
      <summary>{held ? `Your Anthropic key · ${modelName(held.model)}` : "Use your own Anthropic key"}</summary>
      <form className="ask-key-form" onSubmit={save}>
        <label className="ask-key-field">
          <span>Key</span>
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={key}
            placeholder={held ? "Saved; type a new one to replace it" : "sk-ant-…"}
            onChange={(event) => setKey(event.target.value)}
          />
        </label>
        <label className="ask-key-field">
          <span>Model</span>
          <input spellCheck={false} value={model} onChange={(event) => setModel(event.target.value)} />
        </label>
        <label className="ask-key-remember">
          <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} />
          Remember on this device
        </label>
        <div className="ask-key-actions">
          <button type="submit" className="ask-send" disabled={!savable}>
            Save
          </button>
          {held && (
            <button type="button" className="ask-send" onClick={forgetKey}>
              Forget
            </button>
          )}
        </div>
        <p className="ask-key-note">
          This browser sends the key to Anthropic alone, and questions are billed to it. The dashboard's server never sees
          it, but its owner serves this page.
        </p>
      </form>
    </details>
  );
}

function CloseAnswer({ id, onClose }: { id: number; onClose: (id: number) => void }): ReactElement {
  return (
    <button type="button" className="ask-close" aria-label="Close this answer" title="Close" onClick={() => onClose(id)}>
      <svg viewBox="0 0 12 12" aria-hidden="true">
        <path d="M2 2l8 8M10 2l-8 8" />
      </svg>
    </button>
  );
}

/** Re-reads a card's window up to now. */
function RefreshAnswer({ busy, reading, onRefresh }: { busy: boolean; reading: boolean; onRefresh: () => void }): ReactElement {
  return (
    <button
      type="button"
      className={busy && reading ? "ask-refresh is-busy" : "ask-refresh"}
      aria-label="Refresh this answer"
      aria-disabled={busy}
      title="Refresh"
      onClick={busy ? undefined : onRefresh}
    >
      <svg viewBox="0 0 12 12" aria-hidden="true">
        <path d="M10 6a4 4 0 1 1-1.2-2.85M10 1.5v2.2H7.8" />
      </svg>
    </button>
  );
}

/** True once the element has come near the screen, and from the start for an eager one. */
function useSeen(holder: RefObject<HTMLElement | null>, eager: boolean): boolean {
  const [seen, setSeen] = useState(() => eager || typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const node = holder.current;
    if (seen || !node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
      },
      { rootMargin: "200px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [seen, holder]);
  return seen;
}

/** One answer with its close button; a kept one reads its history only once scrolled to. */
function AnswerItem({
  item,
  onClose,
  onSet,
}: {
  item: Item;
  onClose: (id: number) => void;
  onSet: (id: number, patch: CardSet) => void;
}): ReactElement {
  const holder = useRef<HTMLDivElement>(null);
  const seen = useSeen(holder, !item.restored);
  return (
    <div ref={holder} className="ask-item" data-item={item.id}>
      <Answer item={item} seen={seen} onSet={(patch) => onSet(item.id, patch)} />
      <CloseAnswer id={item.id} onClose={onClose} />
    </div>
  );
}

function AskDownload({ model }: { model: AskModelSnapshot }): ReactElement | null {
  // The check answers within a frame or two, so a line for it would only flash.
  if (model.state === "checking") return null;
  if (model.state === "downloadable") {
    return (
      <div className="ask-download">
        <p className="ask-plain">
          {model.downloadFailed
            ? "The download did not finish."
            : "Chrome's built-in model is not on this device yet. It is a one-off download of a few gigabytes."}
        </p>
        <button type="button" className="ask-send" onClick={askModel.download}>
          {model.downloadFailed ? "Try again" : "Download"}
        </button>
      </div>
    );
  }
  if (model.state !== "downloading") return null;
  const percent = model.progress === null ? null : Math.round(model.progress * 100);
  return (
    <div className="ask-download">
      <p className="ask-plain">
        {percent === null ? "Chrome is downloading its model…" : percent >= 100 ? "Downloaded. Loading the model…" : `Downloading Chrome's model: ${percent}%`}
      </p>
      {percent !== null && (
        <div className="ask-progress" role="progressbar" aria-label="Model download" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
          <span style={{ width: `${percent}%` }} />
        </div>
      )}
    </div>
  );
}

function Answer({ item, seen, onSet }: { item: Item; seen: boolean; onSet: (patch: CardSet) => void }): ReactElement {
  const { answer, typed, hosted } = item;
  if (answer.kind === "charts") return <ScopedAnswer typed={typed} answer={answer} set={item.set} seen={seen} onSet={onSet} />;
  const plain =
    answer.kind === "asking"
      ? hosted === null
        ? PLAIN.asking
        : (answer.reading ?? "Asking the hosted model…")
      : PLAIN[answer.kind === "failed" ? answer.reason : answer.kind];
  return (
    <section className="card ask-answer">
      <p className="ask-asked">{typed}</p>
      <p className="ask-plain" role="status">
        {plain}
      </p>
      {answer.kind === "none" && (
        <p className="ask-source">
          Recorded per slot: {RECORDED_SLOTS}. Recorded for the host: {RECORDED_HOST}.
        </p>
      )}
    </section>
  );
}

const RECORDED_SLOTS = recordedList(SLOT_SERIES);
const RECORDED_HOST = recordedList(HOST_SERIES);

const PLAIN: Record<"asking" | "why" | "none" | "offtopic" | "timeout" | "model" | HostedFailure, string> = {
  asking: "Asking Chrome's model…",
  why: "This version draws charts and works out figures; it does not explain causes.",
  none: "Nothing this validator records matches that.",
  offtopic: "This page answers questions about this validator's records.",
  timeout: "Chrome's model took too long.",
  model: "Chrome's model did not answer.",
  capped: "The hosted model's allowance for today is spent; it starts again at midnight UTC.",
  limited: "Too many questions from here for now; try again in a few minutes.",
  busy: "The hosted model is busy; try again shortly.",
  off: "The hosted model is no longer available here.",
  refused: "The hosted model declined to answer that.",
  unclear: "The hosted model could not tell what to draw; try naming the series.",
  provider: "The hosted model did not answer.",
  slow: "The hosted model took too long.",
  badkey: "Anthropic refused this key; check it in the key settings above.",
  badmodel: "Anthropic does not offer this model to this key; check it in the key settings above.",
};

type Loaded =
  | { state: "loading" }
  | { state: "empty" }
  | { state: "failed" }
  | { state: "unheld" }
  | {
      state: "ready";
      /** The slot the window was laid around and when it was, or null for one ending now. */
      anchor: { slot: number; time: number } | null;
      /** The window these readings were read for, which a figure names. */
      millis: number;
      from: number;
      to: number;
      bins: readonly (Bins | null)[];
      /** The window's blocks and host readings as read, which a comparison pairs. */
      rows: WindowRows["rows"] | null;
      range: HostRange | null;
      /** What the slot history gave, or null for a request with no per-slot series. */
      slots: { count: number; reached: boolean } | null;
      /** How the host's readings came, or null for a request with none. */
      host: { stepMillis: number; heldFrom: number | null } | null;
      /** A share's whole where it came by rule and has no panel of its own. */
      whole: Bins | null;
    };

/** Whether the validator can be asked now, and for the slot history whether its tip is known; a
 *  boolean, so a card redraws only when it flips. */
function useCanRead(live: Store, needsTip: boolean): boolean {
  // The clock offset comes with the first message after a connection opens; without it a window
  // would be laid on the viewer's clock, not the validator's.
  const read = (): boolean =>
    live.getConnection() === "open" &&
    live.getClockOffset() !== null &&
    (!needsTip || live.get("summary", "completed_slot") !== undefined);
  return useSyncExternalStore(live.subscribe, read, read);
}

const WAITING: Record<"offline" | "loading" | "empty" | "failed" | "unheld", string> = {
  unheld: "The slot asked about is not in the history held.",
  offline: "Waiting for the validator…",
  loading: "Reading the history…",
  empty: "No readings in that window.",
  failed: "The validator did not answer.",
};

/** What every card of an answer takes. */
interface CardProps {
  typed: string;
  answer: ChartsAnswered;
  /** What the viewer set on the card before, which it starts from. */
  set: CardSet;
  /** False until the card has come near the screen, and nothing is read before. */
  seen: boolean;
  onSet: (patch: CardSet) => void;
  /** Told of a refresh, where the answer has another side to read again. */
  onRefresh?: () => void;
}

type Scope = "ours" | "all";

/** A request our own blocks can answer starts on them when it says so, and either way can switch. */
function ScopedAnswer(props: CardProps): ReactElement {
  const { answer, set, onSet } = props;
  const { reading } = answer;
  // A window around a slot is drawn from every leader's blocks, which our block list does not lay out.
  const anchored = answer.asked.slot !== null && answer.asked.slot !== undefined;
  const ownable = useMemo(
    () => !anchored && (answer.charts.some((chart) => OWN_KEYS.has(chart.series.key)) || reading.production || reading.earned),
    [anchored, answer.charts, reading],
  );
  const [scope, setScope] = useState<Scope>(() => (ownable ? (set.scope ?? (reading.ours ? "ours" : "all")) : "all"));
  // Each side is drawn once first shown and kept until a refresh, so switching back keeps its readings.
  const [shown, setShown] = useState<ReadonlySet<Scope>>(() => new Set([scope]));
  const holder = useRef<HTMLDivElement>(null);
  const switched = useRef(false);
  const choose = (next: Scope): void => {
    switched.current = true;
    setScope(next);
    onSet({ scope: next });
    setShown((held) => (held.has(next) ? held : new Set([...held, next])));
  };
  // The pressed button of the side now shown takes the focus the other side's button had.
  useEffect(() => {
    if (!switched.current) return;
    switched.current = false;
    holder.current?.querySelector<HTMLButtonElement>(`[data-scope="${scope}"] .ask-scope [aria-pressed="true"]`)?.focus();
  }, [scope]);
  // The side not shown is dropped, so it reads again when next shown.
  const onRefresh = (): void => setShown(new Set([scope]));
  const toggle = ownable ? <ScopeToggle scope={scope} onScope={choose} /> : null;
  if (!ownable) return <ChartsAnswer {...props} toggle={null} />;
  // With no series, every leader has nothing to draw.
  if (answer.charts.length === 0) return <OwnAnswer {...props} toggle={null} />;
  return (
    <div ref={holder} className="ask-scoped">
      {shown.has("ours") && (
        <div data-scope="ours" hidden={scope !== "ours"}>
          <OwnAnswer {...props} onRefresh={onRefresh} toggle={toggle} />
        </div>
      )}
      {shown.has("all") && (
        <div data-scope="all" hidden={scope !== "all"}>
          <ChartsAnswer {...props} onRefresh={onRefresh} toggle={toggle} />
        </div>
      )}
    </div>
  );
}

function ScopeToggle({ scope, onScope }: { scope: Scope; onScope: (scope: Scope) => void }): ReactElement {
  return (
    <div className="toggle-group ask-scope" role="group" aria-label="Blocks">
      <button type="button" aria-pressed={scope === "ours"} onClick={() => onScope("ours")}>
        Our blocks
      </button>
      <button type="button" aria-pressed={scope === "all"} onClick={() => onScope("all")}>
        Every leader
      </button>
    </div>
  );
}

function ChartsAnswer({ typed, answer, set, seen, onSet, onRefresh, toggle }: CardProps & { toggle: ReactElement | null }): ReactElement {
  const { charts, asked, operation, reading } = answer;
  // Asked of our own blocks with nothing they measure: every leader's chart, said so.
  const perSlotAsked = charts.some((chart) => chart.series.source === "slots");
  const note =
    [answer.note, toggle === null && perSlotAsked && reading.ours ? NOT_OURS : null].filter(Boolean).join(" ") || null;
  // Always the live validator: a request for the past hour means the hour up to now.
  const live = useRequests();
  const perSlot = charts.some((chart) => chart.series.source === "slots");
  const connected = useCanRead(live, perSlot);
  const canRead = connected && seen;
  // A window and how often it was picked: picking the one shown reads it again.
  const [pick, setPick] = useState(() => ({ millis: set.window ?? asked.millis, turn: 0 }));
  const { millis } = pick;
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const drawn = useRef<typeof pick | null>(null);
  // Read from the request alone, so the window's blocks can be counted against them as it loads.
  const thresholds = useMemo(() => charts.map((chart) => reading.threshold(chart.series, false)), [reading, charts]);
  const pair = useMemo(() => sharePair(charts.map((chart) => chart.series)), [charts]);
  // Only a comparison pairs the window's blocks, so only it keeps them.
  const relating = operation === "relate";

  useEffect(() => {
    // A reconnect reads again only what is not yet drawn, and leaves a drawn chart at its own time.
    if (!canRead || drawn.current === pick) return;
    const hostKeys = charts.filter((chart) => chart.series.source === "host").map((chart) => chart.series.key);
    const tip = live.get("summary", "completed_slot");
    if (perSlot && tip === undefined) return;
    let stale = false;
    // Row times are the validator's clock. Both ends are whole host steps, so every chart of the
    // request covers the same span.
    const now = Date.now() - (live.getClockOffset() ?? 0);
    const range = (first: number, size: number): Promise<SlotRange> => live.request("slot.range", { first_slot: first, count: size });
    setLoaded({ state: "loading" });
    const anchored = asked.slot === null || asked.slot === undefined ? Promise.resolve(null) : anchorOf(range, asked.slot);
    anchored
      .then((anchor) => {
        if (stale) return null;
        if (asked.slot !== null && asked.slot !== undefined && anchor === null) {
          setLoaded({ state: "unheld" });
          return null;
        }
        // Around a slot: half the span either side, reaching no later than now.
        const end = anchor === null ? now : Math.min(now, anchor.time + pick.millis / 2);
        const to = Math.floor(end / HOST_STEP_MILLIS) * HOST_STEP_MILLIS;
        const from = Math.floor((to - pick.millis) / HOST_STEP_MILLIS) * HOST_STEP_MILLIS;
        // Around a slot, the read starts at the first slot past the window's end, found by its clock.
        const top =
          anchor === null || tip === undefined
            ? Promise.resolve(tip)
            : slotAfter(range, anchor.slot, Math.max(anchor.slot, tip), to);
        // One read of each source for every chart of the request.
        const rows = perSlot ? top.then((held) => (held === undefined ? null : readWindow(range, held, from))) : null;
        const host =
          hostKeys.length > 0 ? live.request("host.range", { series: hostKeys, from, to, points: BIN_COUNT }) : null;
        return Promise.all([rows, host]).then(([slotRows, readings]) => ({
          anchor,
          from,
          to,
          slotRows,
          readings,
          hostAsked: host !== null,
        }));
      })
      .then((read) => {
        if (stale || read === null) return;
        const { anchor, from, to, readings: hostRange, hostAsked } = read;
        // A window around a slot reads on past its end; those rows are none of it.
        const slotRows =
          anchor === null || read.slotRows === null
            ? read.slotRows
            : { ...read.slotRows, rows: read.slotRows.rows.filter(([time]) => time <= to) };
        if (stale) return;
        // A refusal comes back as a value too, without the series.
        const readings = hostRange && Array.isArray(hostRange.series) ? hostRange : null;
        if (hostAsked && readings === null) {
          setLoaded({ state: "failed" });
          return;
        }
        const bins = charts.map(({ series }, index) => {
          const compared = thresholds[index];
          const fits = compared && !("wrong" in compared) ? compared : null;
          if (series.source === "host") return readings && hostBins(readings, series);
          const bins = slotRows && bucket(slotRows.rows, series, from, to, BIN_COUNT, fits?.value, fits?.inclusive);
          // A rate's line and figures leave out spans that held blocks for part of their seconds.
          return bins && series.rate ? onWholeSpans(bins) : bins;
        });
        const whole =
          pair?.byRule && slotRows && pair.whole.source === "slots" ? bucket(slotRows.rows, pair.whole, from, to) : null;
        drawn.current = pick;
        setLoaded(
          bins.some((held) => held !== null)
            ? {
                state: "ready",
                anchor,
                millis: pick.millis,
                from,
                to,
                bins,
                rows: relating ? (slotRows?.rows ?? null) : null,
                range: relating ? readings : null,
                slots: slotRows && { count: slotRows.rows.length, reached: slotRows.reached },
                host: readings && { stepMillis: readings.step_ms, heldFrom: readings.held_from },
                whole,
              }
            : { state: "empty" },
        );
      })
      .catch(() => {
        if (!stale) setLoaded({ state: "failed" });
      });
    return () => {
      stale = true;
    };
  }, [canRead, live, pick, charts, perSlot, thresholds, pair, relating, asked.slot]);

  const read = operation === "pending" ? null : operation;
  const worked = useMemo(() => {
    if (loaded.state !== "ready" || read === null) return { panels: charts.map(() => null), share: null };
    const base: Omit<FigureContext, "threshold"> = {
      window: spanLabel(loaded.millis, loaded.anchor?.slot),
      comparing: reading.comparing,
      clock: clockTime,
    };
    const panels = charts.map((chart, index) =>
      answerFigure(reading.directed(read, chart.series), chart.series, loaded.bins[index] ?? null, {
        ...base,
        threshold: thresholds[index],
      }),
    );
    let share: Worked = null;
    if (read === "share") {
      const part = pair ? (loaded.bins[charts.findIndex((chart) => chart.series === pair.part)] ?? null) : null;
      const whole = pair
        ? pair.byRule
          ? loaded.whole
          : (loaded.bins[charts.findIndex((chart) => chart.series === pair.whole)] ?? null)
        : null;
      share = shareFigure(pair, part, whole, { ...base, threshold: null });
    }
    return { panels, share };
  }, [loaded, read, charts, thresholds, pair, reading]);

  const related = useMemo((): Related | { unfit: string } | null => {
    if (read !== "relate") return null;
    if (charts.length !== 2) return { unfit: `A comparison takes two series; this request has ${charts.length}.` };
    if (loaded.state !== "ready") return null;
    const [x, y] = [charts[0].series, charts[1].series];
    const pairs =
      x.source === "slots" && y.source === "slots"
        ? loaded.rows
          ? blockPairs(loaded.rows, x, y, loaded.from, loaded.to)
          : []
        : loaded.range
          ? stepPairs(loaded.rows, loaded.range, x, y, hostBins)
          : [];
    const by: PairedBy = x.source === "slots" && y.source === "slots" ? "block" : "step";
    return relateOf(pairs, x, y, by, spanLabel(loaded.millis, loaded.anchor?.slot), false);
  }, [read, charts, loaded]);

  const choose = (next: number): void => {
    setPick((held) => ({ millis: next, turn: held.turn + 1 }));
    onSet({ window: next });
  };
  const refresh = (): void => {
    setPick((held) => ({ ...held, turn: held.turn + 1 }));
    onRefresh?.();
  };
  const own = WINDOWS.some((entry) => entry.millis === asked.millis);
  const waiting = loaded.state === "ready" ? "empty" : loaded.state === "loading" && !connected ? "offline" : loaded.state;
  return (
    <section className="card ask-answer">
      <div className="ask-head">
        <p className="ask-asked">{typed}</p>
        {toggle}
        <div className="toggle-group ask-windows" role="group" aria-label="Window">
          {!own && (
            <button type="button" aria-pressed={asked.millis === millis} onClick={() => choose(asked.millis)}>
              {windowShort(asked.millis)}
            </button>
          )}
          {WINDOWS.map((entry) => (
            <button key={entry.label} type="button" aria-pressed={entry.millis === millis} onClick={() => choose(entry.millis)}>
              {entry.label}
            </button>
          ))}
        </div>
      </div>
      {note !== null && (
        <p className="ask-note" role="status">
          {note}
        </p>
      )}
      <p className="ask-announce" role="status">
        {announcement(related ? { panels: ["unfit" in related ? related : related.worked], share: null } : worked)}
      </p>
      {worked.share && <FigureLine worked={worked.share} />}
      {related && "unfit" in related && <FigureLine worked={related} />}
      {related && !("unfit" in related) ? (
        <RelatePanel related={related} />
      ) : read === "relate" && charts.length === 2 ? (
        <p className="ask-plain ask-waiting" role="status">
          {WAITING[waiting]}
        </p>
      ) : (
        <div className="ask-charts">
          {charts.map((chart, index) => (
            <SeriesPanel
              key={chart.series.key}
              chart={chart}
              bins={loaded.state === "ready" ? loaded.bins[index] : null}
              waiting={WAITING[waiting]}
              announce={loaded.state === "ready" || index === 0}
              operation={reading.directed(read, chart.series)}
              threshold={thresholds[index]}
              worked={worked.panels[index]}
              anchor={loaded.state === "ready" ? loaded.anchor : null}
            />
          ))}
        </div>
      )}
      <p className="ask-source">
        {[
          ...(loaded.state === "ready" ? sources(loaded, spanLabel(loaded.millis, loaded.anchor?.slot)) : []),
          modelLine(answer),
          ...(loaded.state === "ready" ? shortfalls(loaded) : []),
          ...(asked.clamped ? ["windows run from 5 minutes to 6 hours"] : []),
        ].join(" · ")}
      </p>
      <RefreshAnswer busy={loaded.state === "loading"} reading={canRead} onRefresh={refresh} />
    </section>
  );
}

type Ready = Extract<Loaded, { state: "ready" }>;

/** Near either edge the anchor's label runs inward from the line, so it stays over the chart. */
function edgeOf(share: number): string {
  if (share > 0.8) return " ask-anchor-label-end";
  if (share < 0.2) return " ask-anchor-label-start";
  return "";
}

const NOT_OURS = "Not measured for our own blocks; this is every leader's.";

/** A window over our blocks: this epoch or the last by slot, or a span of time. */
type OwnPick = { window: "this" | "last" | number; turn: number };

type OwnLoaded =
  | { state: "loading" }
  | { state: "failed" }
  | {
      state: "ready";
      label: string;
      /** The epoch the window is, or null for a span of time. */
      epoch: number | null;
      current: boolean;
      blocks: readonly BlockHead[];
      /** False where the block list ran out before the window began. */
      reached: boolean;
      counts: LeaderSlotCounts | undefined;
      /** The This epoch card's line, or null where the card would not show it. */
      earnings: EpochEarnings | null;
      rates: TipRates | undefined;
    };

const EPOCH_WINDOWS: readonly { key: "this" | "last"; label: string }[] = [
  { key: "this", label: "This epoch" },
  { key: "last", label: "Last epoch" },
];

/** The fees series, which a request for what we earned answers when the model picked none. */
const FEES = SERIES.find((series) => series.key === "fees");

/** Figures over the blocks this validator built and the cluster kept, from the Slots page's list. */
function OwnAnswer({ typed, answer, set, seen, onSet, onRefresh, toggle }: CardProps & { toggle: ReactElement | null }): ReactElement {
  const { charts, asked, operation, reading } = answer;
  const live = useRequests();
  const connected = useCanRead(live, false);
  const canRead = connected && seen;
  const hasEpoch = useSyncExternalStore(live.subscribe, () => live.get("epoch", "new") !== undefined);
  const balancesHidden = useBalancesHidden();
  // An epoch or window the request named stands; otherwise this epoch.
  const [pick, setPick] = useState<OwnPick>(() => ({
    window: set.own ?? reading.epoch ?? (asked.given ? asked.millis : "this"),
    turn: 0,
  }));
  const [loaded, setLoaded] = useState<OwnLoaded>({ state: "loading" });
  const drawn = useRef<OwnPick | null>(null);
  const earned = reading.earned;
  const shown = useMemo(() => {
    const own = charts.filter((chart) => OWN_KEYS.has(chart.series.key)).map((chart) => chart.series);
    return own.length === 0 && earned && FEES ? [FEES] : own;
  }, [charts, earned]);
  const others = charts.filter((chart) => !OWN_KEYS.has(chart.series.key)).map((chart) => chart.series.label);
  const thresholds = useMemo(() => shown.map((series) => reading.threshold(series, true)), [reading, shown]);

  useEffect(() => {
    if (!canRead || drawn.current === pick) return;
    const info = live.get("epoch", "new");
    let window: OwnWindow;
    let label: string;
    let epoch: number | null = null;
    if (typeof pick.window === "number") {
      const now = Date.now() - (live.getClockOffset() ?? 0);
      window = { kind: "time", from: now - pick.window, to: now };
      label = windowLabel(pick.window);
    } else {
      if (!info) return;
      const last = pick.window === "last";
      epoch = last ? info.epoch - 1 : info.epoch;
      const first = last ? info.start_slot - info.slots_in_epoch : info.start_slot;
      window = { kind: "epoch", epoch, first, last: last ? info.start_slot - 1 : info.end_slot };
      label = last ? `epoch ${count(epoch)}` : `epoch ${count(epoch)} so far`;
    }
    let stale = false;
    setLoaded({ state: "loading" });
    readOwnBlocks((before) => live.request("produced.figures", before === undefined ? {} : { before }), window)
      .then((read) => {
        if (stale) return;
        drawn.current = pick;
        const admission = live.get("summary", "admission");
        const seated = !admission || admission.seat;
        setLoaded({
          state: "ready",
          label,
          epoch,
          current: epoch !== null && epoch === info?.epoch,
          blocks: read.blocks,
          reached: read.reached,
          counts: epoch === null ? undefined : live.get("summary", "leader_slot_counts")?.find((held) => held.epoch === epoch),
          earnings: seated ? (live.get("summary", "epoch_earnings") ?? null) : null,
          rates: live.get("summary", "tip_rates"),
        });
      })
      .catch(() => {
        if (!stale) setLoaded({ state: "failed" });
      });
    return () => {
      stale = true;
    };
  }, [canRead, hasEpoch, live, pick]);

  const ready = loaded.state === "ready" ? loaded : null;
  const short = ready
    ? ready.epoch === null
      ? ready.reached
        ? null
        : "the block list does not reach back that far"
      : heldShortLabel(ready.blocks.length, ready.counts)
    : null;
  const worked = useMemo(() => {
    if (!ready || operation === "pending") return shown.map(() => null);
    return shown.map((series, index) => {
      const directedOp = reading.directed(operation, series);
      // What we earned is a total where nothing else was asked.
      const op = earned && (directedOp === null || directedOp === "chart") ? "total" : directedOp;
      return ownFigure(op, series, ready.blocks, ready.rates, {
        window: ready.label,
        threshold: thresholds[index],
        clock: clockTime,
        short,
      });
    });
  }, [ready, operation, shown, reading, earned, thresholds, short]);
  const readings = useMemo(
    () => (ready ? shown.map((series) => ownReadings(ready.blocks, series.key, ready.rates)) : null),
    [ready, shown],
  );
  const ownRelated = useMemo((): Related | { unfit: string } | null => {
    if (operation !== "relate") return null;
    if (shown.length !== 2) return { unfit: `A comparison takes two series our blocks hold; this request has ${shown.length}.` };
    if (!ready || !readings) return null;
    return relateOf(ownPairs(readings[0], readings[1]), shown[0], shown[1], "block", ready.label, true);
  }, [operation, shown, ready, readings]);
  const headlines: Worked[] = [];
  if (ready && reading.production) {
    headlines.push(
      ready.epoch === null
        ? { unfit: "Leader slot counts are kept by epoch: This epoch or Last epoch gives them." }
        : production(ready.counts, { window: ready.label, short: null }),
    );
  }
  if (ready && earned && ready.current && !balancesHidden) headlines.push(earningsLine(ready.earnings, ready.epoch));

  const choose = (next: OwnPick["window"]): void => {
    setPick((held) => ({ window: next, turn: held.turn + 1 }));
    onSet({ own: next });
  };
  const refresh = (): void => {
    setPick((held) => ({ ...held, turn: held.turn + 1 }));
    onRefresh?.();
  };
  const named = asked.given && !WINDOWS.some((entry) => entry.millis === asked.millis);
  const waiting = loaded.state === "failed" ? WAITING.failed : connected ? WAITING.loading : WAITING.offline;
  return (
    <section className="card ask-answer">
      <div className="ask-head">
        <p className="ask-asked">{typed}</p>
        {toggle}
        <div className="toggle-group ask-windows" role="group" aria-label="Epoch">
          {EPOCH_WINDOWS.map((entry) => (
            <button key={entry.key} type="button" aria-pressed={pick.window === entry.key} onClick={() => choose(entry.key)}>
              {entry.label}
            </button>
          ))}
        </div>
        <div className="toggle-group ask-windows" role="group" aria-label="Window">
          {named && (
            <button type="button" aria-pressed={pick.window === asked.millis} onClick={() => choose(asked.millis)}>
              {windowShort(asked.millis)}
            </button>
          )}
          {WINDOWS.map((entry) => (
            <button key={entry.label} type="button" aria-pressed={pick.window === entry.millis} onClick={() => choose(entry.millis)}>
              {entry.label}
            </button>
          ))}
        </div>
      </div>
      {others.length > 0 && (
        <p className="ask-note" role="status">
          {others.join(", ")}: not measured for our own blocks; Every leader shows {others.length === 1 ? "it" : "them"}.
        </p>
      )}
      <p className="ask-announce" role="status">
        {announcement({ panels: ownRelated ? ["unfit" in ownRelated ? ownRelated : ownRelated.worked] : worked, share: null })}
        {headlines.length > 0 ? ` ${announcement({ panels: headlines, share: null })}` : ""}
      </p>
      {headlines.map((headline, index) => (
        <FigureLine key={index} worked={headline} />
      ))}
      {ownRelated && "unfit" in ownRelated && <FigureLine worked={ownRelated} />}
      {ownRelated && !("unfit" in ownRelated) && <RelatePanel related={ownRelated} />}
      {operation === "relate" && shown.length === 2 && !ownRelated && (
        <p className="ask-plain ask-waiting" role="status">
          {waiting}
        </p>
      )}
      {!(operation === "relate" && shown.length === 2) && shown.length > 0 && (
        <div className="ask-charts">
          {shown.map((series, index) => (
            <OwnPanel
              key={series.key}
              series={series}
              readings={readings?.[index] ?? null}
              waiting={ready ? ownEmpty(series, ready.blocks.length, ready.label) : waiting}
              worked={worked[index]}
              threshold={thresholds[index]}
            />
          ))}
        </div>
      )}
      {shown.length === 0 && !ready && <p className="ask-plain">{waiting}</p>}
      <p className="ask-source">
        {[
          ready ? `${count(ready.blocks.length)} of our blocks from the Slots page's list, ${ready.label}` : null,
          modelLine(answer),
          short,
          asked.clamped ? "windows run from 5 minutes to 6 hours" : null,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      <RefreshAnswer busy={loaded.state === "loading"} reading={canRead} onRefresh={refresh} />
    </section>
  );
}

/** One series over our blocks: what it was read as, the figure, its tiles and a bar per block. */
function OwnPanel({
  series,
  readings,
  waiting,
  worked,
  threshold,
}: {
  series: Series;
  readings: readonly OwnReading[] | null;
  waiting: string;
  worked: Worked;
  threshold: ThresholdRead;
}): ReactElement {
  const as = ownLabel(series);
  const held = readings && readings.length > 0 ? readings : null;
  const fits = threshold && !("wrong" in threshold) ? threshold.value : undefined;
  const tiles = useMemo(() => {
    if (!held) return null;
    let low = held[0];
    let high = held[0];
    let sum = 0;
    for (const reading of held) {
      if (reading.value < low.value) low = reading;
      if (reading.value > high.value) high = reading;
      sum += reading.value;
    }
    return { latest: held[held.length - 1].value, mean: sum / held.length, low: low.value, high: high.value };
  }, [held]);
  return (
    <div className="ask-series">
      <div className="ask-read">
        <span className="ask-read-label">Read as</span>
        <span className="ask-read-series">
          {as.head} {as.unit && <span className="ask-read-unit">{as.unit}</span>}
        </span>
      </div>
      {held && <FigureLine worked={worked} />}
      {held && tiles ? (
        <>
          <div className="ask-figures">
            <OwnTile label="Latest block" value={tiles.latest} unit={as.unit} />
            <OwnTile label="Mean per block" value={tiles.mean} unit={as.unit} />
            <OwnTile label="Lowest block" value={tiles.low} unit={as.unit} />
            <OwnTile label="Highest block" value={tiles.high} unit={as.unit} />
          </div>
          <OwnChart readings={held} unit={as.unit} threshold={fits} />
        </>
      ) : (
        <p className="ask-plain ask-waiting" role="status">
          {waiting}
        </p>
      )}
    </div>
  );
}

function OwnTile({ label, value, unit }: { label: string; value: number; unit: string }): ReactElement {
  return (
    <div className="ask-figure">
      <span className="ask-figure-label">{label}</span>
      <span className="ask-figure-value">{ownAmount(value, unit)}</span>
    </div>
  );
}

/** A bar per block of ours, oldest first, spaced evenly whatever the time between them. */
const OwnChart = memo(function OwnChart({
  readings,
  unit,
  threshold,
}: {
  readings: readonly OwnReading[];
  unit: string;
  threshold: number | undefined;
}): ReactElement {
  const max = readings.reduce((high, reading) => Math.max(high, reading.value), 0);
  const shown = threshold !== undefined && threshold > 0 && threshold <= max * 4 ? threshold : undefined;
  const top = ceiling(Math.max(max, shown ?? 0));
  const slot = WIDTH / readings.length;
  // Bars under three units wide touch; a gap there would only thin them.
  const gap = slot > 3 ? Math.min(2, slot / 4) : 0;
  const y = (value: number): number => HEIGHT - (Math.max(0, value) / top) * HEIGHT;
  const every = useMemo(() => readings.map(() => 1), [readings]);
  const { picked: pickedAt, by, plot } = useChartPick(
    `A bar per block of ours, ${readings.length} blocks`,
    (fx) => barIndex(fx, readings.length),
    every,
    (index) => routeAddress({ ...HOME, page: "slots", slot: readings[index].slot }),
  );
  const picked = pickedAt !== null && pickedAt < readings.length ? pickedAt : null;
  const at = picked === null ? null : readings[picked];
  return (
    <div className="ask-chart">
      <Readout
        parts={
          at
            ? [
                `slot ${count(at.slot)}`,
                ...(at.time === null ? [] : [whenText(at.time)]),
                `${ownAmount(at.value, unit)}${unit ? ` ${unit}` : ""}`,
              ]
            : null
        }
        link={at ? { href: routeAddress({ ...HOME, page: "slots", slot: at.slot }), label: "Slot details" } : null}
        by={by}
      />
      <div className="ask-plot" {...plot}>
        {[top, top / 2, 0].map((tick) => (
          <span key={tick} className="ask-tick" style={{ top: `${(1 - tick / top) * 100}%` }}>
            {ownAmount(tick, unit)}
          </span>
        ))}
        <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" role="img" aria-label="A bar per block of ours">
          <line className="chart-grid" x1={0} x2={WIDTH} y1={0.5} y2={0.5} />
          <line className="chart-grid" x1={0} x2={WIDTH} y1={HEIGHT / 2} y2={HEIGHT / 2} />
          {readings.map((reading, index) => (
            <rect
              key={reading.slot}
              className={`ask-bar${index === picked ? " is-picked" : ""}`}
              x={index * slot + gap / 2}
              y={y(reading.value)}
              width={slot - gap}
              height={HEIGHT - y(reading.value)}
            />
          ))}
          <line className="chart-base" x1={0} x2={WIDTH} y1={HEIGHT - 0.5} y2={HEIGHT - 0.5} />
          {shown !== undefined && <line className="ask-threshold" x1={0} x2={WIDTH} y1={y(shown)} y2={y(shown)} />}
          {picked !== null && (
            <line className="chart-cross" x1={(picked + 0.5) * slot} x2={(picked + 0.5) * slot} y1={0} y2={HEIGHT} />
          )}
        </svg>
        {shown !== undefined && (
          <span className="ask-threshold-label" aria-hidden="true" style={{ top: `${(y(shown) / HEIGHT) * 100}%` }}>
            {ownAmount(shown, unit)}
          </span>
        )}
      </div>
      <div className="ask-x" aria-hidden="true">
        <span>slot {figure(readings[0].slot)}</span>
        <span>slot {figure(readings[readings.length - 1].slot)}</span>
      </div>
    </div>
  );
});

/** How a point was picked, which decides whether the readout is spoken and carries its link. */
type PickedBy = "mouse" | "touch" | "keys";

/** A point a chart picks, by pointer, touch or arrow keys, and what to spread on its plot. */
interface ChartPick {
  picked: number | null;
  by: PickedBy | null;
  plot: {
    tabIndex: number;
    role: "group";
    "aria-label": string;
    onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
    onPointerMove: (event: PointerEvent<HTMLDivElement>) => void;
    onPointerUp: (event: PointerEvent<HTMLDivElement>) => void;
    onPointerLeave: (event: PointerEvent<HTMLDivElement>) => void;
    onPointerCancel: (event: PointerEvent<HTMLDivElement>) => void;
    onClick: (event: MouseEvent<HTMLDivElement>) => void;
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  };
}

/** Tracks the point picked on a plot: `at` turns a place, as fractions of the drawing, into a point,
 *  `values` orders the arrow keys and `open` gives the address a mouse click or Enter goes to. A
 *  touch picks on lifting, so a scroll that starts on the chart picks nothing, and never navigates. */
function useChartPick(
  label: string,
  at: (fx: number, fy: number, size: { width: number; height: number }) => number | null,
  values: readonly (number | null)[],
  open?: (index: number) => string | null,
): ChartPick {
  const [pick, setPick] = useState<{ index: number | null; by: PickedBy | null }>({ index: null, by: null });
  // A click is not always a pointer event, so the kind of pointer comes from the press before it.
  const pressedBy = useRef<string | null>(null);
  const place = (event: PointerEvent<HTMLDivElement> | MouseEvent<HTMLDivElement>): number | null => {
    const drawing = event.currentTarget.querySelector("svg")?.getBoundingClientRect();
    if (!drawing || drawing.width === 0 || drawing.height === 0) return null;
    return at((event.clientX - drawing.left) / drawing.width, (event.clientY - drawing.top) / drawing.height, drawing);
  };
  const byPointer = (event: PointerEvent<HTMLDivElement>): PickedBy => (event.pointerType === "mouse" ? "mouse" : "touch");
  const step = (next: (held: number | null) => number | null): void =>
    setPick((held) => ({ index: next(held.index), by: "keys" }));
  return {
    picked: pick.index,
    by: pick.by,
    plot: {
      tabIndex: 0,
      role: "group",
      "aria-label": `${label}; the arrow keys step through the points`,
      onPointerDown: (event) => {
        pressedBy.current = event.pointerType;
        if (event.pointerType === "mouse") setPick({ index: place(event), by: "mouse" });
      },
      onPointerMove: (event) => {
        // A touch moving sideways reads along the chart; one moving upright scrolls and is cancelled.
        if (event.pointerType === "mouse" || event.buttons !== 0) setPick({ index: place(event), by: byPointer(event) });
      },
      onPointerUp: (event) => {
        if (event.pointerType !== "mouse") setPick({ index: place(event), by: "touch" });
      },
      onPointerLeave: (event) => {
        if (event.pointerType === "mouse") setPick({ index: null, by: null });
      },
      // An upright drag is a scroll the browser takes over, which leaves no pick.
      onPointerCancel: () => setPick({ index: null, by: null }),
      onClick: (event) => {
        if (pressedBy.current !== "mouse" || !plainClick(event) || !open) return;
        const index = place(event);
        const address = index === null ? null : open(index);
        if (address) openAddress(address);
      },
      onKeyDown: (event) => {
        const steps: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, PageDown: 10, PageUp: -10 };
        if (event.key in steps) {
          event.preventDefault();
          step((held) => stepIndex(held, steps[event.key], values));
        } else if (event.key === "Home" || event.key === "End") {
          event.preventDefault();
          step(() => stepIndex(null, event.key === "Home" ? 1 : -1, values));
        } else if (event.key === "Escape") {
          setPick({ index: null, by: null });
        } else if (event.key === "Enter" && pick.index !== null && open) {
          const address = open(pick.index);
          if (address) openAddress(address);
        }
      },
    },
  };
}

/** A block's or reading's time, with its day where that is not today. */
function whenText(millis: number): string {
  return new Date(millis).toDateString() === new Date().toDateString() ? clockTime(millis) : `${dayText(millis)} ${clockTime(millis)}`;
}

/** The values at the picked point, above its chart, with a link where the point is a block. */
function Readout({
  parts,
  link,
  by,
}: {
  parts: readonly string[] | null;
  link: { href: string; label: string } | null;
  by: PickedBy | null;
}): ReactElement {
  // Spoken only when the keys pick, not once per pixel of a pointer; a mouse opens a block by clicking.
  return (
    <div className="ask-readout">
      <span className="ask-spoken" aria-live="polite">
        {by === "keys" && parts ? parts.join(", ") : ""}
      </span>
      {parts ? (
        <>
          <span className="ask-readout-values">{parts.join(" · ")}</span>
          {link && by !== "mouse" && (
            <a
              className="ask-readout-link"
              href={link.href}
              onClick={(event) => {
                if (!plainClick(event)) return;
                event.preventDefault();
                openAddress(link.href);
              }}
            >
              {link.label} →
            </a>
          )}
        </>
      ) : (
        <span className="ask-readout-hint">Point at, touch or arrow through the chart to read it</span>
      )}
    </div>
  );
}

/** A comparison of two series worked out over the window's pairs. */
interface Related {
  x: Series;
  y: Series;
  by: PairedBy;
  pairs: Pair[];
  xAxis: Axis;
  yAxis: Axis;
  outside: number;
  /** The fitted line, or null where the figure is refused. */
  trend: { slope: number; intercept: number } | null;
  worked: Worked;
  /** The series as their figures name them, where they differ from the labels. */
  names?: { x: string; y: string };
  /** The pairs are our blocks, whose slots have their own pages. */
  ours: boolean;
}

/** The pairs on two axes, with the figures worked out over those inside both. */
function relateOf(pairs: Pair[], x: Series, y: Series, by: PairedBy, window: string, ours: boolean): Related {
  const xAxis = axisOf(pairs.map((pair) => pair.x));
  const yAxis = axisOf(pairs.map((pair) => pair.y));
  const { kept, outside } = within(pairs, xAxis, yAxis);
  const counted = relation(kept);
  const names = ours ? { x: ownLabel(x).head, y: ownLabel(y).head } : undefined;
  const worked = relateFigure(counted, x, y, { window, by, names, ours, outside });
  const trend =
    !("unfit" in worked) && counted.slope !== null && counted.intercept !== null
      ? { slope: counted.slope, intercept: counted.intercept }
      : null;
  return { x, y, by, pairs, xAxis, yAxis, outside, trend, worked, names, ours };
}

/** The two series against each other: what was compared, the figure, and a dot per block or step. */
function RelatePanel({ related }: { related: Related }): ReactElement {
  const { x, y, by, pairs, worked, names } = related;
  const xName = inSentence(names?.x ?? x.label);
  return (
    <div className="ask-series">
      <div className="ask-read">
        <span className="ask-read-label">Read as</span>
        <span className="ask-read-series">
          {names?.y ?? y.label} against {xName} <span className="ask-read-unit">{by === "block" ? "by block" : "by step"}</span>
        </span>
      </div>
      <FigureLine worked={worked} />
      {pairs.length > 0 && (
        <Scatter
          related={related}
          xName={xName}
          yName={inSentence(names?.y ?? y.label)}
          xUnit={by === "block" ? blockUnit(x) : x.unit}
          yUnit={by === "block" ? blockUnit(y) : y.unit}
        />
      )}
    </div>
  );
}

/** Points drawn at most; the figures use every pair inside the axes. */
const MAX_DOTS = 4000;

const Scatter = memo(function Scatter({
  related,
  xName,
  yName,
  xUnit,
  yUnit,
}: {
  related: Related;
  xName: string;
  yName: string;
  xUnit: string;
  yUnit: string;
}): ReactElement {
  const { pairs, xAxis, yAxis, outside, trend, by, ours } = related;
  const stride = Math.max(1, Math.ceil(pairs.length / MAX_DOTS));
  // Picking runs over the dots drawn, so the ring never lands where no dot is.
  const drawn = useMemo(() => pairs.filter((_, index) => index % stride === 0), [pairs, stride]);
  const points = useMemo(
    () => drawn.map((pair) => ({ x: along(pair.x, xAxis), y: 1 - along(pair.y, yAxis) })),
    [drawn, xAxis, yAxis],
  );
  const every = useMemo(() => drawn.map(() => 1), [drawn]);
  const addressOf = (pair: Pair): string | null =>
    pair.slot === undefined ? null : ours ? routeAddress({ ...HOME, page: "slots", slot: pair.slot }) : slotAddress(pair.slot);
  const { picked, by: pickedBy, plot } = useChartPick(
    `${yName.charAt(0).toUpperCase()}${yName.slice(1)} against ${xName}, a dot per ${by === "block" ? "block" : "step"}`,
    (fx, fy, size) => nearestPoint(fx, fy, points, size),
    every,
    (index) => addressOf(drawn[index]),
  );
  const at = picked !== null && picked < drawn.length ? drawn[picked] : null;
  // Two readings in one unit, as fees against priority fees, are told apart by name.
  const sameMeasure = measureOf(xUnit) !== null && measureOf(xUnit) === measureOf(yUnit);
  const cx = (value: number): number => along(value, xAxis) * WIDTH;
  const cy = (value: number): number => HEIGHT - along(value, yAxis) * HEIGHT;
  const dots = useMemo(() => {
    let path = "";
    for (let index = 0; index < pairs.length; index += stride) {
      const pair = pairs[index];
      path += `M${(along(pair.x, xAxis) * WIDTH).toFixed(1)} ${(HEIGHT - along(pair.y, yAxis) * HEIGHT).toFixed(1)}h0`;
    }
    return path;
  }, [pairs, stride, xAxis, yAxis]);
  const segment = trend && trendSegment(trend.slope, trend.intercept, xAxis, yAxis);
  const middleY = (yAxis.low + yAxis.top) / 2;
  const across = measureOf(xUnit) ?? xName;
  const things = by === "block" ? "blocks" : "steps";
  return (
    <div className="ask-chart">
      <Readout
        by={pickedBy}
        parts={
          at
            ? [
                at.slot !== undefined ? `slot ${count(at.slot)}` : at.time !== undefined ? whenText(at.time) : "",
                readingOf(at.x, xUnit, xName, sameMeasure),
                readingOf(at.y, yUnit, yName, sameMeasure),
              ].filter(Boolean)
            : null
        }
        link={at && at.slot !== undefined ? { href: addressOf(at) ?? "", label: ours ? "Slot details" : "In the schedule" } : null}
      />
      <div className="ask-plot" {...plot}>
        {[yAxis.top, middleY, yAxis.low].map((tick) => (
          <span key={tick} className="ask-tick" style={{ top: `${((yAxis.top - tick) / (yAxis.top - yAxis.low)) * 100}%` }}>
            {amount(tick, yUnit)}
          </span>
        ))}
        <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" role="img" aria-label="A dot for each pair of readings">
          <line className="chart-grid" x1={0} x2={WIDTH} y1={0.5} y2={0.5} />
          <line className="chart-grid" x1={0} x2={WIDTH} y1={HEIGHT / 2} y2={HEIGHT / 2} />
          <line className="chart-base" x1={0} x2={WIDTH} y1={HEIGHT - 0.5} y2={HEIGHT - 0.5} />
          <path className="ask-dots" d={dots} />
          {segment && <line className="ask-trend" x1={cx(segment.x1)} x2={cx(segment.x2)} y1={cy(segment.y1)} y2={cy(segment.y2)} />}
          {at && <path className="ask-dot-picked" d={`M${cx(at.x).toFixed(1)} ${cy(at.y).toFixed(1)}h0`} />}
        </svg>
      </div>
      <div className="ask-x" aria-hidden="true">
        <span>{amount(xAxis.low, xUnit)}</span>
        <span>{amount((xAxis.low + xAxis.top) / 2, xUnit)}</span>
        <span>
          {amount(xAxis.top, xUnit)} {across}
        </span>
      </div>
      {(outside > 0 || stride > 1) && (
        <p className="ask-source">
          {[
            stride > 1 ? `one dot drawn for every ${stride} ${things}` : null,
            outside > 0 ? `${figure(outside)} past the axes, drawn at their edge and left out of the figures` : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}
    </div>
  );
});

/** One reading for a readout: "12 ms", or "492 transactions" where the unit is a bare count. */
function readingOf(value: number, unit: string, name: string, named: boolean): string {
  const measure = measureOf(unit);
  if (measure === null) return `${amount(value, unit)} ${name}`;
  return named ? `${name} ${amount(value, unit)} ${measure}` : `${amount(value, unit)} ${measure}`;
}

/** Where a value sits along an axis, from nought to one, held to its ends. */
function along(value: number, axis: Axis): number {
  return (Math.min(Math.max(value, axis.low), axis.top) - axis.low) / (axis.top - axis.low);
}

/** What the model read and how long it took, as the source line says it. */
function modelLine({ pickedMillis, operation, operationMillis, by, yours, reads }: ChartsAnswered): string {
  const seconds = (millis: number): string => `${(millis / 1000).toFixed(1)} s`;
  if (by !== null) {
    const phrase = readsPhrase(reads);
    const read = phrase ? `, after reading ${phrase}` : "";
    return `sent to Anthropic${yours ? " with your key" : ""} and read by ${modelName(by)} in ${seconds(pickedMillis)}${read}`;
  }
  if (operation === "pending") return `series chosen by Chrome's built-in model in ${seconds(pickedMillis)} · reading the operation…`;
  if (operation === null) return `series chosen by Chrome's built-in model in ${seconds(pickedMillis)} · the operation was not read`;
  return `series and operation read by Chrome's built-in model in ${seconds(Math.max(pickedMillis, operationMillis ?? 0))}`;
}

/** The figures of a card as one line, for a screen reader to say when they arrive. */
function announcement(worked: { panels: readonly Worked[]; share: Worked }): string {
  const line = (one: Worked): string | null =>
    one === null ? null : "unfit" in one ? one.unfit : [one.label, one.value].filter(Boolean).join(": ");
  return [worked.share, ...worked.panels].map(line).filter(Boolean).join(". ");
}

/** A worked-out figure above a chart, or why there is none. */
function FigureLine({ worked }: { worked: Worked }): ReactElement | null {
  if (worked === null) return null;
  if ("unfit" in worked) return <p className="ask-unfit">{worked.unfit}</p>;
  return (
    <div className={`ask-headline${worked.warn ? " is-warn" : ""}`}>
      <span className="ask-headline-label">{worked.label}</span>
      {worked.value && <span className="ask-headline-value">{worked.value}</span>}
      {worked.detail && <span className="ask-headline-detail">{worked.detail}</span>}
    </div>
  );
}

/** A host step's length, in seconds below a minute. */
function stepLabel(millis: number): string {
  const seconds = Math.round(millis / 1000);
  return seconds < 60 ? `${seconds} s` : `${figure(seconds / 60)} min`;
}

/** Where a drawn answer's readings came from, as the source line opens. */
function sources(loaded: Ready, label: string): string[] {
  const parts: string[] = [];
  if (loaded.slots) parts.push(`${count(loaded.slots.count)} slots from the slot history`);
  if (loaded.host) parts.push(`host readings in ${stepLabel(loaded.host.stepMillis)} steps`);
  return [`${parts.join(" and ")}, ${label}`];
}

/** What a drawn answer's window asked for and the server does not hold. */
function shortfalls(loaded: Ready): string[] {
  const parts: string[] = [];
  if (loaded.slots && !loaded.slots.reached) parts.push("the slot history does not reach back that far");
  if (loaded.host) {
    const { heldFrom } = loaded.host;
    if (heldFrom === null) parts.push("no host readings are held yet");
    else if (heldFrom > loaded.from) parts.push(`host readings begin ${clockTime(heldFrom)}`);
  }
  return parts;
}

/** One series of a request: what it was read as and worked out, then its figures and chart, or why
 *  there are none. */
function SeriesPanel({
  chart,
  bins,
  waiting,
  announce,
  operation,
  threshold,
  worked,
  anchor,
}: {
  chart: Charted;
  bins: Bins | null;
  waiting: string;
  /** False where a neighbouring panel already says the same of the whole answer. */
  announce: boolean;
  operation: Operation | null;
  threshold: ThresholdRead;
  worked: Worked;
  anchor: { slot: number; time: number } | null;
}): ReactElement {
  const { series, closest } = chart;
  const as = readAs(operation, series, threshold);
  const mark = worked && !("unfit" in worked) ? worked.mark : undefined;
  // A per-block series' tiles come from the blocks, so they agree with a figure above them.
  const blocks = series.source === "slots" && !series.rate ? bins?.blocks : undefined;
  return (
    <div className="ask-series">
      <div className="ask-read">
        <span className="ask-read-label">Read as</span>
        <span className="ask-read-series">
          {as.head} {as.unit && <span className="ask-read-unit">{as.unit}</span>}
        </span>
        {closest && <span className="ask-closest">closest match</span>}
      </div>
      {bins && <FigureLine worked={worked} />}
      {bins ? (
        <>
          <div className="ask-figures">
            <Figure label="Latest" value={bins.latest} unit={series.unit} />
            <Figure label={blocks ? "Mean per block" : "Mean"} value={blocks ? blocks.mean : bins.mean} unit={series.unit} />
            <Figure label={blocks ? "Lowest block" : "Lowest"} value={blocks ? blocks.low.value : bins.min} unit={series.unit} />
            {bins.peak === undefined ? (
              <Figure label={blocks ? "Highest block" : "Highest"} value={blocks ? blocks.high.value : bins.max} unit={series.unit} />
            ) : (
              <Figure label="Peak, 1 s" value={bins.peak} unit={series.unit} />
            )}
          </div>
          <Chart bins={bins} mark={mark} unit={series.unit} anchor={anchor} />
        </>
      ) : (
        <p className="ask-plain ask-waiting" role={announce ? "status" : undefined}>
          {waiting}
        </p>
      )}
    </div>
  );
}

function Figure({ label, value, unit }: { label: string; value: number; unit: string }): ReactElement {
  return (
    <div className="ask-figure">
      <span className="ask-figure-label">{label}</span>
      <span className="ask-figure-value">{amount(value, unit)}</span>
    </div>
  );
}

const WIDTH = 600;
const HEIGHT = 150;

const Chart = memo(function Chart({
  bins,
  mark,
  unit,
  anchor = null,
}: {
  bins: Bins;
  mark?: Mark;
  unit: string;
  /** The slot the window is laid around, marked where it was. */
  anchor?: { slot: number; time: number } | null;
}): ReactElement {
  // A value far off the line is told in words, not drawn.
  const shown = mark && mark.threshold > 0 && mark.threshold <= bins.max * 4 ? mark : undefined;
  const top = ceiling(Math.max(bins.max, shown?.threshold ?? 0));
  const { line, area } = paths(bins.values, top, WIDTH, HEIGHT);
  const step = bins.values.length > 1 ? WIDTH / (bins.values.length - 1) : 0;
  const x = (time: number): number => Math.min(WIDTH, Math.max(0, ((time - bins.from) / bins.binMillis) * step));
  const y = (value: number): number => HEIGHT - (value / top) * HEIGHT;
  const { picked: pickedAt, by, plot } = useChartPick(
    "The readings over the window",
    (fx) => nearestIndex(fx, bins.values),
    bins.values,
  );
  const picked = pickedAt !== null && pickedAt < bins.values.length ? pickedAt : null;
  const value = picked === null ? null : bins.values[picked];
  const time = picked === null ? 0 : bins.from + picked * bins.binMillis;
  const peak = picked === null ? null : (bins.peaks?.[picked] ?? null);
  const span = picked === null ? undefined : mark?.spans.find((held) => time >= held.start && time < held.end);
  // The newest slot can fall just past a window rounded down to whole steps; it is held at the edge.
  const at = anchor && anchor.time >= bins.from && anchor.time <= bins.to + bins.binMillis ? Math.min(anchor.time, bins.to) : null;
  return (
    <div className="ask-chart">
      <Readout
        parts={
          value === null || value === undefined
            ? null
            : [
                whenText(time),
                `${amount(value, unit)}${unit ? ` ${unit}` : ""}`,
                ...(peak !== null && peak !== value ? [`peak ${amount(peak, unit)}`] : []),
                ...(span ? [`in a span from ${clockTime(span.start)} to ${clockTime(span.end)}, ${lasting(span.end - span.start)}`] : []),
              ]
        }
        link={null}
        by={by}
      />
      <div className="ask-plot" {...plot}>
        {[top, top / 2, 0].map((tick) => (
          <span key={tick} className="ask-tick" style={{ top: `${(1 - tick / top) * 100}%` }}>
            {amount(tick, unit)}
          </span>
        ))}
        <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" role="img" aria-label="The readings over the window">
          <line className="chart-grid" x1={0} x2={WIDTH} y1={0.5} y2={0.5} />
          <line className="chart-grid" x1={0} x2={WIDTH} y1={HEIGHT / 2} y2={HEIGHT / 2} />
          <line className="chart-base" x1={0} x2={WIDTH} y1={HEIGHT - 0.5} y2={HEIGHT - 0.5} />
          {mark?.spans.map((held) => (
            <rect
              key={held.start}
              className="ask-span"
              x={Math.min(x(held.start), WIDTH - 1)}
              y={0}
              width={Math.max(1, x(held.end) - x(held.start))}
              height={HEIGHT}
            />
          ))}
          <path className="chart-area" d={area} />
          <path className="chart-line" d={line} />
          {shown && <line className="ask-threshold" x1={0} x2={WIDTH} y1={y(shown.threshold)} y2={y(shown.threshold)} />}
          {at !== null && <line className="ask-anchor" x1={x(at)} x2={x(at)} y1={0} y2={HEIGHT} />}
          {picked !== null && value != null && (
            <>
              <line className="chart-cross" x1={picked * step} x2={picked * step} y1={0} y2={HEIGHT} />
              <path className="ask-dot-picked" d={`M${(picked * step).toFixed(1)} ${y(value).toFixed(1)}h0`} />
            </>
          )}
        </svg>
        {shown && (
          <span className="ask-threshold-label" aria-hidden="true" style={{ top: `${(y(shown.threshold) / HEIGHT) * 100}%` }}>
            {amount(shown.threshold, unit)}
          </span>
        )}
        {anchor && at !== null && (
          <span
            className={`ask-anchor-label${edgeOf(x(at) / WIDTH)}`}
            aria-hidden="true"
            style={{ left: `calc(44px + (100% - 44px) * ${(x(at) / WIDTH).toFixed(4)})` }}
          >
            slot {count(anchor.slot)}
          </span>
        )}
      </div>
      <div className="ask-x" aria-hidden="true">
        <span>{clockTime(bins.from)}</span>
        <span>{clockTime((bins.from + bins.to) / 2)}</span>
        <span>{clockTime(bins.to)}</span>
      </div>
    </div>
  );
});
