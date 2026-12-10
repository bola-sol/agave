/** The schedule's search box: plain words search leader names, keys and slots, and expressions such
 *  as `duration>240`, `client:Agave,JitoLabs` or `time:08:00..09:30` become filters. */

import { FIELDS, gapText, parseGap, type Condition, type Field, type Op } from "./scheduleConditions";
import { countryName } from "./format";
import { ONLY_TITLES, parseJump, type Only } from "./scheduleFilters";

type KeyKind = "number" | "list" | "is" | "range" | "epoch" | "at";

export type KeyGroup = "slot" | "leader" | "range";

export interface Key {
  name: string;
  kind: KeyKind;
  field: Field | null;
  group: KeyGroup;
  /** The comparison and value the examples use. */
  op: string;
  example: string;
  what: string;
  /** How the list writes it where that isn't its own name, which also keeps it out of suggestions. */
  shown?: string;
}

export const KEYS: readonly Key[] = [
  { name: "duration", kind: "number", field: "duration", group: "slot", op: ">", example: "240", what: "slot duration, ms" },
  { name: "txs", kind: "number", field: "transactions", group: "slot", op: "<", example: "100", what: "transactions" },
  { name: "failed", kind: "number", field: "failed", group: "slot", op: ">", example: "100", what: "failed transactions" },
  { name: "failedshare", kind: "number", field: "failed_share", group: "slot", op: ">", example: "50", what: "share of transactions failed", shown: "failed>50%" },
  { name: "basefee", kind: "number", field: "base_fee", group: "slot", op: ">", example: "0.0025", what: "base fee, SOL" },
  { name: "priority", kind: "number", field: "priority", group: "slot", op: ">", example: "0.01", what: "priority fee, SOL" },
  { name: "tips", kind: "number", field: "tips", group: "slot", op: ">", example: "0.001", what: "tips, SOL" },
  { name: "compute", kind: "number", field: "compute", group: "slot", op: ">", example: "40000000", what: "compute units" },
  { name: "fill", kind: "number", field: "block_fill", group: "slot", op: ">", example: "80", what: "block fill, %" },
  { name: "shreds", kind: "number", field: "shreds", group: "slot", op: ">", example: "500", what: "shreds" },
  { name: "repaired", kind: "number", field: "repaired", group: "slot", op: ">", example: "0", what: "shreds repaired" },
  { name: "received", kind: "number", field: "received", group: "slot", op: ">", example: "300", what: "last shred received, ms" },
  { name: "replay", kind: "number", field: "replay", group: "slot", op: ">", example: "20", what: "replay, ms" },
  { name: "leftout", kind: "number", field: "left_out", group: "slot", op: ">", example: "0", what: "votes left out of the certificate" },
  { name: "name", kind: "list", field: "name", group: "leader", op: ":", example: 'Helius,"Coinbase 05"', what: "part of a validator's name or key" },
  { name: "client", kind: "list", field: "client", group: "leader", op: ":", example: "Agave,JitoLabs", what: "any of these clients" },
  { name: "version", kind: "list", field: "version", group: "leader", op: ":", example: "4.4", what: "these client versions, whole or by their start" },
  { name: "geo", kind: "list", field: "country", group: "leader", op: ":", example: "DE,NL", what: "any of these countries" },
  { name: "stake", kind: "number", field: "stake", group: "leader", op: ">", example: "1000000", what: "leader's stake, SOL" },
  { name: "gap", kind: "number", field: "gap", group: "leader", op: ">", example: "30m", what: "time until this leader's next turn" },
  { name: "leader", kind: "list", field: "leader", group: "leader", op: ":", example: "delinquent", what: "not voting now, or voting" },
  { name: "voted", kind: "list", field: "voted", group: "leader", op: ":", example: "out", what: "our vote in, out or none written" },
  { name: "is", kind: "is", field: null, group: "leader", op: ":", example: "slow", what: "the chips, typed" },
  { name: "time", kind: "range", field: null, group: "range", op: ":", example: "08:00..09:30", what: "between two times, local" },
  { name: "slot", kind: "range", field: null, group: "range", op: ":", example: "", what: "from a slot, to another or now" },
  { name: "epoch", kind: "epoch", field: null, group: "range", op: ":", example: "", what: "one epoch, or several" },
  { name: "at", kind: "at", field: null, group: "range", op: ":", example: "", what: "land on a slot or time, unfiltered" },
];

