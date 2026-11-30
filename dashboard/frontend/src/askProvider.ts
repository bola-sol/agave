/** How the page talks to a model provider with a viewer's own key: a conversation kept in neutral
 *  turns, each provider's adapter writing it in its own shape and reading the reply back. Only
 *  Anthropic so far. */

import type { Earlier, HostedFailure } from "./askHosted";
import { hostedRequest } from "./askSpec";

/** One tool call the model made, as the loop sees it. */
export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface ToolResult {
  id: string;
  content: string;
  error: boolean;
}

/** A conversation as the loop keeps it; `raw` is the provider's own reply, sent back unchanged. */
export type Turn =
  | { role: "user"; text: string }
  | { role: "assistant"; raw: unknown; calls: ToolCall[] }
  | { role: "results"; results: ToolResult[] };

export type ProviderReply = { kind: "calls"; raw: unknown; calls: ToolCall[] } | { kind: "failed"; reason: HostedFailure };

export interface Provider {
  id: string;
  name: string;
  /** The address the page calls, which the server's security policy must allow. */
  origin: string;
  defaultModel: string;
  request: (turns: readonly Turn[], key: string, model: string) => { url: string; init: RequestInit };
  read: (status: number, body: unknown) => ProviderReply;
}

/** The message of an error reply, or nothing. */
function errorMessage(body: unknown): string {
  const error = typeof body === "object" && body !== null ? (body as { error?: { message?: unknown } }).error : undefined;
  return typeof error?.message === "string" ? error.message : "";
}

/** The user turn, as the server writes it for the owner's key. */
export function promptText(question: string, earlier: readonly Earlier[], newestSlot: number | null): string {
  const lines = earlier.map((held) => `- ${JSON.stringify(held.question.trim())} read as: ${held.read_as.trim()}`);
  const before = lines.length > 0 ? `Earlier requests and how they were read:\n${lines.join("\n")}\n\n` : "";
  const now = newestSlot !== null && newestSlot > 0 ? `Newest slot: ${newestSlot}\n` : "";
  return `${before}${now}Request: ${question.trim()}`;
}

/** The turns in Anthropic's message shape. */
function messages(turns: readonly Turn[]): object[] {
  return turns.map((turn) => {
    if (turn.role === "user") return { role: "user", content: turn.text };
    if (turn.role === "assistant") return { role: "assistant", content: turn.raw };
    return {
      role: "user",
      content: turn.results.map((result) => ({
        type: "tool_result",
        tool_use_id: result.id,
        content: result.content,
        is_error: result.error,
      })),
    };
  });
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** As the server's request: the shared prompt and tools, 2,048 tokens, low effort, cached. */
export const anthropic: Provider = {
  id: "anthropic",
  name: "Anthropic",
  origin: "https://api.anthropic.com",
  defaultModel: "claude-opus-5-5",
  request: (turns, key, model) => ({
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
        tool_choice: { type: "auto" },
        output_config: { effort: "low" },
        cache_control: { type: "ephemeral" },
        messages: messages(turns),
      }),
    },
  }),
  read: (status, body) => {
    if (status === 401 || status === 403) return { kind: "failed", reason: "badkey" };
    // A model id the provider does not know comes back as not found, or as a request naming the model.
    if (status === 404 || (status === 400 && /model/i.test(errorMessage(body)))) return { kind: "failed", reason: "badmodel" };
    if (status === 429 || status >= 500) return { kind: "failed", reason: "busy" };
    if (status < 200 || status >= 300) return { kind: "failed", reason: "provider" };
    const fields = isRecord(body) ? body : {};
    if (fields.stop_reason === "refusal") return { kind: "failed", reason: "refused" };
    if (fields.stop_reason !== "tool_use" || !Array.isArray(fields.content)) return { kind: "failed", reason: "unclear" };
    const calls: ToolCall[] = (fields.content as unknown[])
      .filter((block): block is Record<string, unknown> => isRecord(block) && block.type === "tool_use")
      .filter((block) => typeof block.id === "string" && typeof block.name === "string")
      .map((block) => ({ id: block.id as string, name: block.name as string, input: block.input }));
    if (calls.length === 0) return { kind: "failed", reason: "unclear" };
    return { kind: "calls", raw: fields.content, calls };
  },
};
