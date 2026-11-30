/** How the page talks to a model provider with a viewer's own key: the request it sends and how
 *  it reads the reply into the page's query. Each provider is one adapter; only Anthropic so far. */

import type { Earlier, HostedReply } from "./askHosted";
import { hostedRequest, readCall } from "./askSpec";

export interface Provider {
  id: string;
  name: string;
  /** The address the page calls, which the server's security policy must allow. */
  origin: string;
  defaultModel: string;
  request: (question: string, earlier: readonly Earlier[], key: string, model: string) => { url: string; init: RequestInit };
  read: (status: number, body: unknown) => HostedReply;
}

/** The message of an error reply, or nothing. */
function errorMessage(body: unknown): string {
  const error = typeof body === "object" && body !== null ? (body as { error?: { message?: unknown } }).error : undefined;
  return typeof error?.message === "string" ? error.message : "";
}

/** The user turn, as the server writes it for the owner's key. */
export function promptText(question: string, earlier: readonly Earlier[]): string {
  const lines = earlier.map((held) => `- ${JSON.stringify(held.question.trim())} read as: ${held.read_as.trim()}`);
  const before = lines.length > 0 ? `Earlier requests and how they were read:\n${lines.join("\n")}\n\n` : "";
  return `${before}Request: ${question.trim()}`;
}

/** As the server's request: the shared prompt and tools, 2,048 tokens, low effort, one call at most. */
export const anthropic: Provider = {
  id: "anthropic",
  name: "Anthropic",
  origin: "https://api.anthropic.com",
  defaultModel: "claude-opus-5-5",
  request: (question, earlier, key, model) => ({
    url: "https://api.anthropic.com/v1/messages",
    init: {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2026-10-21",
        "anthropic-dangerous-direct-browser-access": "true",
      },
      body: JSON.stringify({
        ...hostedRequest(),
        model,
        max_tokens: 2048,
        tool_choice: { type: "auto", disable_parallel_tool_use: true },
        output_config: { effort: "low" },
        messages: [{ role: "user", content: promptText(question, earlier) }],
      }),
    },
  }),
  read: (status, body) => {
    if (status === 401 || status === 403) return { kind: "failed", reason: "badkey" };
    // A model id the provider does not know comes back as not found, or as a request naming the model.
    if (status === 404 || (status === 400 && /model/i.test(errorMessage(body)))) return { kind: "failed", reason: "badmodel" };
    if (status === 429 || status >= 500) return { kind: "failed", reason: "busy" };
    if (status < 200 || status >= 300) return { kind: "failed", reason: "provider" };
    const fields = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
    if (fields.stop_reason === "refusal") return { kind: "failed", reason: "refused" };
    if (fields.stop_reason !== "tool_use" || !Array.isArray(fields.content)) return { kind: "failed", reason: "unclear" };
    const call = (fields.content as unknown[]).find(
      (block) => typeof block === "object" && block !== null && (block as { type?: unknown }).type === "tool_use",
    );
    return readCall(call) ?? { kind: "failed", reason: "unclear" };
  },
};