const ALIASES: Readonly<Record<string, string>> = { country: "geo" };

/** The chips by their typed names. */
const IS_NAMES: Readonly<Record<string, Only>> = {
  skipped: "skipped",
  slow: "slow",
  leftout: "left_out",
  fewtxs: "few_transactions",
  notips: "no_tips",
};

/** Our vote's verdict by its typed name. */
const VOTED_NAMES: Readonly<Record<string, string>> = { in: "paid", out: "unpaid", none: "none" };

const VOTED_TYPED: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(VOTED_NAMES).map(([name, value]) => [value, name]),
);

const VOTED_TITLES: Readonly<Record<string, string>> = {
  in: "our vote in the certificate",
  out: "our vote left out",
  none: "no certificate written",
};

const LEADER_TITLES: Readonly<Record<string, string>> = { delinquent: "not voting now", voting: "voting now" };

const UNITS = /\s*(ms|sol|cu|%)$/i;

export const OPS: Readonly<Record<string, Op>> = { ">": "gt", ">=": "ge", "≥": "ge", "<": "lt", "<=": "le", "≤": "le", "=": "eq", ":": "eq" };

/** An expression's start: an optional `-`, a name, then its comparison. */
const EXPRESSION = /(^|\s)(-?)([a-z]+)(>=|<=|≥|≤|>|<|=|:)/gi;

/** What the validator and this page offer to filter on. */
export interface Offered {
  fields: readonly Field[];
  only: readonly Only[];
  /** Every leader client, by slots led this epoch where known; empty from a validator too old to say. */
  clients: readonly (readonly [client: string, slots: number])[];
  countries: readonly string[];
  /** Highest first; empty from a validator too old to say. */
  versions: readonly string[];
  /** Validator names to suggest, the most staked first. */
  names: readonly string[];
}

/** A range's two ends as typed, either open. */
export interface RangeFilter {
  kind: "range";
  since: string;
  until: string;
}

export type Filter =
  | { kind: "condition"; condition: Condition }
  | { kind: "only"; only: Only }
  | RangeFilter
  | { kind: "at"; text: string };

export interface ReadSearch {
  /** What is left to search names, keys and slots by. */
  words: string;
  filters: Filter[];
  /** Why an expression could not be read, one line each. */
  errors: string[];
}

export function keyNamed(name: string): Key | undefined {
  const lower = name.toLowerCase();
  const wanted = ALIASES[lower] ?? lower;
  return KEYS.find((key) => key.name === wanted);
}

/** Whether a key can be used here: its column is shown, or its chips are offered. */
export function keyOffered(key: Key, offered: Offered): boolean {
  if (key.field) return offered.fields.includes(key.field);
  return key.kind !== "is" || offered.only.length > 0;
}

/** A number key's value as typed, in the unit a condition holds it in; null if unreadable. */
function typedNumber(key: Key, text: string): number | null {
  if (key.field === "gap") return parseGap(text);
  const value = Number(text.replace(/[,_]/g, "").replace(UNITS, ""));
  return text === "" || !Number.isFinite(value) ? null : value;
}

function readNumber(typed: Key, op: string, text: string): Filter | string {
  const value = typedNumber(typed, text);
  if (value === null) {
    return `${typed.name} needs ${typed.field === "gap" ? "a time" : "a number"}, e.g. ${typed.name}${typed.op}${typed.example}.`;
  }
  // The same word with a percent sign reads as a share.
  const key = (typed.name === "failed" && text.endsWith("%") && keyNamed("failedshare")) || typed;
  const compared = OPS[op];
  if (!compared || !key.field) return `${key.name} takes >, >=, <, <= or =.`;
  return { kind: "condition", condition: { field: key.field, op: compared, value, values: [] } };
}

