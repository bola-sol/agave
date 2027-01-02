/** The slot page's search box: digits search slot numbers, and expressions such as `duration>400`
 *  or `epoch:1066` become filters on what each block's row shows. All of it is answered in the page. */

import { count, LAMPORTS_PER_SOL } from "./format";
import { earnedOf, type BlockHead } from "./produced";
import {
  compared,
  inRange,
  numberParam,
  NUMBER_OPS,
  OP_LABELS,
  readNumberParam,
  type Op,
  type RangeBounds,
} from "./scheduleConditions";
import {
  OPS,
  readEpochs,
  readExpressions,
  readRange,
  SPACED_HELP,
  suggestValues,
  suggestWord,
  TYPED_OPS,
  type RangeFilter,
  type SearchRow,
  type Suggestion,
  type TypeAction,
  type TypedExpression,
} from "./scheduleSyntax";
import { ONLY_TITLES, type Only } from "./scheduleFilters";
import { slotAt, type SkipRun } from "./skips";
import type { TipRates } from "./types";

const UNITS = /\s*(ms|sol|txns?|%)$/i;

type NumberName = "txs" | "fill" | "earned" | "duration";
type RangeName = "slot" | "time" | "epoch";
type BlockGroup = "block" | "range";

export const BLOCK_TITLES: Readonly<Record<BlockGroup, string>> = { block: "Block", range: "Range" };

interface NumberKey {
  name: NumberName;
  label: string;
  unit: string;
  /** Its key in the address, the schedule's where that has the same figure. */
  param: string;
  /** The comparison and value the examples use. */
  op: string;
  example: string;
  what: string;
}

const NUMBERS: readonly NumberKey[] = [
  { name: "txs", label: "Transactions", unit: "", param: "transactions", op: "<", example: "100", what: "transactions" },
  { name: "fill", label: "Fill", unit: "%", param: "block_fill", op: ">", example: "80", what: "how full the block is, %" },
  { name: "earned", label: "Earned", unit: "SOL", param: "earned", op: ">", example: "0.01", what: "earned, SOL" },
  { name: "duration", label: "Duration", unit: "ms", param: "duration", op: ">", example: "240", what: "slot duration, ms" },
];

const RANGES: readonly { name: RangeName; example: string; what: string }[] = [
  { name: "slot", example: "", what: "from a slot, to another or now" },
  { name: "time", example: "08:00..09:30", what: "between two times, local" },
  { name: "epoch", example: "", what: "one epoch, or several" },
];

const SKIPPED_WHAT = "only our slots that were skipped";

/** Other names a key is typed by. */
const ALIASES: Readonly<Record<string, NumberName>> = { tx: "txs", txns: "txs", transactions: "txs", full: "fill" };

/** Words that mean a filter. */
const SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  transactions: ["txs"],
  tx: ["txs"],
  txns: ["txs"],
  full: ["fill"],
  compute: ["fill"],
  fee: ["earned"],
  fees: ["earned"],
  tips: ["earned"],
  income: ["earned"],
  sol: ["earned"],
  blocktime: ["duration"],
  slottime: ["duration"],
  date: ["time"],
  missed: ["is:skipped"],
};

export interface BlockCondition {
  key: NumberName;
  op: Op;
  value: number;
}

/** The slot page's search as the address holds it. */
export interface BlockSearch {
  /** Digits the slot number holds. */
  query: string;
  since: string;
  until: string;
  blocks: readonly BlockCondition[];
  /** Holds "skipped" for only the slots skipped, the one of the schedule's that applies here. */
  only: readonly Only[];
}

type OnlySkipped = { kind: "only"; only: "skipped" };

export type BlockFiltered = { kind: "condition"; condition: BlockCondition } | OnlySkipped | RangeFilter;

/** What the blocks held offer to filter on. */
export interface BlockOffered {
  /** The epochs held, newest first, with how many blocks of each. */
  epochs: readonly (readonly [epoch: number, blocks: number])[];
  newest: number | null;
}

function numberNamed(name: string): NumberKey | undefined {
  const lower = name.toLowerCase();
  const wanted = ALIASES[lower] ?? lower;
  return NUMBERS.find((key) => key.name === wanted);
}

/** The digits a slot number is searched by, from the words that are numbers. */
export function slotDigits(words: string): string {
  const numbers = words.split(/\s+/).filter((word) => /^[\d,]+$/.test(word));
  return numbers.join("").replace(/,/g, "");
}

export interface BlockRead {
  words: string;
  filters: BlockFiltered[];
  /** Why an expression could not be read, one line each. */
  errors: string[];
}

