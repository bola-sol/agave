import { describe, expect, it } from "vitest";
import { SERIES } from "./ask";
import { decodeKept, encodeKept, hostedCharts, MAX_ITEMS, type CardSet, type ChartsAnswered, type OtherKind } from "./askKept";
import { readCall, readTyped } from "./askSpec";

const key = (name: string) => {
  const found = SERIES.find((series) => series.key === name);
  if (!found) throw new Error(name);
  return found;
};

const chrome = (typed: string, over: Partial<ChartsAnswered> = {}): ChartsAnswered => ({
  kind: "charts",
  charts: [{ series: key("replay"), closest: false }],
  asked: { millis: 900_000, given: true, clamped: false },
  pickedMillis: 812.5,
  note: null,
  operation: "mean",
  operationMillis: 640,
  reading: readTyped(typed),
  by: null,
  yours: false,
  reads: [],
  spec: null,
  ...over,
});

const hosted = (over: Record<string, unknown> = {}): ChartsAnswered => {
  const called = readCall({
    name: "answer",
    input: {
      series: ["fees", "tips"],
      scope: "ours",
      window: "past",
      minutes: 120,
      slot: null,
      operation: "total",
      thresholds: [],
      leader_slots: false,
      earnings: false,
      unmatched: false,
      ...over,
    },
  });
  if (called?.kind !== "answer") throw new Error("not an answer");
  const reads = [
    { name: "host", input: { minutes: 60, series: ["cpu"] }, result: { rows: 1 }, error: null },
    { name: "peers", input: {}, result: null, error: "refused" },
    { name: "logs", input: {}, result: {}, error: null },
  ];
  return hostedCharts(called.spec, "claude-sonnet-5-5", true, reads, 2100);
};

const item = (typed: string, answer: ChartsAnswered | { kind: OtherKind }, set: CardSet = {}) => ({ typed, answer, set });

/** Stored cards with one changed, as text. */
const changed = (text: string, change: (card: Record<string, unknown>) => void): string => {
  const file = JSON.parse(text) as { cards: Record<string, unknown>[] };
  change(file.cards[0]);
  return JSON.stringify(file);
};

/** A reading is functions over the request, so answers are compared without it. */
const plain = ({ reading: _, ...rest }: ChartsAnswered) => rest;