/** A list key's typed values as the validator names them, or why one could not be read. */
function listValues(key: Key, typed: readonly string[], offered: Offered): string[] | string {
  const values: string[] = [];
  for (const value of typed) {
    const lower = value.toLowerCase();
    let named: string | undefined;
    switch (key.field) {
      case "client": {
        const known = offered.clients.find(([client]) => client.toLowerCase() === lower)?.[0];
        named = known ?? (offered.clients.length === 0 ? value : undefined);
        if (!named) return `No leader runs a client named ${value}.`;
        break;
      }
      case "version":
        named = lower.replace(/^v/, "");
        break;
      case "country":
        if (!/^[a-z]{2}$/.test(lower)) return `${value} is not a country code, e.g. geo:DE.`;
        named = lower.toUpperCase();
        break;
      case "name":
        named = value;
        break;
      case "leader":
        named = lower in LEADER_TITLES ? lower : undefined;
        if (!named) return "leader takes delinquent or voting.";
        break;
      case "voted":
        named = VOTED_NAMES[lower];
        if (!named) return "voted takes in, out or none.";
        break;
      default:
        return `${key.name} takes a list.`;
    }
    if (!values.includes(named)) values.push(named);
  }
  return values;
}

/** A list's values: split at commas outside double quotes, which are dropped. */
export function splitValues(text: string): string[] {
  const values: string[] = [];
  let value = "";
  let quoted = false;
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    else if (char === "," && !quoted) {
      values.push(value);
      value = "";
    } else value += char;
  }
  values.push(value);
  return values.map((part) => part.trim()).filter(Boolean);
}

function readList(key: Key, op: string, text: string, not: boolean, offered: Offered): Filter[] | string {
  const typed = splitValues(text);
  if (op !== ":" && op !== "=") return `${key.name} takes ":", e.g. ${key.name}:${key.example}.`;
  if (typed.length === 0) return `${key.name} needs a value, e.g. ${key.name}:${key.example}.`;
  if (key.kind === "is") {
    if (not) return "is cannot be negated.";
    const chips: Filter[] = [];
    for (const name of typed) {
      const only = IS_NAMES[name.toLowerCase()];
      if (!only || !offered.only.includes(only)) return `is takes ${isChips(offered).map(([name]) => name).join(", ")}.`;
      chips.push({ kind: "only", only });
    }
    return chips;
  }
  const values = listValues(key, typed, offered);
  if (typeof values === "string") return values;
  if (!key.field) return `${key.name} takes a list.`;
  return [{ kind: "condition", condition: { field: key.field, op: not ? "is_not" : "is", value: null, values } }];
}

function isChips(offered: Offered): [name: string, only: Only][] {
  return Object.entries(IS_NAMES).filter(([, only]) => offered.only.includes(only));
}

/** A range's two ends, either open, each a slot or a time; null where an end cannot be read. */
export function readRange(text: string, now: number): RangeFilter | null {
  const [since = "", until = "", extra] = text.split("..").map((end) => end.trim());
  if (extra !== undefined || (!since && !until)) return null;
  if ((since && !parseJump(since, now)) || (until && !parseJump(until, now))) return null;
  return { kind: "range", since, until };
}

export function readEpochs(text: string): RangeFilter | null {
  const match = /^(\d+)(?:\.\.(\d+))?$/.exec(text);
  if (!match) return null;
  return { kind: "range", since: `epoch ${match[1]}`, until: `epoch ${match[2] ?? match[1]}` };
}

function readSpaced(key: Key, text: string, now: number): Filter | null {
  if (key.kind === "epoch") return readEpochs(text);
  if (key.kind === "range") return readRange(text, now);
  return parseJump(text, now) ? { kind: "at", text } : null;
}

