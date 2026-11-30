import { afterEach, describe, expect, it, vi } from "vitest";
import { askHosted, askWithKey, earlierOn, HOSTED_TIMEOUT_MS, modelName, withEarlier } from "./askHosted";
import { anthropic } from "./askProvider";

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

describe("askHosted", () => {
  afterEach(() => vi.useRealTimers());

  it("posts the question and earlier ones as JSON to the dashboard", async () => {
    const send = vi.fn(replying(200, { call: answer, stop: "tool_use" }));
    const reply = await askHosted("fees last epoch", [{ question: "fees", read_as: "fees" }], new AbortController().signal, send);
    expect(reply.kind).toBe("answer");
    const [url, init] = send.mock.calls[0];
    expect(url).toBe("/ask");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(String(init?.body))).toEqual({ question: "fees last epoch", earlier: [{ question: "fees", read_as: "fees" }] });
  });

  it("reads a decline", async () => {
    const reply = await askHosted("q", [], new AbortController().signal, replying(200, { call: { name: "decline", input: { reason: "why" } }, stop: "tool_use" }));
    expect(reply).toEqual({ kind: "decline", reason: "why" });
  });

  it("says unclear for no call or a call outside the schema, refused for a refusal", async () => {
    const signal = new AbortController().signal;
    expect(await askHosted("q", [], signal, replying(200, { call: null, stop: "end_turn" }))).toEqual({ kind: "failed", reason: "unclear" });
    expect(await askHosted("q", [], signal, replying(200, { call: { name: "answer", input: {} }, stop: "tool_use" }))).toEqual({
      kind: "failed",
      reason: "unclear",
    });
    expect(await askHosted("q", [], signal, replying(200, { call: null, stop: "refusal" }))).toEqual({ kind: "failed", reason: "refused" });
  });

  it("maps the server's refusals", async () => {
    const signal = new AbortController().signal;
    for (const [status, error, reason] of [
      [429, "capped", "capped"],
      [429, "limited", "limited"],
      [503, "busy", "busy"],
      [503, "off", "off"],
      [502, "provider", "provider"],
      [403, "origin", "provider"],
    ] as const) {
      expect(await askHosted("q", [], signal, replying(status, { error }))).toEqual({ kind: "failed", reason });
    }
    const html: typeof fetch = async () => new Response("<html>", { status: 502 });
    expect(await askHosted("q", [], signal, html)).toEqual({ kind: "failed", reason: "provider" });
  });

  it("says stopped when the request is stopped and slow when it runs past the wait", async () => {
    const hanging: typeof fetch = (_url, init) =>
      new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    const stop = new AbortController();
    const stopped = askHosted("q", [], stop.signal, hanging);
    stop.abort();
    expect(await stopped).toEqual({ kind: "stopped" });

    vi.useFakeTimers();
    const slow = askHosted("q", [], new AbortController().signal, hanging);
    await vi.advanceTimersByTimeAsync(HOSTED_TIMEOUT_MS);
    expect(await slow).toEqual({ kind: "failed", reason: "slow" });
  });

  it("fails as busy when the network does", async () => {
    const broken: typeof fetch = async () => {
      throw new Error("offline");
    };
    expect(await askHosted("q", [], new AbortController().signal, broken)).toEqual({ kind: "failed", reason: "busy" });
  });
});

describe("modelName", () => {
  it("names a Claude id as people say it and leaves another as it is", () => {
    expect(modelName("claude-opus-5-5")).toBe("Claude Opus 5.5");
    expect(modelName("claude-fable-5")).toBe("Claude Fable 5");
    expect(modelName("claude-sonnet-4-6")).toBe("Claude Sonnet 4.6");
    expect(modelName("claude-opus-4-20250514")).toBe("Claude Opus 4");
    expect(modelName("claude-sonnet-4-5-20250929")).toBe("Claude Sonnet 4.5");
    expect(modelName("some-other-model")).toBe("some-other-model");
  });
});

describe("earlier questions", () => {
  it("are kept per route, so a viewer's never go to the server", () => {
    let held = withEarlier({ route: null, list: [] }, "viewer", { question: "fees", read_as: "fees" }, 3);
    held = withEarlier(held, "viewer", { question: "tips", read_as: "tips" }, 3);
    expect(earlierOn(held, "viewer").map((entry) => entry.question)).toEqual(["fees", "tips"]);
    expect(earlierOn(held, "owner")).toEqual([]);
    held = withEarlier(held, "owner", { question: "replay", read_as: "replay" }, 3);
    expect(earlierOn(held, "owner").map((entry) => entry.question)).toEqual(["replay"]);
    expect(earlierOn(held, "viewer")).toEqual([]);
  });

  it("keep the newest few", () => {
    let held = { route: null, list: [] } as Parameters<typeof earlierOn>[0];
    for (const question of ["a", "b", "c", "d"]) held = withEarlier(held, "owner", { question, read_as: question }, 3);
    expect(earlierOn(held, "owner").map((entry) => entry.question)).toEqual(["b", "c", "d"]);
  });
});

describe("askWithKey", () => {
  it("calls the provider from the browser with the viewer's key and reads its reply", async () => {
    const send = vi.fn(
      replying(200, {
        stop_reason: "tool_use",
        content: [{ type: "tool_use", ...answer }],
      }),
    );
    const reply = await askWithKey(anthropic, "fees", [], "sk-ant-viewer", "claude-opus-5-5", new AbortController().signal, send);
    expect(reply.kind).toBe("answer");
    const [url, init] = send.mock.calls[0];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(new Headers(init?.headers).get("x-api-key")).toBe("sk-ant-viewer");
    expect(send.mock.calls.some(([target]) => String(target) === "/ask")).toBe(false);
  });

  it("says a refused key or an unknown model", async () => {
    const signal = new AbortController().signal;
    expect(await askWithKey(anthropic, "q", [], "sk-ant-bad", "claude-opus-5-5", signal, replying(401, {}))).toEqual({
      kind: "failed",
      reason: "badkey",
    });
    expect(await askWithKey(anthropic, "q", [], "sk-ant-ok", "nope", signal, replying(404, {}))).toEqual({
      kind: "failed",
      reason: "badmodel",
    });
  });
});