function readNumber({ name, op, not }: TypedExpression, text: string): BlockFiltered[] | string {
  const key = numberNamed(name);
  if (!key) return `No filter named ${name}.`;
  if (not) return `No filter here takes a leading "-".`;
  const digits = text.replace(/[,_]/g, "").replace(UNITS, "");
  const value = Number(digits);
  if (digits === "" || !Number.isFinite(value)) return `${key.name} needs a number, e.g. ${key.name}${key.op}${key.example}.`;
  const compare = OPS[op];
  if (!compare) return `${key.name} takes >, >=, <, <= or =.`;
  return [{ kind: "condition", condition: { key: key.name, op: compare, value } }];
}

const ONLY_SKIPPED: OnlySkipped = { kind: "only", only: "skipped" };

function readTyped(typed: TypedExpression, text: string): BlockFiltered[] | string {
  if (typed.name.toLowerCase() !== "is") return readNumber(typed, text);
  const fits = !typed.not && (typed.op === ":" || typed.op === "=") && text.toLowerCase() === "skipped";
  return fits ? [ONLY_SKIPPED] : "is takes only skipped, as is:skipped.";
}

/** Reads the box: expressions become filters, the rest is for `slotDigits`. */
export function readBlockSearch(text: string, now: number): BlockRead {
  return readExpressions<BlockFiltered>(text, readTyped, (name) => {
    const range = RANGES.find((key) => key.name === name.toLowerCase());
    if (!range) return null;
    const epochs = range.name === "epoch";
    return {
      read: (value) => (epochs ? readEpochs(value) : readRange(value, now)),
      help: `${range.name} needs ${SPACED_HELP[epochs ? "epoch" : "range"]}.`,
    };
  });
}

/** A search with filters added: a condition replaces any on the same key and comparison, and a range the one held. */
export function withBlockFilters(search: BlockSearch, filters: readonly BlockFiltered[]): BlockSearch {
  let { since, until, only } = search;
  const blocks = [...search.blocks];
  for (const filter of filters) {
    if (filter.kind === "range") {
      ({ since, until } = filter);
      continue;
    }
    if (filter.kind === "only") {
      only = [filter.only];
      continue;
    }
    const { key, op } = filter.condition;
    const at = blocks.findIndex((held) => held.key === key && held.op === op);
    if (at === -1) blocks.push(filter.condition);
    else blocks[at] = filter.condition;
  }
  return { ...search, since, until, blocks, only };
}

/** In the key's unit, rounded as the row shows it, so a filter agrees with what it shows. */
function figure(key: NumberName, head: BlockHead, rates: TipRates | undefined): number | null {
  switch (key) {
    case "txs":
      return head.transactions;
    case "fill":
      return head.block_cost_limit > 0 ? Number(((head.block_cost / head.block_cost_limit) * 100).toFixed(1)) : 0;
    case "earned":
      return Math.round((earnedOf(head, rates).total / LAMPORTS_PER_SOL) * 1e5) / 1e5;
    case "duration":
      return head.duration_nanos === null ? null : Math.round(head.duration_nanos / 1e6);
  }
}

/** Whether a slot lies inside the range; one with no time lies outside any bound by time. */
function slotInRange(range: RangeBounds, slot: number, millis: number | null): boolean {
  const timed = range.from_millis !== null || range.to_millis !== null;
  if (timed && millis === null) return false;
  // To the second, as the row shows it.
  return inRange(range, { slot, time_millis: millis === null ? null : Math.floor(millis / 1000) * 1000 });
}

/** Whether any slot of a skipped run holds `digits` and lies inside the range. */
export function runMatches({ first, last, window }: SkipRun, digits: string, range: RangeBounds): boolean {
  for (let slot = first; slot <= last; slot += 1) {
    const millis = slotAt(window, slot);
    if (String(slot).includes(digits) && slotInRange(range, slot, millis)) return true;
  }
  return false;
}

/** Whether a block meets the whole search; `digits` are any its slot number holds. */
export function blockMatches(
  head: BlockHead,
  digits: string,
  range: RangeBounds,
  conditions: readonly BlockCondition[],
  rates: TipRates | undefined,
): boolean {
  return (
    (digits === "" || String(head.slot).includes(digits)) &&
    slotInRange(range, head.slot, head.slot_time_millis) &&
    conditions.every((condition) => compared(condition.op, figure(condition.key, head, rates), condition.value))
  );
}

/** The condition with the comparison a pill moves to on a click. */
export function nextBlockOp(condition: BlockCondition): BlockCondition {
  const op = NUMBER_OPS[(NUMBER_OPS.indexOf(condition.op) + 1) % NUMBER_OPS.length] ?? condition.op;
  return { ...condition, op };
}

/** A condition as its pill shows it. */
export function blockConditionParts({ key: name, op, value }: BlockCondition): {
  label: string;
  op: string;
  value: string;
  unit: string;
} {
  const key = numberNamed(name);
  return {
    label: key?.label ?? name,
    op: OP_LABELS[op],
    value: value.toLocaleString("en-US", { maximumFractionDigits: 6 }),
    unit: key?.unit ?? "",
  };
}