export const SPACED_HELP: Readonly<Record<string, string>> = {
  range: "a slot or time at each end, e.g. time:08:00..09:30 or slot:1000..",
  epoch: "an epoch number, e.g. epoch:1076 or epoch:1074..1076",
  at: "a slot or time, e.g. at:08:00 or at:Nov 2 08:00",
};

export interface TypedExpression {
  name: string;
  op: string;
  /** Led by a "-". */
  not: boolean;
}

/** A key whose value can hold spaces, as a time does; `help` says what it needs. */
export interface SpacedKey<F> {
  read: (value: string) => F | null;
  help: string;
}

/** Splits a search box's text into its expressions, each read by `read` into filters or why it cannot be, and the words left over. */
export function readExpressions<F>(
  text: string,
  read: (typed: TypedExpression, value: string) => readonly F[] | string,
  spacedKey: (name: string) => SpacedKey<F> | null = () => null,
): { words: string; filters: F[]; errors: string[] } {
  const starts = [...text.matchAll(EXPRESSION)].map((match) => ({
    at: match.index + (match[1]?.length ?? 0),
    end: match.index + match[0].length,
    not: match[2] === "-",
    name: match[3] ?? "",
    op: match[4] ?? "",
  }));
  const words: string[] = [];
  const filters: F[] = [];
  const errors: string[] = [];
  let cursor = 0;
  starts.forEach((start, at) => {
    // Inside the value before it, as in a quoted name.
    if (start.at < cursor) return;
    words.push(text.slice(cursor, start.at));
    const spaced = spacedKey(start.name);
    // The longest run of words that reads, the rest searched for.
    if (spaced) {
      const limit = starts[at + 1]?.at ?? text.length;
      const parts = text.slice(start.end, limit).trim().split(/\s+/).filter(Boolean);
      cursor = limit;
      for (let count = parts.length; count > 0; count -= 1) {
        const filter = spaced.read(parts.slice(0, count).join(" "));
        if (filter === null) continue;
        filters.push(filter);
        words.push(parts.slice(count).join(" "));
        return;
      }
      errors.push(spaced.help);
      return;
    }
    // A quoted run can hold spaces, and what looks like an expression.
    const value = /^(?:"[^"]*"?|[^\s"])*/.exec(text.slice(start.end))?.[0] ?? "";
    cursor = start.end + value.length;
    const result = read(start, value);
    if (typeof result === "string") errors.push(result);
    else filters.push(...result);
  });
  words.push(text.slice(cursor));
  return { words: words.join(" ").trim().replace(/\s+/g, " "), filters, errors };
}

/** Reads the box: expressions become filters, the rest searches by name, key or slot. */
export function readSearch(text: string, offered: Offered, now: number): ReadSearch {
  const read = ({ name, op, not }: TypedExpression, value: string): Filter[] | string => {
    const key = keyNamed(name);
    if (!key) return `No filter named ${name}.`;
    if (!keyOffered(key, offered)) return `${key.name} is not offered by this validator.`;
    if (key.kind !== "number") return readList(key, op, value, not, offered);
    if (not) return `Only name, client, version, geo, leader and voted take a leading "-".`;
    const filter = readNumber(key, op, value);
    return typeof filter === "string" ? filter : [filter];
  };
  return readExpressions(text, read, (name) => {
    const key = keyNamed(name);
    const help = key && SPACED_HELP[key.kind];
    return key && help ? { read: (value) => readSpaced(key, value, now), help: `${key.name} needs ${help}.` } : null;
  });
}

export interface Suggestion {
  /** Replaces the word being typed. */
  insert: string;
  /** The value shown faint after it, as an example. */
  ghost: string;
  what: string;
}

export const MAX_SUGGESTIONS = 6;