describe("encodeKept and decodeKept", () => {
  it("brings a Chrome answer back with its settings", () => {
    const typed = "mean replay time, last 15 minutes";
    const answer = chrome(typed, { note: "Not drawn: temperature." });
    const [kept] = decodeKept(encodeKept([item(typed, answer, { window: 3_600_000 })]));
    expect(kept.typed).toBe(typed);
    expect(plain(kept.answer)).toEqual(plain(answer));
    expect(kept.set).toEqual({ window: 3_600_000 });
  });

  it("brings back a Chrome answer whose operation was not read", () => {
    const answer = chrome("replay time", { operation: null, operationMillis: null });
    const [kept] = decodeKept(encodeKept([item("replay time", answer)]));
    expect(plain(kept.answer)).toEqual(plain(answer));
  });

  it("brings a hosted answer back from its spec, with the reads it names", () => {
    const answer = hosted();
    const [kept] = decodeKept(encodeKept([item("fees and tips of ours", answer, { scope: "all", own: "last" })]));
    expect(plain(kept.answer)).toEqual({
      ...plain(answer),
      // Only what the read's label is written from is kept.
      reads: [{ name: "host", input: { minutes: 60 }, result: null, error: null }],
    });
    expect(kept.answer.reading.ours).toBe(true);
    expect(kept.set).toEqual({ scope: "all", own: "last" });
  });

  it("keeps a hosted answer around a slot on that slot", () => {
    const answer = hosted({ series: ["replay"], scope: "all", window: "at_slot", slot: 380_000_000, minutes: 10 });
    const [kept] = decodeKept(encodeKept([item("replay around 380000000", answer)]));
    expect(kept.answer.asked).toEqual({ millis: 600_000, given: true, clamped: false, slot: 380_000_000 });
  });

  it("leaves out what is not a chart, and one still being read", () => {
    const text = encodeKept([
      item("why", { kind: "why" }),
      item("x", { kind: "failed" }),
      item("replay", chrome("replay", { operation: "pending" })),
    ]);
    expect(JSON.parse(text)).toEqual({ v: 1, cards: [] });
  });

  it("keeps the order and encodes the same again", () => {
    const text = encodeKept([item("replay", chrome("replay")), item("fees of ours", hosted()), item("replay 2", chrome("replay 2"))]);
    const kept = decodeKept(text);
    expect(kept.map((held) => held.typed)).toEqual(["replay", "fees of ours", "replay 2"]);
    expect(encodeKept(kept)).toBe(text);
  });

  it("keeps twenty at most, both ways", () => {
    const many = Array.from({ length: MAX_ITEMS + 5 }, (_, index) => item(`replay ${index}`, chrome("replay")));
    const text = encodeKept(many);
    expect(decodeKept(text)).toHaveLength(MAX_ITEMS);
    const file = JSON.parse(text) as { cards: unknown[] };
    const longer = JSON.stringify({ v: 1, cards: [...file.cards, ...file.cards] });
    expect(decodeKept(longer)).toHaveLength(MAX_ITEMS);
  });

  it("reads nothing from text that is not the stored shape", () => {
    for (const text of [null, "", "{", "null", "[]", '{"v":2,"cards":[]}', '{"v":1,"cards":{}}', '{"v":1}']) {
      expect(decodeKept(text)).toEqual([]);
    }
  });

  it("drops only the card that does not check", () => {
    const text = encodeKept([item("replay", chrome("replay")), item("fees of ours", hosted())]);
    const bad: ((card: Record<string, unknown>) => void)[] = [
      (card) => (card.charts = [{ key: "temperature", closest: false }]),
      (card) => (card.charts = [{ key: "replay", closest: "no" }]),
      (card) => (card.charts = [{ key: "replay", closest: false }, { key: "replay", closest: false }]),
      (card) => (card.asked = { millis: 1000, given: true, clamped: false }),
      (card) => (card.asked = { millis: 900_000, given: 1, clamped: false }),
      (card) => (card.pickedMillis = -1),
      (card) => (card.pickedMillis = 1e20),
      (card) => (card.pickedMillis = null),
      (card) => (card.operation = "median"),
      (card) => (card.operationMillis = "1"),
      (card) => (card.note = "n".repeat(1001)),
      (card) => (card.typed = "t".repeat(301)),
      (card) => (card.typed = ""),
      (card) => (card.how = "other"),
      (card) => (card.charts = []),
    ];
    for (const change of bad) {
      expect(decodeKept(changed(text, change)).map((held) => held.typed)).toEqual(["fees of ours"]);
    }
    expect(decodeKept(JSON.stringify({ v: 1, cards: [7, null, "card"] }))).toEqual([]);
  });

  it("drops a hosted card whose input the answer tool would refuse", () => {
    const text = encodeKept([item("fees of ours", hosted())]);
    const bad: ((card: Record<string, unknown>) => void)[] = [
      (card) => (card.input = { ...(card.input as object), series: ["temperature"] }),
      (card) => (card.input = { ...(card.input as object), series: [] }),
      (card) => (card.input = null),
      (card) => (card.by = "a model"),
      (card) => (card.by = null),
      (card) => (card.yours = "yes"),
      (card) => (card.reads = null),
    ];
    for (const change of bad) expect(decodeKept(changed(text, change))).toEqual([]);
  });

  it("keeps a Chrome answer with no series only for our leader slots or earnings", () => {
    const empty = (typed: string) => decodeKept(encodeKept([item(typed, chrome(typed, { charts: [] }))]));
    expect(empty("how many leader slots did we skip")).toHaveLength(1);
    expect(empty("replay time")).toHaveLength(0);
  });

  it("drops a read it does not name and keeps the card", () => {
    const text = changed(encodeKept([item("fees of ours", hosted())]), (card) => {
      card.reads = [{ name: "logs", input: {} }, 7, { name: "peers", input: {} }, { name: "host", input: "all" }];
    });
    expect(decodeKept(text)[0].answer.reads).toEqual([{ name: "peers", input: {}, result: null, error: null }]);
  });

  it("drops a setting that does not fit and keeps the card", () => {
    const text = changed(encodeKept([item("replay", chrome("replay"))]), (card) => {
      card.set = { window: 123, scope: "mine", own: "next" };
    });
    expect(decodeKept(text)[0].set).toEqual({});
    const named = changed(encodeKept([item("replay", chrome("replay"))]), (card) => {
      card.set = { window: 900_000, scope: "ours", own: 21_600_000 };
    });
    expect(decodeKept(named)[0].set).toEqual({ window: 900_000, scope: "ours", own: 21_600_000 });
    expect(decodeKept(changed(text, (card) => (card.set = "all")))[0].set).toEqual({});
  });
});
