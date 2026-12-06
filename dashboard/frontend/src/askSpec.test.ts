import { describe, expect, it } from "vitest";
import { SERIES } from "./ask";
import { HOSTED_OPERATIONS } from "./askFigures";
import copy from "../../src/ask_request.json";
import { hostedRequest, READ_TOOLS, readAsLine, readCall, readSpec, readTyped, specInput, specWindow, type Spec } from "./askSpec";

const key = (name: string) => {
  const found = SERIES.find((series) => series.key === name);
  if (!found) throw new Error(name);
  return found;
};

const input = (over: Record<string, unknown> = {}) => ({
  series: ["replay"],
  scope: "all",
  window: "past",
  minutes: 60,
  slot: null,
  operation: "chart",
  thresholds: [],
  leader_slots: false,
  earnings: false,
  unmatched: false,
  ...over,
});

const answered = (over: Record<string, unknown> = {}): Spec => {
  const read = readCall({ name: "answer", input: input(over) });
  if (read?.kind !== "answer") throw new Error("not an answer");
  return read.spec;
};

describe("readCall", () => {
  it("reads an answer into series and fields", () => {
    const spec = answered({ series: ["fees", "tips", "fees"], scope: "ours", operation: "total" });
    expect(spec.series.map((series) => series.key)).toEqual(["fees", "tips"]);
    expect(spec.scope).toBe("ours");
    expect(spec.operation).toBe("total");
  });

  it("keeps three series at most", () => {
    expect(answered({ series: ["fees", "tips", "replay", "fill"] }).series).toHaveLength(3);
  });

  it("refuses an unknown series, operation, scope or window", () => {
    for (const over of [{ series: ["temperature"] }, { operation: "median" }, { scope: "mine" }, { window: "today" }]) {
      expect(readCall({ name: "answer", input: input(over) })).toBeNull();
    }
  });

  it("refuses a missing flag and a bad span", () => {
    const { earnings: _, ...without } = input();
    expect(readCall({ name: "answer", input: without })).toBeNull();
    expect(readCall({ name: "answer", input: input({ minutes: 0 }) })).toBeNull();
    expect(readCall({ name: "answer", input: input({ minutes: "60" }) })).toBeNull();
  });

  it("reads thresholds and drops a repeat for the same series", () => {
    const spec = answered({
      operation: "when_above",
      thresholds: [
        { series: "replay", side: "above", inclusive: false, value: 400 },
        { series: "replay", side: "below", inclusive: false, value: 10 },
      ],
    });
    expect(spec.thresholds).toEqual([{ series: key("replay"), above: true, inclusive: false, value: 400 }]);
  });

  it("refuses a threshold that is not a number", () => {
    const thresholds = [{ series: "replay", side: "above", inclusive: false, value: "400" }];
    expect(readCall({ name: "answer", input: input({ thresholds }) })).toBeNull();
  });

  it("reads a decline and refuses an unknown reason or tool", () => {
    expect(readCall({ name: "decline", input: { reason: "off_topic" } })).toEqual({ kind: "decline", reason: "off_topic" });
    expect(readCall({ name: "decline", input: { reason: "why" } })).toBeNull();
    expect(readCall({ name: "decline", input: { reason: "bored" } })).toBeNull();
    expect(readCall({ name: "explain", input: { verdict: "found", summary: "x" } })).toBeNull();
    expect(readCall({ name: "chat", input: {} })).toBeNull();
    expect(readCall(null)).toBeNull();
  });
});

describe("a window around a slot", () => {
  it("keeps the slot only for an at_slot window, and reads one without a slot as the past span", () => {
    const around = answered({ window: "at_slot", slot: 389120442, minutes: 15, scope: "ours" });
    expect(around).toMatchObject({ window: "at_slot", slot: 389120442 });
    expect(specWindow(around)).toEqual({ millis: 900_000, given: true, clamped: false, slot: 389120442 });
    // Drawn from every leader's blocks and the machine.
    expect(readSpec(around).ours).toBe(false);
    expect(readAsLine(around)).toBe("replay; our blocks; 15 min around slot 389120442; chart");
    expect(answered({ window: "past", slot: 5 }).slot).toBeNull();
    expect(answered({ window: "at_slot", slot: null }).window).toBe("past");
    // Leader slots and earnings come from our block list: the past span.
    for (const flag of ["leader_slots", "earnings"]) {
      const asked = answered({ window: "at_slot", slot: 9, series: [], [flag]: true });
      expect(asked).toMatchObject({ window: "past", slot: null });
      expect(specWindow(asked).slot).toBeNull();
    }
  });

  it("refuses a slot that is not a whole positive number", () => {
    expect(readCall({ name: "answer", input: input({ window: "at_slot", slot: 1.5 }) })).toBeNull();
    expect(readCall({ name: "answer", input: input({ window: "at_slot", slot: -3 }) })).toBeNull();
    expect(readCall({ name: "answer", input: input({ window: "at_slot", slot: "9" }) })).toBeNull();
  });
});