/** Words that mean a filter: a key's name, or a `key:value` that key offers. */
export const SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  offline: ["leader:delinquent"],
  down: ["leader:delinquent"],
  missed: ["is:skipped"],
  late: ["is:slow", "received"],
  empty: ["is:fewtxs"],
  unpaid: ["voted:out"],
  missing: ["voted:out"],
  fee: ["basefee", "priority"],
  fees: ["basefee", "priority"],
  mev: ["tips"],
  cu: ["compute"],
  transactions: ["txs"],
  tx: ["txs"],
  location: ["geo"],
  country: ["geo"],
  blocktime: ["duration"],
  slottime: ["duration"],
  full: ["fill"],
  next: ["gap"],
  turn: ["gap"],
};

/** Whether a bare word, in lower case, finds a value. */
export type Finds = (lower: string) => boolean;

/** Found by its start, from `least` letters. */
export function byStart(text: string, least = 3): Finds {
  const held = text.toLowerCase();
  return (lower) => lower.length >= least && held.startsWith(lower);
}

/** Found by any part, from three letters. */
export function byPart(text: string): Finds {
  const held = text.toLowerCase();
  return (lower) => lower.length >= 3 && held.includes(lower);
}

/** Found by the start of any of its words, accents dropped, from three letters. */
export function byWord(text: string): Finds {
  const words = text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().split(/[^\p{L}]+/u);
  return (lower) => lower.length >= 3 && words.some((word) => word.startsWith(lower));
}

/** A value a bare word can find, offered as the whole `key:value`. */
export interface WordValue {
  key: string;
  value: string;
  what: string;
  finds: Finds;
}

/** A list value as typed, quoted where it holds a space or comma. */
function typedValue(value: string): string {
  return /[\s,]/.test(value) ? `"${value}"` : value;
}

/** A bare word's suggestions: the key names it starts, the values it finds, then the filters its
 *  synonyms mean. `opener` gives a key's row by name, or null where it is not offered. */
export function suggestWord(
  not: string,
  lower: string,
  keys: readonly Suggestion[],
  values: readonly WordValue[],
  synonyms: Readonly<Record<string, readonly string[]>>,
  opener: (name: string) => Suggestion | null,
): Suggestion[] {
  const row = (value: WordValue): Suggestion => ({ insert: `${not}${value.key}:${typedValue(value.value)}`, ghost: "", what: value.what });
  const found = values.filter((value) => value.finds(lower)).map(row);
  const meant = Object.entries(synonyms)
    // Short synonyms only when typed whole.
    .filter(([synonym]) => synonym.startsWith(lower) && (lower.length >= 3 || lower === synonym))
    .flatMap(([, targets]) => targets)
    .map((target) => {
      const [name = "", value] = target.split(":");
      if (value === undefined) return opener(name);
      const held = values.find((candidate) => candidate.key === name && candidate.value === value);
      return held ? row(held) : null;
    });
  const seen = new Set<string>();
  const offered: Suggestion[] = [];
  for (const suggestion of [...keys, ...found, ...meant]) {
    if (!suggestion || seen.has(suggestion.insert)) continue;
    seen.add(suggestion.insert);
    offered.push(suggestion);
  }
  return offered.slice(0, MAX_SUGGESTIONS);
}

function keyRow(key: Key, not: string, op: string): Suggestion {
  if (key.kind !== "number") return { insert: `${not}${key.name}:`, ghost: key.example, what: key.what };
  const unit = key.field ? FIELDS[key.field].unit : "";
  return { insert: `${key.name}${op}`, ghost: `${key.example}${unit ? ` ${unit}` : ""}`, what: key.what };
}

/** Every list and chip value a bare word can find; names are left to the name search. */
function wordValues(offered: Offered, not: string): WordValue[] {
  return KEYS.filter(
    (key) =>
      (key.kind === "list" || key.kind === "is") && key.field !== "name" && keyOffered(key, offered) && (!not || key.kind === "list"),
  ).flatMap((key) =>
    valuesOf(key, offered).map(([value, what]): WordValue => {
      // A country by its name, a client by any part.
      const finds = key.field === "country" ? byWord(what) : key.field === "client" ? byPart(value) : byStart(value);
      return { key: key.name, value, what, finds };
    }),
  );
}

