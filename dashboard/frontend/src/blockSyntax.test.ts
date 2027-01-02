import { describe, expect, it } from "vitest";
import {
  blockBrowse,
  blockConditionParts,
  blockMatches,
  blockParams,
  blockSuggest,
  nextBlockOp,
  readBlockParams,
  readBlockSearch,
  runMatches,
  slotDigits,
  withBlockFilters,
  withBlockValue,
  type BlockCondition,
  type BlockOffered,
  type BlockSearch,
} from "./blockSyntax";
import { percent, sol } from "./format";
import { earnedOf, type BlockHead } from "./produced";
import { NO_RANGE, rangeBounds } from "./scheduleConditions";
import { skipRuns } from "./skips";
import { skippedWindow } from "./skips.fixture";
import type { EpochInfo, TipRates } from "./types";

const now = new Date(2026, 11, 10, 12, 0).getTime();
const NONE: BlockSearch = { query: "", since: "", until: "", blocks: [], only: [] };
const offered: BlockOffered = {
  epochs: [
    [1100, 128],
    [1099, 1],
  ],
  newest: 475_321_004,
};

function head(over: Partial<BlockHead> = {}): BlockHead {
  return {
    slot: 475_300_001,
    slot_time_millis: null,
    transactions: 346,
    block_cost: 31_740_000,
    block_cost_limit: 100_000_000,
    total_fees: 11_380_000,
    priority_fees: 11_380_000,
    tips: null,
    duration_nanos: 202_400_000,
    ...over,
  };
}

const read = (text: string) => readBlockSearch(text, now);
const conditions = (text: string): BlockCondition[] =>
  read(text).filters.flatMap((filter) => (filter.kind === "condition" ? [filter.condition] : []));
const holds = (text: string, block: BlockHead, rates?: TipRates): boolean =>
  blockMatches(block, "", NO_RANGE, conditions(text), rates);

describe("readBlockSearch", () => {
  it("reads the row's figures, with their units", () => {
    expect(read("txs>1,000txns fill<=50% earned>=0.01SOL duration=240ms")).toEqual({
      words: "",
      errors: [],
      filters: [
        { kind: "condition", condition: { key: "txs", op: "gt", value: 1000 } },
        { kind: "condition", condition: { key: "fill", op: "le", value: 50 } },
        { kind: "condition", condition: { key: "earned", op: "ge", value: 0.01 } },
        { kind: "condition", condition: { key: "duration", op: "eq", value: 240 } },
      ],
    });
  });

  it("takes the column's own words for a key", () => {
    expect(conditions("txns>5 Transactions<9 full>80").map((condition) => condition.key)).toEqual(["txs", "txs", "fill"]);
  });

  it("reads slots, times and epochs as a range", () => {
    expect(read("slot:475,000,000..").filters).toEqual([{ kind: "range", since: "475,000,000", until: "" }]);
    expect(read("time:08:00..09:30").filters).toEqual([{ kind: "range", since: "08:00", until: "09:30" }]);
    expect(read("epoch:1100 826")).toEqual({
      words: "826",
      errors: [],
      filters: [{ kind: "range", since: "epoch 1100", until: "epoch 1100" }],
    });
    expect(read("epoch:1099..1100").filters).toEqual([{ kind: "range", since: "epoch 1099", until: "epoch 1100" }]);
  });

  it("says why it cannot read one", () => {
    expect(read("client:Agave").errors).toEqual(["No filter named client."]);
    expect(read("txs>lots").errors).toEqual(["txs needs a number, e.g. txs<100."]);
    expect(read("fill>%").errors).toEqual(["fill needs a number, e.g. fill>80."]);
    expect(read("-fill>80").errors).toHaveLength(1);
    expect(read("epoch:soon").errors[0]).toMatch(/^epoch needs an epoch number/);
    expect(read("time:late").errors[0]).toMatch(/^time needs a slot or time/);
  });
});

describe("slotDigits", () => {
  it("takes the numbers and leaves the words", () => {
    expect(slotDigits("475,300")).toBe("475300");
    expect(slotDigits("475 300")).toBe("475300");
    expect(slotDigits("826 dur")).toBe("826");
    expect(slotDigits("dur")).toBe("");
    expect(slotDigits("")).toBe("");
  });
});

