import { describe, expect, it } from "vitest";
import copy from "../../src/ask_request.json";
import { anthropic, promptText } from "./askProvider";

const answer = {
  type: "tool_use",
  id: "t1",
  name: "answer",
  input: {
    series: ["replay"],
    scope: "all",
    window: "past",
    minutes: 60,
    operation: "chart",
    thresholds: [],
    leader_slots: false,
    earnings: false,
    unmatched: false,
  },
};

describe("promptText", () => {
  it("writes the user turn as the server does", () => {
    expect(promptText(" fees ", [], null)).toBe("Request: fees");
    expect(promptText("fees", [], 900)).toBe("Newest slot: 900\nRequest: fees");
    expect(promptText("and last epoch?", [{ question: "fees", read_as: "fees; every leader" }], null)).toBe(
      'Earlier requests and how they were read:\n- "fees" read as: fees; every leader\n\nRequest: and last epoch?',
    );
  });
});

describe("anthropic", () => {
  it("sends the server's prompt and tools to Anthropic with the viewer's key", () => {
    const { url, init } = anthropic.request([{ role: "user", text: "Request: worst replay" }], "sk-ant-viewer", "claude-opus-5-5");
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    const headers = new Headers(init.headers);
    expect(headers.get("x-api-key")).toBe("sk-ant-viewer");
    expect(headers.get("anthropic-version")).toBe("2026-10-21");
    expect(headers.get("anthropic-dangerous-direct-browser-access")).toBe("true");
    const body = JSON.parse(String(init.body));
    expect(body.system).toBe(copy.system);
    expect(body.tools).toEqual(copy.tools);
    expect(body).toMatchObject({
      model: "claude-opus-5-5",
      max_tokens: 2048,
      tool_choice: { type: "auto" },
      cache_control: { type: "ephemeral" },
      output_config: { effort: "low" },
      messages: [{ role: "user", content: "Request: worst replay" }],
    });
    expect(body.thinking).toBeUndefined();
    expect(anthropic.origin).toBe(new URL(url).origin);
  });

  it("reads the tool calls, keeping the whole reply to send back", () => {
    const content = [{ type: "text", text: "Reading it as replay." }, answer];
    expect(anthropic.read(200, { stop_reason: "tool_use", content })).toEqual({
      kind: "calls",
      raw: content,
      calls: [{ id: "t1", name: "answer", input: answer.input }],
    });
  });

  it("maps refusals, missing calls and errors", () => {
    expect(anthropic.read(200, { stop_reason: "refusal", content: [] })).toEqual({ kind: "failed", reason: "refused" });
    expect(anthropic.read(200, { stop_reason: "end_turn", content: [] })).toEqual({ kind: "failed", reason: "unclear" });
    expect(anthropic.read(200, { stop_reason: "tool_use", content: [{ type: "tool_use", name: "answer", input: {} }] })).toEqual({
      kind: "failed",
      reason: "unclear",
    });
    expect(anthropic.read(401, null)).toEqual({ kind: "failed", reason: "badkey" });
    expect(anthropic.read(403, null)).toEqual({ kind: "failed", reason: "badkey" });
    expect(anthropic.read(429, null)).toEqual({ kind: "failed", reason: "busy" });
    expect(anthropic.read(529, null)).toEqual({ kind: "failed", reason: "busy" });
    expect(anthropic.read(400, null)).toEqual({ kind: "failed", reason: "provider" });
    expect(anthropic.read(404, { error: { message: "model: claude-opus-55" } })).toEqual({ kind: "failed", reason: "badmodel" });
    expect(anthropic.read(400, { error: { message: "Unknown model" } })).toEqual({ kind: "failed", reason: "badmodel" });
  });
});