/** What to offer for the word being typed, the text up to the caret: names, values and synonyms
 *  for a bare word, a key's values after its name. */
export function suggest(before: string, offered: Offered): Suggestion[] {
  const word = /(?:^|\s)(\S*)$/.exec(before)?.[1] ?? "";
  const bare = /^(-?)([a-z]+)$/i.exec(word);
  if (bare) {
    const [, not = "", typed = ""] = bare;
    const lower = typed.toLowerCase();
    const usable = (key: Key): boolean => !key.shown && keyOffered(key, offered) && (!not || key.kind === "list");
    const keys = KEYS.filter((key) => key.name.startsWith(lower) && usable(key)).flatMap((key) =>
      key.kind === "number" ? [keyRow(key, not, ">"), keyRow(key, not, "<")] : [keyRow(key, not, ":")],
    );
    return suggestWord(not, lower, keys, wordValues(offered, not), SYNONYMS, (name) => {
      const key = keyNamed(name);
      return key && usable(key) ? keyRow(key, not, key.op) : null;
    });
  }
  return suggestValues(word, (name) => {
    const key = keyNamed(name);
    if (!key || (key.kind !== "list" && key.kind !== "is") || !keyOffered(key, offered)) return null;
    return valuesOf(key, offered);
  });
}

/** The values to offer for a `key:done,typing` word, from those `valuesFor` gives the key; null
 *  where the key takes none. */