describe("specWindow", () => {
  it("holds a span to what the page draws and marks the default", () => {
    expect(specWindow(answered({ minutes: null }))).toEqual({ millis: 3_600_000, given: false, clamped: false, slot: null });
    expect(specWindow(answered({ minutes: 30 }))).toEqual({ millis: 1_800_000, given: true, clamped: false, slot: null });
    expect(specWindow(answered({ minutes: 1440 })).clamped).toBe(true);
    expect(specWindow(answered({ minutes: 1 })).millis).toBe(5 * 60_000);
  });
});

describe("readSpec", () => {
  it("reads scope, epoch and flags", () => {
    const reading = readSpec(answered({ scope: "ours", window: "last_epoch", leader_slots: true, earnings: true }));
    expect(reading).toMatchObject({ ours: true, epoch: "last", production: true, earned: true, comparing: false });
  });

  it("gives a threshold only in the scope a transactions value was given for", () => {
    const thresholds = [{ series: "transactions", side: "above", inclusive: true, value: 1000 }];
    const ours = readSpec(answered({ series: ["transactions"], scope: "ours", operation: "when_above", thresholds }));
    expect(ours.comparing).toBe(true);
    expect(ours.threshold(key("transactions"), true)).toMatchObject({ above: true, inclusive: true, value: 1000 });
    expect(ours.threshold(key("transactions"), false)).toBeNull();
    const fees = readSpec(answered({ series: ["fees"], thresholds: [{ series: "fees", side: "below", inclusive: false, value: 0.01 }] }));
    expect(fees.threshold(key("fees"), true)).toMatchObject({ above: false, value: 0.01 });
    expect(fees.threshold(key("fees"), false)).toMatchObject({ above: false, value: 0.01 });
  });

  it("takes the operation as given", () => {
    expect(readSpec(answered()).directed("highest", key("replay"))).toBe("highest");
  });
});

describe("readTyped", () => {
  it("reads what the page's own patterns read", () => {
    const reading = readTyped("How many skips did we have last epoch");
    expect(reading).toMatchObject({ ours: true, epoch: "last", production: true, earned: false });
    expect(readTyped("best replay time").directed("highest", key("replay"))).toBe("lowest");
    expect(readTyped("when replay was over 400 ms").threshold(key("replay"), false)).toMatchObject({ above: true, value: 400 });
  });
});

describe("readAsLine", () => {
  it("names the reading in a few words", () => {
    const spec = answered({
      series: ["fees"],
      scope: "ours",
      window: "last_epoch",
      operation: "total",
      thresholds: [{ series: "fees", side: "above", inclusive: true, value: 0.5 }],
    });
    expect(readAsLine(spec)).toBe("fees; our blocks; last epoch; total; fees >= 0.5");
  });
});

describe("specInput", () => {
  it("reads back to the same spec", () => {
    const specs = [
      answered({
        series: ["fees", "replay"],
        scope: "ours",
        window: "last_epoch",
        minutes: null,
        operation: "when_above",
        thresholds: [{ series: "fees", side: "below", inclusive: true, value: 0.5 }],
        earnings: true,
        unmatched: true,
      }),
      answered({ series: ["shreds"], window: "at_slot", slot: 380_000_000, minutes: 10, operation: "mean" }),
      answered({ series: [], leader_slots: true, minutes: null, window: "this_epoch" }),
    ];
    for (const spec of specs) {
      expect(readCall({ name: "answer", input: specInput(spec) })).toEqual({ kind: "answer", spec });
    }
  });
});

describe("hostedRequest", () => {
  it("lists every series and operation", () => {
    const { tools } = hostedRequest() as { tools: { name: string; input_schema: { properties: Record<string, { enum?: unknown[]; items?: { enum?: unknown[] } }> } }[] };
    const answer = tools.find((tool) => tool.name === "answer");
    expect(answer?.input_schema.properties.series.items?.enum).toEqual(SERIES.map((series) => series.key));
    expect(answer?.input_schema.properties.operation.enum).toEqual([...HOSTED_OPERATIONS]);
  });

  it("offers the read tools, then answer and decline, every one strict", () => {
    const { tools } = hostedRequest() as { tools: { name: string; strict: boolean }[] };
    expect(tools.map((tool) => tool.name)).toEqual([...READ_TOOLS, "answer", "decline"]);
    expect(tools.every((tool) => tool.strict)).toBe(true);
  });

  // The server sends its own copy; `npm run ask-request` writes it again.
  it("matches the copy the server sends", () => {
    expect(copy).toEqual(JSON.parse(JSON.stringify(hostedRequest())));
  });
});
