import { afterEach, describe, expect, it, vi } from "vitest";
import { HOSTED_TIMEOUT_MS } from "./askHosted";
import { NO_MORE_READS, ownerStepper, runLoop, viewerStepper, type Stepper } from "./askLoop";
import { anthropic } from "./askProvider";
import { MAX_READ_ROUNDS } from "./askSpec";

const answer = {
  name: "answer",
  input: {
    series: ["fees"],
    scope: "ours",
    window: "last_epoch",
    minutes: null,
    operation: "total",
    thresholds: [],
    leader_slots: false,
    earnings: false,
    unmatched: false,
  },
};

const replying =
  (status: number, body: unknown): typeof fetch =>
  async () =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Replies in turn, one per call. */
function replies(...bodies: unknown[]): ReturnType<typeof vi.fn<typeof fetch>> {
  let at = 0;
  return vi.fn<typeof fetch>(async () => {
    const body = bodies[Math.min(at, bodies.length - 1)];
    at += 1;
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
}

const signal = (): AbortSignal => new AbortController().signal;
const owner = (send: typeof fetch, question = "q"): Promise<unknown> =>
  runLoop(ownerStepper(question, [], send), signal(), () => undefined);

describe("the owner's route", () => {
  afterEach(() => vi.useRealTimers());

  it("posts the question first and only the token after, and returns the reads with the final call", async () => {
    const send = replies(
      { reads: [{ name: "slots", input: { first_slot: 5, count: 1 }, result: { slots: [{ slot: 5, replay_ms: 900 }] } }], session: "abc" },
      { call: answer, stop: "tool_use" },
    );
    const heard: number[] = [];
    const reply = await runLoop(ownerStepper("why slow", [{ question: "fees", read_as: "fees" }], send), signal(), (reads) =>
      heard.push(reads.length),
    );
    expect(reply).toMatchObject({ kind: "answer", reads: [{ name: "slots", error: null }] });
    expect(heard).toEqual([1]);
    expect(send.mock.calls.map(([url]) => url)).toEqual(["/ask", "/ask"]);
    expect(JSON.parse(String(send.mock.calls[0][1]?.body))).toEqual({ question: "why slow", earlier: [{ question: "fees", read_as: "fees" }] });
    expect(JSON.parse(String(send.mock.calls[1][1]?.body))).toEqual({ session: "abc" });
  });

  it("reads an answer or a decline straight away", async () => {
    expect(await owner(replying(200, { call: answer, stop: "tool_use" }))).toMatchObject({ kind: "answer", reads: [] });
    expect(await owner(replying(200, { call: { name: "decline", input: { reason: "off_topic" } } }))).toEqual({
      kind: "decline",
      reason: "off_topic",
      reads: [],
    });
  });

  it("says unclear for no call or a call outside the schema, refused for a refusal", async () => {
    expect(await owner(replying(200, { call: null, stop: "end_turn" }))).toEqual({ kind: "failed", reason: "unclear" });
    expect(await owner(replying(200, { call: { name: "answer", input: {} } }))).toEqual({ kind: "failed", reason: "unclear" });
    expect(await owner(replying(200, { call: null, stop: "refusal" }))).toEqual({ kind: "failed", reason: "refused" });
  });

  it("maps the server's refusals", async () => {
    for (const [status, error, reason] of [
      [429, "capped", "capped"],
      [429, "limited", "limited"],
      [503, "busy", "busy"],
      [503, "off", "off"],
      [502, "provider", "provider"],
      [403, "origin", "provider"],
    ] as const) {
      expect(await owner(replying(status, { error }))).toEqual({ kind: "failed", reason });
    }
    expect(await owner(async () => new Response("<html>", { status: 502 }))).toEqual({ kind: "failed", reason: "provider" });
  });

  it("says stopped when stopped, slow past the wait, busy when the network fails", async () => {
    const hanging: typeof fetch = (_url, init) =>
      new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    const stop = new AbortController();
    const stopped = runLoop(ownerStepper("q", [], hanging), stop.signal, () => undefined);
    stop.abort();
    expect(await stopped).toEqual({ kind: "stopped" });

    vi.useFakeTimers();
    const slow = owner(hanging);
    await vi.advanceTimersByTimeAsync(HOSTED_TIMEOUT_MS);
    expect(await slow).toEqual({ kind: "failed", reason: "slow" });
    vi.useRealTimers();

    expect(
      await owner(async () => {
        throw new Error("offline");
      }),
    ).toEqual({ kind: "failed", reason: "busy" });
  });

  it("stops after the round cap", async () => {
    let rounds = 0;
    const endless: Stepper = {
      step: async () => {
        rounds += 1;
        return { kind: "reads", reads: [{ name: "slots", input: {}, result: {}, error: null }] };
      },
    };
    expect(await runLoop(endless, signal(), () => undefined)).toEqual({ kind: "failed", reason: "unclear" });
    // Four rounds read, the fifth is told to end, the sixth must.
    expect(rounds).toBe(MAX_READ_ROUNDS + 2);
  });
});

describe("the viewer's route", () => {
  const toolUse = (id: string, name: string, input: unknown): object => ({ type: "tool_use", id, name, input });

  it("runs reads on the dashboard, sends them back numbered with the model's turn unchanged, then reads the answer", async () => {
    const thinking = { type: "thinking", thinking: "", signature: "sig" };
    const send = replies(
      { stop_reason: "tool_use", content: [thinking, toolUse("t1", "slots", { first_slot: 5, count: 1 }), toolUse("t2", "host", {})] },
      { stop_reason: "tool_use", content: [toolUse("t3", "answer", answer.input)] },
    );
    const runTool = vi.fn(async (name: string) => (name === "slots" ? { result: { slots: [{ slot: 5, replay_ms: 900 }] } } : { error: "busy" }));
    const reply = await runLoop(
      viewerStepper(anthropic, "why slow", [], 12345, "sk-ant-viewer", "claude-opus-5-5", runTool, send),
      signal(),
      () => undefined,
    );
    expect(reply).toMatchObject({ kind: "answer", reads: [{ name: "slots", error: null }, { name: "host", error: "busy" }] });
    expect(runTool.mock.calls.map(([name]) => name)).toEqual(["slots", "host"]);
    expect(send.mock.calls.every(([url]) => String(url) === "https://api.anthropic.com/v1/messages")).toBe(true);
    const first = JSON.parse(String(send.mock.calls[0][1]?.body));
    expect(first.messages).toEqual([{ role: "user", content: "Newest slot: 12345\nRequest: why slow" }]);
    expect(first.cache_control).toEqual({ type: "ephemeral" });
    expect(first.tool_choice).toEqual({ type: "auto" });
    const second = JSON.parse(String(send.mock.calls[1][1]?.body));
    expect(second.messages[1]).toEqual({
      role: "assistant",
      content: [thinking, toolUse("t1", "slots", { first_slot: 5, count: 1 }), toolUse("t2", "host", {})],
    });
    expect(second.messages[2].content).toEqual([
      { type: "tool_result", tool_use_id: "t1", content: '{"ref":"r1","result":{"slots":[{"slot":5,"replay_ms":900}]}}', is_error: false },
      { type: "tool_result", tool_use_id: "t2", content: '{"ref":"r2","error":"busy"}', is_error: true },
    ]);
  });

  it("refuses tools it does not know, tells the model to answer after the round cap and ends it past that", async () => {
    const reads = Array.from({ length: MAX_READ_ROUNDS + 1 }, (_, index) => ({
      stop_reason: "tool_use",
      content: [toolUse(`t${index}`, index === 0 ? "shell" : "slots", {})],
    }));
    const send = replies(...reads, { stop_reason: "tool_use", content: [toolUse("again", "slots", {})] });
    const runTool = vi.fn(async () => ({ result: {} }));
    const stepper = viewerStepper(anthropic, "q", [], null, "k", "m", runTool, send);
    const steps = [];
    for (let round = 0; round <= MAX_READ_ROUNDS; round += 1) steps.push(await stepper.step(signal()));
    expect(steps[0]).toMatchObject({ kind: "reads", reads: [{ name: "shell", error: "no such tool" }] });
    expect(steps[MAX_READ_ROUNDS]).toMatchObject({ kind: "reads", reads: [{ error: NO_MORE_READS }] });
    expect(runTool).toHaveBeenCalledTimes(MAX_READ_ROUNDS - 1);
    // Asked again after being told to end: ended unread.
    expect(await stepper.step(signal())).toEqual({ kind: "failed", reason: "unclear" });
  });
});