export function suggestValues(
  word: string,
  valuesFor: (name: string) => (readonly [value: string, what: string])[] | null,
): Suggestion[] {
  const listed = /^(-?)([a-z]+):((?:[^,\s]*,)*)([^,\s]*)$/i.exec(word);
  if (!listed) return [];
  const [, not = "", name = "", done = "", typing = ""] = listed;
  const values = valuesFor(name);
  if (!values) return [];
  const already = new Set(splitValues(done).map((value) => value.toLowerCase()));
  const lower = typing.replace(/^"/, "").toLowerCase();
  // A name is found by any part of it, the rest by how they start.
  const fits = (value: string): boolean =>
    name.toLowerCase() === "name" ? value.toLowerCase().includes(lower) : value.toLowerCase().startsWith(lower);
  return values
    // A value typed in full is not offered again.
    .filter(([value]) => fits(value) && value.toLowerCase() !== lower && !already.has(value.toLowerCase()))
    .slice(0, MAX_SUGGESTIONS)
    .map(([value, what]) => ({ insert: `${not}${name}:${done}${typedValue(value)}`, ghost: "", what }));
}

function valuesOf(key: Key, offered: Offered): (readonly [value: string, what: string])[] {
  if (key.kind === "is") return isChips(offered).map(([name, only]) => [name, ONLY_TITLES[only]]);
  switch (key.field) {
    case "name":
      return offered.names.map((named) => [named, ""]);
    case "client":
      return offered.clients.map(([client, slots]) => [client, slots > 0 ? `${slots.toLocaleString("en-US")} slots this epoch` : ""]);
    case "version":
      return offered.versions.map((version) => [version, ""]);
    case "country":
      return offered.countries.map((code) => [code, countryName(code)]);
    case "leader":
      return Object.entries(LEADER_TITLES);
    case "voted":
      return Object.entries(VOTED_TITLES);
    default:
      return [];
  }
}

/** The word up to the caret replaced by a suggestion, and where the caret then goes. */
export function complete(text: string, caret: number, insert: string): { text: string; caret: number } {
  const before = text.slice(0, caret);
  const start = before.length - (/\S*$/.exec(before)?.[0].length ?? 0);
  const after = text.slice(caret);
  const joined = `${before.slice(0, start)}${insert}`;
  return { text: `${joined}${after}`, caret: joined.length };
}

export const TYPED_OPS: Readonly<Partial<Record<Op, string>>> = { gt: ">", ge: ">=", lt: "<", le: "<=", eq: "=" };

/** A condition's value as typed in its pill: the number, or the list with quotes where a value holds a comma. */
export function valueText(condition: Condition): string {
  if (condition.value !== null) return condition.field === "gap" ? gapText(condition.value) : String(condition.value);
  return condition.values
    .map((value) => (condition.field === "voted" ? (VOTED_TYPED[value] ?? value) : value))
    .map((value) => (value.includes(",") ? `"${value}"` : value))
    .join(", ");
}

/** The condition with the value typed in its pill, or why that cannot be read. */
export function withValue(condition: Condition, text: string, offered: Offered): Condition | string {
  const key = KEYS.find((candidate) => candidate.field === condition.field);
  if (!key) return `No filter takes ${FIELDS[condition.field].label.toLowerCase()}.`;
  const expression = FIELDS[condition.field].list
    ? `${condition.op === "is_not" ? "-" : ""}${key.name}:${splitValues(text)
        .map((value) => `"${value}"`)
        .join(",")}`
    : `${key.name}${TYPED_OPS[condition.op] ?? "="}${text.replace(/\s+/g, "")}`;
  const read = readSearch(expression, offered, Date.now());
  const [error] = read.errors;
  if (error) return error;
  const [filter] = read.filters;
  if (filter?.kind !== "condition" || read.words) return `${key.name} needs a value, e.g. ${key.name}${key.op}${key.example}.`;
  return filter.condition;
}

export type BrowseGroup = "only" | KeyGroup;

export const BROWSE_TITLES: Readonly<Record<BrowseGroup, string>> = {
  only: "Only slots that are",
  slot: "Slot",
  leader: "Leader and our vote",
  range: "Range and jump",
};

/** Text for the box, the value from `from` on selected to type over. */
export interface TypeAction {
  kind: "type";
  text: string;
  from: number;
}

/** A row of the box's list: its text goes in the box, or the page adds it as a filter. */
export interface SearchRow {
  group: string;
  syntax: string;
  /** How many this row would list, where that is known. */
  figure?: string;
  what: string;
  action: TypeAction | { kind: "condition" | "only" };
}

export type BrowseAction = { kind: "condition"; condition: Condition } | { kind: "only"; only: Only } | TypeAction;

export interface BrowseRow extends SearchRow {
  group: BrowseGroup;
  action: BrowseAction;
}

/** An example of a key, with live slot and epoch numbers where it needs them. */
function exampleOf(key: Key, slot: number | null, epoch: number | null): string {
  if (key.kind === "range" && key.name === "slot") return `slot:${slot ?? 0}..`;
  if (key.kind === "epoch") return `epoch:${epoch ?? 0}`;
  if (key.kind === "at") return `at:${slot ?? "08:00"}`;
  return key.shown ?? `${key.name}${key.op}${key.example}`;
}

/** Every expression the box takes, offered when nothing is typed: the chips first, each one row. */
export function browse(offered: Offered, slot: number | null, epoch: number | null): BrowseRow[] {
  const chips = isChips(offered).map(([name, only]): BrowseRow => {
    return { group: "only", syntax: `is:${name}`, what: ONLY_TITLES[only].replace(/\.$/, ""), action: { kind: "only", only } };
  });
  const keys = KEYS.filter((key) => key.kind !== "is" && keyOffered(key, offered)).map((key): BrowseRow => {
    const syntax = exampleOf(key, slot, epoch);
    const op = OPS[key.op];
    if (key.kind === "number" && key.field && op) {
      const condition = { field: key.field, op, value: typedNumber(key, key.example), values: [] };
      return { group: key.group, syntax, what: key.what, action: { kind: "condition", condition } };
    }
    // A list's values are offered once its name is in the box.
    const text = key.kind === "list" ? `${key.name}:` : syntax;
    return { group: key.group, syntax: text, what: key.what, action: { kind: "type", text, from: key.name.length + 1 } };
  });
  return [...chips, ...keys];
}
