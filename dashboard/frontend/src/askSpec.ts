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
export type SpecWindow = "past" | "this_epoch" | "last_epoch" | "at_slot";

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
  /** The slot an at_slot window is laid around. */
  slot: number | null;
  operation: Operation;
  thresholds: SpecThreshold[];
  leaderSlots: boolean;
  earnings: boolean;
  unmatched: boolean;
}

export const DECLINES = ["not_recorded", "unclear", "off_topic"] as const;
export type Decline = (typeof DECLINES)[number];

export type Called = { kind: "answer"; spec: Spec } | { kind: "decline"; reason: Decline };

const SCOPES: readonly Scope[] = ["all", "ours"];
const WINDOWS: readonly SpecWindow[] = ["past", "this_epoch", "last_epoch", "at_slot"];

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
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
  const slot = input.slot;
  if (slot !== null && slot !== undefined && !(Number.isSafeInteger(slot) && (slot as number) > 0)) return null;
  const anchored = typeof slot === "number" ? slot : null;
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
  // Leader slots and earnings come from our block list, which a window around a slot does not lay
  // out, so such a request reads as the past span.
  const around = window === "at_slot" && anchored !== null && !leaderSlots && !earnings;
  return {
    kind: "answer",
    spec: {
      series: series.slice(0, MAX_SERIES),
      scope,
      window: window === "at_slot" && !around ? "past" : window,
      minutes,
      slot: around ? anchored : null,
      operation,
      thresholds,
      leaderSlots,
      earnings,
      unmatched,
    },
  };
}

/** A spec as the answer tool's input, which `readCall` reads back to the same spec. */
export function specInput(spec: Spec): Record<string, unknown> {
  return {
    series: spec.series.map((series) => series.key),
    scope: spec.scope,
    window: spec.window,
    minutes: spec.minutes,
    slot: spec.slot,
    operation: spec.operation,
    thresholds: spec.thresholds.map((held) => ({
      series: held.series.key,
      side: held.above ? "above" : "below",
      inclusive: held.inclusive,
      value: held.value,
    })),
    leader_slots: spec.leaderSlots,
    earnings: spec.earnings,
    unmatched: spec.unmatched,
  };
}

/** The window a spec asks for, held to what the page draws. */
export function specWindow(spec: Spec): AskedWindow {
  if (spec.minutes === null) return { millis: 3_600_000, given: false, clamped: false, slot: spec.slot };
  const millis = spec.minutes * 60_000;
  const held = Math.min(Math.max(millis, MIN_WINDOW_MILLIS), MAX_WINDOW_MILLIS);
  return { millis: held, given: true, clamped: held !== millis, slot: spec.slot };
}

/** A spec as the cards read it. A transactions value is per block in one scope and per second in
 *  the other, so it holds only in the scope it was given for. */
export function readSpec(spec: Spec): Reading {
  const epoch = spec.window === "this_epoch" ? "this" : spec.window === "last_epoch" ? "last" : null;
  // A window around a slot is drawn from every leader's blocks and the machine.
  const ours = spec.scope === "ours" && spec.window !== "at_slot";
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
    spec.window === "past"
      ? spec.minutes === null
        ? "default window"
        : `past ${spec.minutes} min`
      : spec.window === "at_slot"
        ? `${spec.minutes ?? 60} min around slot ${spec.slot}`
        : spec.window.replace("_", " "),
    spec.operation,
    ...spec.thresholds.map((entry) => `${entry.series.key} ${entry.above ? ">" : "<"}${entry.inclusive ? "=" : ""} ${entry.value}`),
    spec.leaderSlots ? "leader slots" : null,
    spec.earnings ? "earnings" : null,
  ]
    .filter(Boolean)
    .join("; ")
    .slice(0, 200);
}

/** The slot-history series the read tools take, named as the server names them. */
export const TOOL_SLOT_SERIES = [
  "transactions",
  "failed",
  "compute",
  "fees",
  "priority_fees",
  "tips",
  "replay",
  "fill",
  "shreds",
  "repaired",
  "recovered",
] as const;

export const TOOL_HOST_SERIES = [
  "cpu",
  "load",
  "memory",
  "validator_memory",
  "net_in",
  "net_out",
  "disk_used",
  "disk_busy",
  "udp_drops",
] as const;

/** The reads a hosted model may ask for, in the server's order; a test holds the two lists equal. */
export const READ_TOOLS = ["slots", "slot_stats", "our_blocks", "our_leader_slots", "host", "peers", "vote_misses"] as const;
export type ReadTool = (typeof READ_TOOLS)[number];

/** The calls that end a question. */
export const FINAL_TOOLS = ["answer", "decline"] as const;

/** Rounds of reads before the model is told to answer with what it has. */
export const MAX_READ_ROUNDS = 4;

const integer = { type: "integer" };
const nullable = (schema: object): object => ({ anyOf: [schema, { type: "null" }] });

function tool(name: string, description: string, properties: Record<string, object>): object {
  return {
    name,
    description,
    strict: true,
    input_schema: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
  };
}