/** The condition with the value typed in its pill, or why that cannot be read. */
export function withBlockValue(condition: BlockCondition, text: string): BlockCondition | string {
  const typed = { name: condition.key, op: TYPED_OPS[condition.op] ?? "=", not: false };
  const read = readNumber(typed, text.replace(/\s+/g, ""));
  if (typeof read === "string") return read;
  const [filter] = read;
  return filter?.kind === "condition" ? filter.condition : `${condition.key} needs a number.`;
}

function numberRow(key: NumberKey, op: string): Suggestion {
  return { insert: `${key.name}${op}`, ghost: `${key.example}${key.unit ? ` ${key.unit}` : ""}`, what: key.what };
}

/** A range's value to show as an example, from the blocks held where it needs one. */
function rangeExample(name: RangeName, offered: BlockOffered): string {
  if (name === "epoch") return String(offered.epochs[0]?.[0] ?? 0);
  if (name === "slot") return `${Math.max(0, Math.floor(((offered.newest ?? 0) - 20_000) / 1000) * 1000)}..`;
  return RANGES.find((key) => key.name === name)?.example ?? "";
}

/** What to offer for the word being typed, the text up to the caret: keys and synonyms for a bare
 *  word, the epochs held after `epoch:`. */
export function blockSuggest(before: string, offered: BlockOffered): Suggestion[] {
  const word = /(?:^|\s)(\S*)$/.exec(before)?.[1] ?? "";
  const rangeRow = ({ name, what }: (typeof RANGES)[number]): Suggestion => ({
    insert: `${name}:`,
    ghost: rangeExample(name, offered),
    what,
  });
  if (/^[a-z]+$/i.test(word)) {
    const lower = word.toLowerCase();
    const keys = [
      ...NUMBERS.filter((key) => key.name.startsWith(lower)).flatMap((key) => [numberRow(key, ">"), numberRow(key, "<")]),
      ...("is".startsWith(lower) ? [{ insert: "is:", ghost: "skipped", what: SKIPPED_WHAT }] : []),
      ...RANGES.filter((key) => key.name.startsWith(lower)).map(rangeRow),
    ];
    const skipped = { key: "is", value: "skipped", what: SKIPPED_WHAT, finds: (typed: string) => "skipped".startsWith(typed) };
    return suggestWord("", lower, keys, [skipped], SYNONYMS, (name) => {
      const key = NUMBERS.find((held) => held.name === name);
      if (key) return numberRow(key, key.op);
      const range = RANGES.find((held) => held.name === name);
      return range ? rangeRow(range) : null;
    });
  }
  // One epoch at a time: a range of them is typed with "..".
  if (word.includes(",")) return [];
  return suggestValues(word, (name) => {
    switch (name.toLowerCase()) {
      case "is":
        return [["skipped", ONLY_TITLES.skipped]];
      case "epoch":
        return offered.epochs.map(([epoch, blocks]) => [String(epoch), `${count(blocks)} ${blocks === 1 ? "block" : "blocks"}`]);
      default:
        return null;
    }
  });
}

export interface BlockBrowseRow extends SearchRow {
  group: BlockGroup;
  action: Exclude<BlockFiltered, RangeFilter> | TypeAction;
}

/** Every expression the box takes, offered when nothing is typed. */
export function blockBrowse(offered: BlockOffered): BlockBrowseRow[] {
  const numbers = NUMBERS.flatMap((key): BlockBrowseRow[] => {
    const op = OPS[key.op];
    if (!op) return [];
    const condition = { key: key.name, op, value: Number(key.example) };
    return [{ group: "block", syntax: `${key.name}${key.op}${key.example}`, what: key.what, action: { kind: "condition", condition } }];
  });
  const ranges = RANGES.filter((key) => key.name !== "epoch" || offered.epochs.length > 0).map((key): BlockBrowseRow => {
    const text = `${key.name}:${rangeExample(key.name, offered)}`;
    return { group: "range", syntax: text, what: key.what, action: { kind: "type", text, from: key.name.length + 1 } };
  });
  return [...numbers, { group: "block", syntax: "is:skipped", what: SKIPPED_WHAT, action: ONLY_SKIPPED }, ...ranges];
}

/** In the address: `duration=over-400`, as the schedule writes its own. */
export function blockParams(conditions: readonly BlockCondition[]): string[] {
  return conditions.flatMap(({ key: name, op, value }) => {
    const key = numberNamed(name);
    return key ? [`${key.param}=${numberParam(op, value)}`] : [];
  });
}

/** Conditions from the address's keys and undecoded values; anything else is left out. */
export function readBlockParams(params: readonly (readonly [key: string, raw: string])[]): BlockCondition[] {
  return params.flatMap(([param, raw]) => {
    const key = NUMBERS.find((held) => held.param === param);
    const read = key && readNumberParam(raw);
    if (!key || !read) return [];
    const value = Number(read.number);
    return Number.isFinite(value) ? [{ key: key.name, op: read.op, value }] : [];
  });
}
