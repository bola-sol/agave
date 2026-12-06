/** The chart answers the Ask page keeps in the browser until closed: each request and how it was
 *  read, never the readings. What is read back is checked as a model's reply is. */

import {
  MAX_SERIES,
  MAX_WINDOW_MILLIS,
  MIN_WINDOW_MILLIS,
  notDrawnNote,
  SERIES,
  WINDOWS,
  type AskedWindow,
  type Series,
} from "./ask";
import { HOSTED_OPERATIONS, type Operation } from "./askFigures";
import type { Read } from "./askLoop";
import { readLabel } from "./askReads";
import { isRecord, oneOf, readCall, readSpec, readTyped, specInput, specWindow, type Reading, type Spec } from "./askSpec";
import { readStored, writeStored } from "./storage";

/** One series of an answer; `closest` when the request names none of its words. */
export interface Charted {
  series: Series;
  closest: boolean;
}

export interface ChartsAnswered {
  kind: "charts";
  charts: readonly Charted[];
  asked: AskedWindow;
  pickedMillis: number;
  /** What the request asked for and did not get, or null. */
  note: string | null;
  /** What to work out beside the charts; null where it was not read. */
  operation: Operation | null | "pending";
  operationMillis: number | null;
  /** What else the request was read as asking. */
  reading: Reading;
  /** The hosted model that read the request, or null for Chrome's. */
  by: string | null;
  /** Read on the viewer's own key, from this browser. */
  yours: boolean;
  /** What the hosted model read before answering. */
  reads: readonly Read[];
  /** A hosted model's reading as checked, or null for Chrome's. */
  spec: Spec | null;
}

/** What the viewer set on a card; a field is absent until set. */
export interface CardSet {
  window?: number;
  scope?: "ours" | "all";
  own?: "this" | "last" | number;
}

export interface Kept {
  typed: string;
  answer: ChartsAnswered;
  set: CardSet;
}

/** The answers that are no chart, and are not kept. */
export type OtherKind = "asking" | "why" | "none" | "offtopic" | "failed";

/** Older answers fall off the end. */
export const MAX_ITEMS = 20;

export const KEPT_STORAGE_KEY = "agave-dashboard-ask-kept";

const VERSION = 1;
const MAX_TYPED = 300;
const MAX_NOTE = 1000;
const MAX_READS = 32;
/** No request is read for longer. */
const MAX_ELAPSED = 600_000;
/** The fields of a read's input its label is written from. */
const READ_FIELDS = ["first_slot", "count", "last_slot", "minutes", "epoch"] as const;
const SCOPES = ["ours", "all"] as const;
const EPOCHS = ["this", "last"] as const;

/** A hosted model's checked reading as the answer a card draws. */
export function hostedCharts(spec: Spec, by: string, yours: boolean, reads: readonly Read[], millis: number): ChartsAnswered {
  return {
    kind: "charts",
    charts: spec.series.map((series) => ({ series, closest: false })),
    asked: specWindow(spec),
    pickedMillis: millis,
    note: notDrawnNote([], spec.unmatched),
    operation: spec.operation,
    operationMillis: millis,
    reading: readSpec(spec),
    by,
    yours,
    reads,
    spec,
  };
}

function labelled(input: unknown): Record<string, unknown> {
  const held: Record<string, unknown> = {};
  if (!isRecord(input)) return held;
  for (const field of READ_FIELDS) {
    const value = input[field];
    if (typeof value === "number" || typeof value === "string") held[field] = value;
  }
  return held;
}

function record(typed: string, answer: ChartsAnswered, set: CardSet): Record<string, unknown> {
  const base = { typed, pickedMillis: answer.pickedMillis, set };
  if (answer.spec !== null) {
    return {
      ...base,
      how: "hosted",
      input: specInput(answer.spec),
      by: answer.by,
      yours: answer.yours,
      reads: answer.reads
        .filter((read) => read.error === null && readLabel(read) !== null)
        .slice(0, MAX_READS)
        .map((read) => ({ name: read.name, input: labelled(read.input) })),
    };
  }
  return {
    ...base,
    how: "chrome",
    charts: answer.charts.map((chart) => ({ key: chart.series.key, closest: chart.closest })),
    asked: { millis: answer.asked.millis, given: answer.asked.given, clamped: answer.asked.clamped },
    note: answer.note,
    operation: answer.operation,
    operationMillis: answer.operationMillis,
  };
}

/** The chart answers as stored text, newest first; one still being read is left out. */
export function encodeKept(
  items: readonly { typed: string; answer: ChartsAnswered | { kind: OtherKind }; set: CardSet }[],
): string {
  const cards = items.flatMap(({ typed, answer, set }) =>
    answer.kind === "charts" && answer.operation !== "pending" ? [record(typed, answer, set)] : [],
  );
  return JSON.stringify({ v: VERSION, cards: cards.slice(0, MAX_ITEMS) });
}

