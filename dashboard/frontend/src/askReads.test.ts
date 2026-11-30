import { describe, expect, it } from "vitest";
import type { Read } from "./askLoop";
import { readingLine, readLabel, readsPhrase } from "./askReads";

const read = (name: string, input: unknown, error: string | null = null): Read => ({ name, input, result: null, error });

describe("read labels", () => {
  it("say what was read and over what, held as the server holds it", () => {
    expect(readLabel(read("slots", { first_slot: 389120440, count: 2 }))).toBe("slots 389,120,440 to 389,120,441");
    expect(readLabel(read("slots", { first_slot: 100, count: 99 }))).toBe("slots 100 to 115");
    expect(readLabel(read("slots", { first_slot: 100, count: 1 }))).toBe("slot 100");
    expect(readLabel(read("our_blocks", { first_slot: 40, last_slot: 99 }))).toBe("our blocks 40 to 47");
    expect(readLabel(read("our_blocks", { first_slot: 99, last_slot: 40 }))).toBe("our blocks 40 to 47");
    expect(readLabel(read("slot_stats", { series: ["replay"], minutes: 60 }))).toBe("slot figures over 60 min");
    expect(readLabel(read("host", { series: ["cpu"], minutes: 100000 }))).toBe("machine readings over 2,880 min");
    expect(readLabel(read("host", { series: ["cpu"], minutes: 1.5 }))).toBe("machine readings");
    expect(readLabel(read("our_leader_slots", { epoch: "last", limit: 5 }))).toBe("our leader slots last epoch");
    expect(readLabel(read("peers", { minutes: 5 }))).toBe("peers");
  });

  it("name no tool the page does not know", () => {
    expect(readLabel(read("shell", {}))).toBeNull();
    expect(readLabel(read("constructor", {}))).toBeNull();
    expect(readLabel(read("__proto__", {}))).toBeNull();
  });

  it("name each read that returned records once, and say which named read is running", () => {
    const reads = [read("peers", {}), read("host", { minutes: 30 }), read("peers", {}), read("vote_misses", {}, "busy"), read("shell", {})];
    expect(readsPhrase(reads)).toBe("peers, machine readings over 30 min");
    expect(readingLine(reads)).toBe("Reading unrewarded votes…");
    expect(readingLine([read("shell", {})])).toBe("Asking the hosted model…");
    expect(readingLine([])).toBe("Asking the hosted model…");
  });
});