function readTools(): object[] {
  return [
    tool(
      "slots",
      "Up to 16 consecutive slots of the slot history from first_slot, every leader's: leader, whether ours, level (skipped among them), time, user transactions, failed, compute, fees, tips, shreds, repaired, recovered, replay time, time to full, notarized stake; and the medians of the 1,000 slots before.",
      { first_slot: integer, count: integer },
    ),
    tool(
      "slot_stats",
      "One to three slot series over the past minutes (at most 360) and the span before it: count, mean, p50, p95, highest and the five highest slots; with how many slots were skipped in each span.",
      { series: { type: "array", items: { type: "string", enum: TOOL_SLOT_SERIES } }, minutes: integer },
    ),
    tool(
      "our_blocks",
      "The blocks this validator built in first_slot..last_slot (at most 8 slots): duration, transactions, failed, entries, compute and fill, fees, tips, bundles, execution stage times, leader timing (start, parent wait, broadcast, scheduler), the reward certificate and who it left out; the leader turn's QUIC, verify and execution counts and scheduler waterfall, the costliest account's cost; and the medians of our last 200 blocks.",
      { first_slot: integer, last_slot: integer },
    ),
    tool(
      "our_leader_slots",
      "This validator's leader slots in this or the last epoch: how many, produced, skipped, skip rate, still to come; the newest produced slots; and the newest skipped slots with the leader before each turn.",
      { epoch: { type: "string", enum: ["this", "last"] }, limit: integer },
    ),
    tool(
      "host",
      "One to three readings of the machine over the past minutes (at most 2,880), as a mean and a highest per step, in up to 30 steps.",
      { series: { type: "array", items: { type: "string", enum: TOOL_HOST_SERIES } }, minutes: integer, points: integer },
    ),
    tool(
      "peers",
      "Staked nodes in gossip: totals, stake by client, version and country, and up to 20 rows ranked by stake, or worst first by vote arrival, finalization share or handoff delay; or one node by identity. Each row: identity, stake share, client, version, country, delinquent, last vote, finalization share, vote arrival, handoff delay.",
      {
        identity: nullable({ type: "string" }),
        by: { type: "string", enum: ["stake", "vote_arrival", "finalization", "handoff"] },
        country: nullable({ type: "string" }),
        top: integer,
      },
    ),
    tool(
      "vote_misses",
      "This epoch's votes of ours that earned no reward: how many certificates rewarded anyone, the newest misses (slot, time, where it was lost, the writer of the certificate, when our vote was sent) and the writers behind most misses.",
      { limit: integer },
    ),
  ];
}

/** The system prompt and tools a hosted model is sent; the server sends this file's copy. */
export function hostedRequest(): { system: string; tools: object[] } {
  const keys = SERIES.map((series) => series.key);
  const own = SERIES.filter((series) => OWN_KEYS.has(series.key)).map((series) => series.key);
  const system = [
    "A request asks about the records of one Solana validator: per-slot series from its slot history, which covers every leader's blocks; readings of the machine it runs on; and the blocks this validator built itself. Blocks hold user transactions only, no vote transactions.",
    "End every request by calling answer or decline. Never write anything else: the page draws the charts and works out every figure from its own records.",
    "For a plain chart or figure, call answer at once, without reads. Call answer with:",
    `- series: the keys asked for, in the order asked, at most ${MAX_SERIES}. Never add one the request does not ask for. Leave it empty when the request asks only about leader slots or earnings.`,
    "- scope: ours when the request is about this validator's own blocks (we, our, as leader, what we built, skipped or earned); otherwise all.",
    `- Our blocks hold only ${own.join(", ")}.`,
    "- window: this_epoch or last_epoch when the request names an epoch; at_slot for a span around one slot, with slot that slot and minutes the span (every leader's blocks and the machine only; the span reaches no later than now); otherwise past, with minutes the span it names, or null for none.",
    "- slot: the slot an at_slot window is laid around; otherwise null.",
    "- operation: chart for a plain chart; total, mean, highest or lowest for that figure (worst, slowest or longest time is highest; best, fastest or shortest is lowest); share for one series as a part of another (failed of transactions, repaired or recovered of shreds, priority fees of fees); when_above or when_below for when a series was over or under a value; relate for how one series goes with, depends on or affects another, with exactly two series, the one that may drive the other first (how transactions per block affect replay time: transactions, then replay).",
    "- thresholds: each value the request compares a series against, converted to that series' unit below. For transactions in our blocks the unit is per block.",
    "- leader_slots: true when the request asks how many leader slots we produced or skipped, or our skip rate.",
    "- earnings: true when the request asks what we earned.",
    "- unmatched: true when part of the request asks for something not listed.",
    `For a request about a cause (why, what caused, what explains) or about a past event (our last skip, a slow block, a slot named), first read the records with the read tools, several at once where one does not need another's result, in at most ${MAX_READ_ROUNDS} rounds; then call answer with the series, scope, window and thresholds that show it best: the series that moved, a window covering the slots in question, a threshold at the usual level a read gave. Each result comes back as {"ref": "r1", "result": ...}. When nothing listed shows it, answer with the closest series.`,
    "Call decline when nothing listed answers the request: not_recorded for something not recorded, such as a temperature or a price; unclear when it cannot be told what is wanted; off_topic for anything else.",
    "The request may start with the newest slot the validator has seen. Slot times vary; to find the slot at a time, read slots or slot figures, which give each slot's time.",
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
        slot: { anyOf: [{ type: "integer" }, { type: "null" }] },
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
      required: ["series", "scope", "window", "minutes", "slot", "operation", "thresholds", "leader_slots", "earnings", "unmatched"],
      additionalProperties: false,
    },
  };
  const decline = tool("decline", "Say the records cannot answer the request.", {
    reason: { type: "string", enum: DECLINES },
  });
  return { system, tools: [...readTools(), answer, decline] };
}