const elapsed = (value: unknown): value is number => typeof value === "number" && value >= 0 && value <= MAX_ELAPSED;

function chromeAnswer(card: Record<string, unknown>, typed: string, pickedMillis: number): ChartsAnswered | null {
  const { charts, asked, note, operation, operationMillis } = card;
  if (!Array.isArray(charts) || charts.length > MAX_SERIES || !isRecord(asked)) return null;
  const drawn: Charted[] = [];
  for (const chart of charts as unknown[]) {
    if (!isRecord(chart) || typeof chart.closest !== "boolean") return null;
    const series = SERIES.find((held) => held.key === chart.key);
    if (!series || drawn.some((held) => held.series === series)) return null;
    drawn.push({ series, closest: chart.closest });
  }
  const { millis, given, clamped } = asked;
  if (typeof millis !== "number" || !(millis >= MIN_WINDOW_MILLIS && millis <= MAX_WINDOW_MILLIS)) return null;
  if (typeof given !== "boolean" || typeof clamped !== "boolean") return null;
  if (note !== null && !(typeof note === "string" && note.length <= MAX_NOTE)) return null;
  const read = operation === null ? null : oneOf(operation, HOSTED_OPERATIONS);
  if (operation !== null && read === null) return null;
  if (operationMillis !== null && !elapsed(operationMillis)) return null;
  const reading = readTyped(typed);
  if (drawn.length === 0 && !reading.production && !reading.earned) return null;
  return {
    kind: "charts",
    charts: drawn,
    asked: { millis, given, clamped },
    pickedMillis,
    note,
    operation: read,
    operationMillis,
    reading,
    by: null,
    yours: false,
    reads: [],
    spec: null,
  };
}

function hostedAnswer(card: Record<string, unknown>, pickedMillis: number): ChartsAnswered | null {
  const { input, by, yours, reads } = card;
  const called = readCall({ name: "answer", input });
  if (called?.kind !== "answer" || typeof yours !== "boolean" || !Array.isArray(reads)) return null;
  if (typeof by !== "string" || !/^[A-Za-z0-9._:@-]{1,64}$/.test(by)) return null;
  const { spec } = called;
  if (spec.series.length === 0 && !spec.leaderSlots && !spec.earnings) return null;
  const read = (reads as unknown[])
    .slice(0, MAX_READS)
    .flatMap((held): Read[] =>
      isRecord(held) && typeof held.name === "string" && isRecord(held.input)
        ? [{ name: held.name, input: labelled(held.input), result: null, error: null }]
        : [],
    )
    .filter((held) => readLabel(held) !== null);
  return hostedCharts(spec, by, yours, read, pickedMillis);
}

/** The card settings that still fit the answer; one that does not is left unset. */
function cardSet(held: unknown, asked: AskedWindow): CardSet {
  if (!isRecord(held)) return {};
  const set: CardSet = {};
  const span = (value: unknown): value is number =>
    value === asked.millis || WINDOWS.some((entry) => entry.millis === value);
  if (span(held.window)) set.window = held.window;
  const scope = oneOf(held.scope, SCOPES);
  if (scope) set.scope = scope;
  const epoch = oneOf(held.own, EPOCHS);
  if (epoch) set.own = epoch;
  else if (span(held.own)) set.own = held.own;
  return set;
}

/** The kept answers stored text holds, newest first; anything that does not check is left out. */
export function decodeKept(text: string | null): Kept[] {
  if (text === null) return [];
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    return [];
  }
  if (!isRecord(file) || file.v !== VERSION || !Array.isArray(file.cards)) return [];
  const kept: Kept[] = [];
  for (const card of file.cards as unknown[]) {
    if (kept.length === MAX_ITEMS) break;
    if (!isRecord(card)) continue;
    const { typed, pickedMillis, how } = card;
    if (typeof typed !== "string" || typed.length === 0 || typed.length > MAX_TYPED || !elapsed(pickedMillis)) continue;
    const answer = how === "hosted" ? hostedAnswer(card, pickedMillis) : how === "chrome" ? chromeAnswer(card, typed, pickedMillis) : null;
    if (answer) kept.push({ typed, answer, set: cardSet(card.set, answer.asked) });
  }
  return kept;
}

export function readKept(): Kept[] {
  return decodeKept(readStored(KEPT_STORAGE_KEY));
}

export function writeKept(text: string): void {
  writeStored(KEPT_STORAGE_KEY, text);
}
