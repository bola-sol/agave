/** What a request was read as, whichever model read it: the words Chrome's model leaves to the
 *  page's own patterns, or the query a hosted model returns through its tool. Either way the page
 *  works every figure out itself. */

import { MAX_SERIES, MAX_WINDOW_MILLIS, MIN_WINDOW_MILLIS, SERIES, type AskedWindow, type Series } from "./ask";
import { comparing, directed, HOSTED_OPERATIONS, thresholdOf, type Operation, type ThresholdRead } from "./askFigures";
import { asksEarned, asksProduction, epochAsked, ownScope, ownThresholdOf, OWN_KEYS } from "./askOwn";

/** The facts the answer cards take from a request beyond its series, window and operation. */
export interface Reading {
  /** Asked of this validator's own blocks. */
  ours: boolean;
  epoch: "this" | "last" | null;
  earned: boolean;
  production: boolean;
  /** Asked when a series crossed a value, with or without the value. */
  comparing: boolean;
  /** The value compared against, in the series' unit; `own` reads it per block of ours. */
  threshold: (series: Series, own: boolean) => ThresholdRead;
  directed: (operation: Operation | null, series: Series) => Operation | null;
}

/** The request as Chrome's model leaves it: everything but the series and operation from its words. */
export function readTyped(typed: string): Reading {
  return {
    ours: ownScope(typed),
    epoch: epochAsked(typed),
    earned: asksEarned(typed),
    production: asksProduction(typed),
    comparing: comparing(typed),
    threshold: (series, own) => (own ? ownThresholdOf(typed, series) : thresholdOf(typed, series)),
    directed: (operation, series) => directed(operation, typed, series),
  };
}

export type Scope = "all" | "ours";
export type SpecWindow = "past" | "this_epoch" | "last_epoch";

export interface SpecThreshold {
  series: Series;
  above: boolean;
  inclusive: boolean;
  value: number;
}

/** A hosted model's reading of a request, checked against what the page draws. */
export interface Spec {
  series: Series[];
  scope: Scope;
  window: SpecWindow;
  minutes: number | null;
  operation: Operation;
  thresholds: SpecThreshold[];
  leaderSlots: boolean;
  earnings: boolean;
  unmatched: boolean;
}

export const DECLINES = ["not_recorded", "why", "unclear", "off_topic"] as const;
export type Decline = (typeof DECLINES)[number];

export type Called = { kind: "answer"; spec: Spec } | { kind: "decline"; reason: Decline };

const SCOPES: readonly Scope[] = ["all", "ours"];
const WINDOWS: readonly SpecWindow[] = ["past", "this_epoch", "last_epoch"];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : null;
}

const byKey = (key: unknown): Series | undefined => SERIES.find((series) => series.key === key);

/** A tool call read into an answer or a decline, or null for one outside the schema. */
export function readCall(call: unknown): Called | null {
  if (!isRecord(call) || !isRecord(call.input)) return null;
  const input = call.input;
  if (call.name === "decline") {
    const reason = oneOf(input.reason, DECLINES);
    return reason && { kind: "decline", reason };
  }
  if (call.name !== "answer" || !Array.isArray(input.series) || !Array.isArray(input.thresholds)) return null;
  const series: Series[] = [];
  for (const key of input.series as unknown[]) {
    const found = byKey(key);
    if (!found) return null;
    if (!series.includes(found)) series.push(found);
  }
  const scope = oneOf(input.scope, SCOPES);
  const window = oneOf(input.window, WINDOWS);
  const operation = oneOf(input.operation, HOSTED_OPERATIONS);
  const minutes = input.minutes;
  if (!scope || !window || !operation) return null;
  if (minutes !== null && !(typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0)) return null;
  const thresholds: SpecThreshold[] = [];
  for (const entry of input.thresholds as unknown[]) {
    if (!isRecord(entry)) return null;
    const found = byKey(entry.series);
    const side = oneOf(entry.side, ["above", "below"] as const);
    if (!found || !side || typeof entry.inclusive !== "boolean") return null;
    if (typeof entry.value !== "number" || !Number.isFinite(entry.value)) return null;
    if (!thresholds.some((held) => held.series === found)) {
      thresholds.push({ series: found, above: side === "above", inclusive: entry.inclusive, value: entry.value });
    }
  }
  const flag = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);
  const leaderSlots = flag(input.leader_slots);
  const earnings = flag(input.earnings);
  const unmatched = flag(input.unmatched);
  if (leaderSlots === null || earnings === null || unmatched === null) return null;
  return {
    kind: "answer",
    spec: {
      series: series.slice(0, MAX_SERIES),
      scope,
      window,
      minutes,
      operation,
      thresholds,
      leaderSlots,
      earnings,
      unmatched,
    },
  };
}

/** The window a spec asks for, held to what the page draws. */
export function specWindow(spec: Spec): AskedWindow {
  if (spec.minutes === null) return { millis: 3_600_000, given: false, clamped: false };
  const millis = spec.minutes * 60_000;
  const held = Math.min(Math.max(millis, MIN_WINDOW_MILLIS), MAX_WINDOW_MILLIS);
  return { millis: held, given: true, clamped: held !== millis };
}