describe("withBlockFilters", () => {
  it("replaces a condition on the same key and comparison, and the range", () => {
    const first = withBlockFilters({ ...NONE, query: "826" }, read("txs>5 txs<9 epoch:1099").filters);
    const next = withBlockFilters(first, read("txs>7 slot:1..").filters);
    expect(next).toEqual({
      query: "826",
      since: "1",
      until: "",
      only: [],
      blocks: [
        { key: "txs", op: "gt", value: 7 },
        { key: "txs", op: "lt", value: 9 },
      ],
    });
  });
});

describe("blockMatches", () => {
  it("finds a slot by any of its digits", () => {
    expect(blockMatches(head(), "5300", NO_RANGE, [], undefined)).toBe(true);
    expect(blockMatches(head(), "826", NO_RANGE, [], undefined)).toBe(false);
  });

  it("agrees with what the row shows", () => {
    const block = head({ block_cost: 31_749_999, total_fees: 11_384_999, priority_fees: 11_384_999, duration_nanos: 202_499_999 });
    expect(percent(block.block_cost / block.block_cost_limit, 1)).toBe("31.7%");
    expect(holds("fill=31.7", block)).toBe(true);
    expect(sol(earnedOf(block, undefined).total, 5)).toBe("0.01138");
    expect(holds("earned=0.01138", block)).toBe(true);
    expect(holds("duration=202", block)).toBe(true);
    expect(holds("duration>202", block)).toBe(false);
    expect(holds("txs>345 txs<347", block)).toBe(true);
  });

  it("counts tips as the row does, only with the rates", () => {
    const block = head({ tips: 100_000_000 });
    const rates: TipRates = { jito_cut_bps: 500, commission_bps: 1000 };
    expect(holds("earned=0.01138", block)).toBe(true);
    const shown = sol(earnedOf(block, rates).total, 5);
    expect(shown).not.toBe("0.01138");
    expect(holds(`earned=${shown}`, block, rates)).toBe(true);
    expect(holds("earned=0.01138", block, rates)).toBe(false);
  });

  it("matches no comparison where the slot was not timed", () => {
    const block = head({ duration_nanos: null });
    expect(holds("duration>0", block)).toBe(false);
    expect(holds("duration<9999", block)).toBe(false);
  });

  it("keeps a block to the range, its time to the second", () => {
    const epoch = { epoch: 1100, start_slot: 475_200_000, slots_in_epoch: 432_000 } as EpochInfo;
    const inside = (since: string, until: string, block: BlockHead): boolean =>
      blockMatches(block, "", rangeBounds(since, until, epoch, now), [], undefined);
    expect(inside("epoch 1100", "epoch 1100", head())).toBe(true);
    expect(inside("epoch 1099", "epoch 1099", head())).toBe(false);
    expect(inside("475,300,002", "", head())).toBe(false);
    const timed = head({ slot_time_millis: new Date(2026, 11, 10, 9, 30, 0, 900).getTime() });
    expect(inside("08:00", "09:30", timed)).toBe(true);
    expect(inside("08:00", "09:29", timed)).toBe(false);
    expect(inside("08:00", "09:30", head())).toBe(false);
    expect(inside("475,300,000", "", head())).toBe(true);
  });
});

