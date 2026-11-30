/** One question to a hosted model, read in rounds: the model may ask for records with the read
 *  tools before it ends with an answer or a decline. On the owner's key the server
 *  runs the reads and keeps the conversation; on a viewer's key this page does both. */

import { refusalOf, timed, type Earlier, type Failed } from "./askHosted";
import { promptText, type Provider, type ToolCall, type ToolResult, type Turn } from "./askProvider";
import { FINAL_TOOLS, MAX_READ_ROUNDS, READ_TOOLS, readCall, type Called } from "./askSpec";
import type { Store } from "./store";

/** One read the model asked for and what came back. */
export interface Read {
  name: string;
  input: unknown;
  result: unknown;
  error: string | null;
}

/** What one round gave: reads to show while the next runs, or the call that ends the question. */
export type Step = { kind: "reads"; reads: Read[] } | { kind: "final"; call: unknown } | Failed;

export interface Stepper {
  step: (stop: AbortSignal) => Promise<Step>;
}

export type Asked = (Called & { reads: Read[] }) | Failed;

/** The whole question may take this long. */
export const LOOP_TIMEOUT_MS = 60_000;

/** Tool results sent back over one question, in characters. */
const MAX_RESULT_CHARS = 24_000;

export const NO_MORE_READS = "No more reads: end now with answer or decline from what was read.";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Rounds until a final call, the round cap or the wait runs out; `onReads` hears each round. */
export async function runLoop(stepper: Stepper, stop: AbortSignal, onReads: (reads: readonly Read[]) => void): Promise<Asked> {
  const controller = new AbortController();
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    controller.abort();
  }, LOOP_TIMEOUT_MS);
  const halt = (): void => controller.abort();
  stop.addEventListener("abort", halt, { once: true });
  const reads: Read[] = [];
  try {
    // Two more steps than read rounds: one told to end with what was read, and one to end.
    for (let round = 0; round <= MAX_READ_ROUNDS + 1; round += 1) {
      const step = await stepper.step(controller.signal);
      if (step.kind === "stopped") return late ? { kind: "failed", reason: "slow" } : step;
      if (step.kind === "failed") return step;
      if (step.kind === "final") {
        const called = readCall(step.call);
        return called ? { ...called, reads } : { kind: "failed", reason: "unclear" };
      }
      reads.push(...step.reads);
      onReads(reads);
    }
    return { kind: "failed", reason: "unclear" };
  } finally {
    clearTimeout(timer);
    stop.removeEventListener("abort", halt);
  }
}

/** A read's result as the model is sent it, numbered in the order called. */
export function resultText(ref: number, read: Read): string {
  return JSON.stringify(read.error === null ? { ref: `r${ref}`, result: read.result } : { ref: `r${ref}`, error: read.error });
}

/** Reads run by this page against the dashboard, for a question asked on a viewer's key. */
export function viewerStepper(
  provider: Provider,
  question: string,
  earlier: readonly Earlier[],
  newestSlot: number | null,
  key: string,
  model: string,
  runTool: (name: string, input: unknown) => Promise<{ result?: unknown; error?: string } | null>,
  send: typeof fetch = fetch,
): Stepper {
  const turns: Turn[] = [{ role: "user", text: promptText(question, earlier, newestSlot) }];
  let rounds = 0;
  let numbered = 0;
  let sentChars = 0;
  return {
    step: async (stop) => {
      const { url, init } = provider.request(turns, key, model);
      const reply = await timed(send, url, init, stop, provider.read);
      if (reply.kind !== "calls") return reply;
      const final = reply.calls.find((call) => (FINAL_TOOLS as readonly string[]).includes(call.name));
      if (final) return { kind: "final", call: { name: final.name, input: final.input } };
      // Told to end and asking again: ended unread.
      if (rounds > MAX_READ_ROUNDS) return { kind: "failed", reason: "unclear" };
      rounds += 1;
      const reads: Read[] = [];
      const results: ToolResult[] = [];
      for (const call of reply.calls) {
        const read = await readFor(call, rounds, sentChars, runTool);
        numbered += 1;
        const content = read.error === NO_MORE_READS ? NO_MORE_READS : resultText(numbered, read);
        sentChars += content.length;
        reads.push(read);
        results.push({ id: call.id, content, error: read.error !== null });
      }
      if (stop.aborted) return { kind: "stopped" };
      turns.push({ role: "assistant", raw: reply.raw, calls: reply.calls }, { role: "results", results });
      return { kind: "reads", reads };
    },
  };
}

async function readFor(
  call: ToolCall,
  rounds: number,
  sentChars: number,
  runTool: (name: string, input: unknown) => Promise<{ result?: unknown; error?: string } | null>,
): Promise<Read> {
  const base = { name: call.name, input: call.input };
  if (rounds > MAX_READ_ROUNDS || sentChars >= MAX_RESULT_CHARS) return { ...base, result: null, error: NO_MORE_READS };
  if (!(READ_TOOLS as readonly string[]).includes(call.name)) return { ...base, result: null, error: "no such tool" };
  const answered = await runTool(call.name, call.input).catch(() => null);
  if (!answered) return { ...base, result: null, error: "busy" };
  if (typeof answered.error === "string") return { ...base, result: null, error: answered.error.slice(0, 200) };
  return { ...base, result: answered.result ?? null, error: null };
}

/** The reads as the server lists them, or null for a reply of another shape. */
function serverReads(value: unknown): Read[] | null {
  if (!Array.isArray(value)) return null;
  const reads: Read[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.name !== "string") return null;
    reads.push({
      name: entry.name,
      input: entry.input,
      result: entry.result ?? null,
      error: typeof entry.error === "string" ? entry.error : null,
    });
  }
  return reads;
}

/** Reads run by the server, for a question on the owner's key: the first post carries the question,
 *  each later one only the conversation's token. */
export function ownerStepper(question: string, earlier: readonly Earlier[], send: typeof fetch = fetch): Stepper {
  let session: string | null = null;
  return {
    step: async (stop) => {
      const body = session === null ? { question, earlier } : { session };
      const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
      return timed<Step>(send, "/ask", init, stop, (code, reply) => {
        const fields = isRecord(reply) ? reply : {};
        if (code < 200 || code >= 300) return { kind: "failed", reason: refusalOf(reply) };
        if (fields.stop === "refusal") return { kind: "failed", reason: "refused" };
        const reads = serverReads(fields.reads);
        if (reads !== null && typeof fields.session === "string") {
          session = fields.session;
          return { kind: "reads", reads };
        }
        if (fields.call === null || fields.call === undefined) return { kind: "failed", reason: "unclear" };
        return { kind: "final", call: fields.call };
      });
    },
  };
}

/** The dashboard's answer to one read tool, over the page's connection. */
export function toolRunner(live: Store): (name: string, input: unknown) => Promise<{ result?: unknown; error?: string } | null> {
  return (name, input) => live.request("ask.tool", { name, input });
}