/** A spec as the cards read it. A transactions value is per block in one scope and per second in
 *  the other, so it holds only in the scope it was given for. */
export function readSpec(spec: Spec): Reading {
  const epoch = spec.window === "this_epoch" ? "this" : spec.window === "last_epoch" ? "last" : null;
  const ours = spec.scope === "ours";
  return {
    ours,
    epoch,
    earned: spec.earnings,
    production: spec.leaderSlots,
    comparing: spec.operation === "when_above" || spec.operation === "when_below",
    threshold: (series, own) => {
      const found = spec.thresholds.find((entry) => entry.series === series);
      if (!found || (series.key === "transactions" && own !== ours)) return null;
      return { above: found.above, inclusive: found.inclusive, value: found.value, matched: "" };
    },
    directed: (operation) => operation,
  };
}

/** A spec in a few words, sent back with a later request so "and last epoch?" can lean on it. */
export function readAsLine(spec: Spec): string {
  return [
    spec.series.map((series) => series.key).join(", ") || "no series",
    spec.scope === "ours" ? "our blocks" : "every leader",
    spec.window === "past" ? (spec.minutes === null ? "default window" : `past ${spec.minutes} min`) : spec.window.replace("_", " "),
    spec.operation,
    ...spec.thresholds.map((entry) => `${entry.series.key} ${entry.above ? ">" : "<"}${entry.inclusive ? "=" : ""} ${entry.value}`),
    spec.leaderSlots ? "leader slots" : null,
    spec.earnings ? "earnings" : null,
  ]
    .filter(Boolean)
    .join("; ")
    .slice(0, 200);
}

/** The system prompt and tools a hosted model is sent; the server sends this file's copy. */
export function hostedRequest(): { system: string; tools: object[] } {
  const keys = SERIES.map((series) => series.key);
  const own = SERIES.filter((series) => OWN_KEYS.has(series.key)).map((series) => series.key);
  const system = [
    "A request asks about the records of one Solana validator: per-slot series from its slot history, which covers every leader's blocks; readings of the machine it runs on; and the blocks this validator built itself.",
    "Answer only by calling one tool. Never state a figure: the page works every figure out from its own records.",
    "Call answer with:",
    `- series: the keys asked for, in the order asked, at most ${MAX_SERIES}. Never add one the request does not ask for. Leave it empty when the request asks only about leader slots or earnings.`,
    "- scope: ours when the request is about this validator's own blocks (we, our, as leader, what we built, skipped or earned); otherwise all.",
    `- Our blocks hold only ${own.join(", ")}.`,
    "- window: this_epoch or last_epoch when the request names an epoch; otherwise past, with minutes the span it names, or null for none.",
    "- operation: chart for a plain chart; total, mean, highest or lowest for that figure (worst, slowest or longest time is highest; best, fastest or shortest is lowest); share for one series as a part of another (failed of transactions, repaired or recovered of shreds, priority fees of fees); when_above or when_below for when a series was over or under a value; relate for how one series goes with, depends on or affects another, with exactly two series, the one that may drive the other first (how transactions per block affect replay time: transactions, then replay).",
    "- thresholds: each value the request compares a series against, converted to that series' unit below. For transactions in our blocks the unit is per block.",
    "- leader_slots: true when the request asks how many leader slots we produced or skipped, or our skip rate.",
    "- earnings: true when the request asks what we earned.",
    "- unmatched: true when part of the request asks for something not listed.",
    "Call decline when nothing listed answers the request: not_recorded for something not recorded, such as a temperature, a price or a latency; why for a request for a cause; unclear when it cannot be told what is wanted; off_topic for anything else.",
    "Series (key: what it is; unit):",
    ...SERIES.map((series) => `${series.key}: ${series.hint}; ${series.unit}`),
  ].join("\n");
  const answer = {
    name: "answer",
    description: "Draw charts and work out a figure from the validator's records.",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        series: { type: "array", items: { type: "string", enum: keys } },
        scope: { type: "string", enum: SCOPES },
        window: { type: "string", enum: WINDOWS },
        minutes: { anyOf: [{ type: "integer" }, { type: "null" }] },
        operation: { type: "string", enum: HOSTED_OPERATIONS },
        thresholds: {
          type: "array",
          items: {
            type: "object",
            properties: {
              series: { type: "string", enum: keys },
              side: { type: "string", enum: ["above", "below"] },
              inclusive: { type: "boolean" },
              value: { type: "number" },
            },
            required: ["series", "side", "inclusive", "value"],
            additionalProperties: false,
          },
        },
        leader_slots: { type: "boolean" },
        earnings: { type: "boolean" },
        unmatched: { type: "boolean" },
      },
      required: ["series", "scope", "window", "minutes", "operation", "thresholds", "leader_slots", "earnings", "unmatched"],
      additionalProperties: false,
    },
  };
  const decline = {
    name: "decline",
    description: "Say the records cannot answer the request.",
    strict: true,
    input_schema: {
      type: "object",
      properties: { reason: { type: "string", enum: DECLINES } },
      required: ["reason"],
      additionalProperties: false,
    },
  };
  return { system, tools: [answer, decline] };
}