describe("is:skipped", () => {
  const inserts = (before: string): string[] => blockSuggest(before, offered).map((suggestion) => suggestion.insert);

  it("reads alone and beside a range, and takes nothing else", () => {
    const { filters, errors } = read("is:skipped epoch:1100");
    expect(errors).toEqual([]);
    expect(withBlockFilters(NONE, filters)).toEqual({ ...NONE, only: ["skipped"], since: "epoch 1100", until: "epoch 1100" });
    for (const text of ["is:slow", "-is:skipped", "is>skipped", "is:"]) expect(read(text).errors).toHaveLength(1);
  });

  it("is offered for its key, its value and what it means", () => {
    expect(inserts("is")).toEqual(["is:"]);
    expect(inserts("is:")).toEqual(["is:skipped"]);
    expect(inserts("skip")).toEqual(["is:skipped"]);
    expect(inserts("missed")).toEqual(["is:skipped"]);
  });

  it("finds a run by any of its slots, inside the range", () => {
    const at_millis = new Date(2026, 11, 10, 9, 30).getTime();
    const [run] = skipRuns([skippedWindow(475_300_000, { at_millis })]);
    if (!run) throw new Error("no run");
    const inside = (digits: string, since = "", until = ""): boolean =>
      runMatches(run, digits, rangeBounds(since, until, undefined, now));
    expect([inside(""), inside("300003"), inside("300004")]).toEqual([true, true, false]);
    expect([inside("", "475,300,003"), inside("", "475,300,004")]).toEqual([true, false]);
    expect([inside("", "08:00", "09:30"), inside("", "08:00", "09:29")]).toEqual([true, false]);
  });
});

describe("pills", () => {
  const condition: BlockCondition = { key: "earned", op: "gt", value: 0.01 };

  it("shows a condition in its unit", () => {
    expect(blockConditionParts(condition)).toEqual({ label: "Earned", op: ">", value: "0.01", unit: "SOL" });
  });

  it("cycles the comparison and takes a new value", () => {
    expect(nextBlockOp(condition).op).toBe("ge");
    expect(nextBlockOp({ ...condition, op: "eq" }).op).toBe("gt");
    expect(withBlockValue(condition, " 0.02 SOL ")).toEqual({ ...condition, value: 0.02 });
    expect(withBlockValue({ ...condition, op: "le" }, "1")).toEqual({ ...condition, op: "le", value: 1 });
    expect(withBlockValue(condition, "lots")).toMatch(/needs a number/);
    expect(withBlockValue(condition, "")).toMatch(/needs a number/);
  });
});

describe("blockSuggest", () => {
  const inserts = (before: string): string[] => blockSuggest(before, offered).map((suggestion) => suggestion.insert);

  it("offers keys by their start and words by what they mean", () => {
    expect(inserts("du")).toEqual(["duration>", "duration<"]);
    expect(inserts("826 ep")).toEqual(["epoch:"]);
    expect(inserts("fees")).toEqual(["earned>"]);
    expect(inserts("txns")).toEqual(["txs<"]);
    expect(inserts("825")).toEqual([]);
  });

  it("offers the epochs held", () => {
    expect(blockSuggest("epoch:", offered)).toEqual([
      { insert: "epoch:1100", ghost: "", what: "128 blocks" },
      { insert: "epoch:1099", ghost: "", what: "1 block" },
    ]);
    expect(inserts("epoch:1100,")).toEqual([]);
  });
});

describe("blockBrowse", () => {
  it("offers every key, each one that reads", () => {
    const rows = blockBrowse(offered);
    expect(rows.map((row) => row.syntax)).toEqual([
      "txs<100",
      "fill>80",
      "earned>0.01",
      "duration>240",
      "is:skipped",
      "slot:475301000..",
      "time:08:00..09:30",
      "epoch:1100",
    ]);
    for (const row of rows) expect(read(row.syntax)).toMatchObject({ words: "", errors: [], filters: [{}] });
  });

  it("leaves the epoch out until one is known", () => {
    expect(blockBrowse({ epochs: [], newest: null }).map((row) => row.syntax)).not.toContain("epoch:0");
  });
});

describe("the address", () => {
  it("writes conditions by the schedule's keys and reads them back", () => {
    const blocks = conditions("txs<100 fill>=80 earned>0.01 duration=240");
    const params = blockParams(blocks);
    expect(params).toEqual(["transactions=under-100", "block_fill=min-80", "earned=over-0.01", "duration=is-240"]);
    expect(readBlockParams(params.map((param) => param.split("=") as [string, string]))).toEqual(blocks);
  });

  it("leaves out what it cannot read", () => {
    expect(readBlockParams([["duration", "over-soon"], ["duration", "400"], ["client", "Agave"], ["q", "8"]])).toEqual([]);
  });
});
