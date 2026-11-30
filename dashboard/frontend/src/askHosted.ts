/** Questions sent to a hosted model: through this dashboard with its owner's key, where the server
 *  builds the request and hands back only the tool call, or from this browser with the viewer's own
 *  key. Either way the page checks the call and runs it. */

import { useEffect, useSyncExternalStore } from "react";
import type { Provider } from "./askProvider";
import { readCall, type Called } from "./askSpec";
import type { Store } from "./store";
import { useRequests } from "./useStore";

export interface HostedStatus {
  hosted: boolean;
  model: string | null;
  /** The owner lets viewers give their own key. */
  viewerKeys: boolean;
}

export type HostedFailure =
  | "capped"
  | "limited"
  | "busy"
  | "off"
  | "refused"
  | "unclear"
  | "provider"
  | "slow"
  | "badkey"
  | "badmodel";

export type HostedReply = Called | { kind: "failed"; reason: HostedFailure } | { kind: "stopped" };

/** An earlier question and how it was read, so a follow-up can lean on it. */
export interface Earlier {
  question: string;
  read_as: string;
}

/** Which key read a question: the viewer's own, sent from this browser, or the owner's, sent
 *  through the dashboard. */
export type Route = "viewer" | "owner";

/** Earlier questions are kept per route, so those asked on a viewer's key never go to the server. */
export interface EarlierHeld {
  route: Route | null;
  list: Earlier[];
}

/** The earlier questions to send by `route`: none where the last ones went by the other. */
export function earlierOn(held: EarlierHeld, route: Route): Earlier[] {
  return held.route === route ? held.list : [];
}

/** The earlier questions after one more by `route`, the newest `most` kept. */
export function withEarlier(held: EarlierHeld, route: Route, next: Earlier, most: number): EarlierHeld {
  return { route, list: [...earlierOn(held, route), next].slice(-most) };
}

/** A model id as people name it: "claude-opus-5-5" is Claude Opus 5.5; an id of another shape is
 *  shown as it is. */
export function modelName(id: string): string {
  // A minor version is one or two digits; a dated snapshot's eight-digit date is left off.
  const parts = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  if (!parts) return id;
  const [, family, major, minor] = parts;
  return `Claude ${family.charAt(0).toUpperCase()}${family.slice(1)} ${minor ? `${major}.${minor}` : major}`;
}

/** The server waits thirty seconds on the provider. */
export const HOSTED_TIMEOUT_MS = 40_000;

const ERRORS: Readonly<Record<string, HostedFailure>> = {
  capped: "capped",
  limited: "limited",
  busy: "busy",
  off: "off",
};

/** One request with the page's wait and the viewer's stop, read by `read`; never throws. */
async function timed(
  send: typeof fetch,
  url: string,
  init: RequestInit,
  stop: AbortSignal,
  read: (status: number, body: unknown) => HostedReply,
): Promise<HostedReply> {
  const controller = new AbortController();
  let slow = false;
  const timer = setTimeout(() => {
    slow = true;
    controller.abort();
  }, HOSTED_TIMEOUT_MS);
  const halt = (): void => controller.abort();
  stop.addEventListener("abort", halt, { once: true });
  try {
    if (stop.aborted) return { kind: "stopped" };
    const response = await send(url, { ...init, signal: controller.signal });
    const body: unknown = await response.json().catch(() => null);
    return read(response.status, body);
  } catch {
    if (stop.aborted) return { kind: "stopped" };
    return { kind: "failed", reason: slow ? "slow" : "busy" };
  } finally {
    clearTimeout(timer);
    stop.removeEventListener("abort", halt);
  }
}

/** One question through this dashboard, on the owner's key. */
export function askHosted(
  question: string,
  earlier: readonly Earlier[],
  stop: AbortSignal,
  send: typeof fetch = fetch,
): Promise<HostedReply> {
  const init = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ question, earlier }),
  };
  return timed(send, "/ask", init, stop, (code, body) => {
    const fields = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
    if (code < 200 || code >= 300) {
      return { kind: "failed", reason: (typeof fields.error === "string" && ERRORS[fields.error]) || "provider" };
    }
    if (fields.stop === "refusal") return { kind: "failed", reason: "refused" };
    return readCall(fields.call) ?? { kind: "failed", reason: "unclear" };
  });
}

/** One question from this browser straight to the provider, on the viewer's own key. */
export function askWithKey(
  provider: Provider,
  question: string,
  earlier: readonly Earlier[],
  key: string,
  model: string,
  stop: AbortSignal,
  send: typeof fetch = fetch,
): Promise<HostedReply> {
  const { url, init } = provider.request(question, earlier, key, model);
  return timed(send, url, init, stop, provider.read);
}

/** Whether the server holds a key for a hosted model, asked once a connection opens. */
let status: HostedStatus | null = null;
let asking = false;
const listeners = new Set<() => void>();

function publish(next: HostedStatus): void {
  status = next;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const getStatus = (): HostedStatus | null => status;

function ask(live: Store): void {
  if (status !== null || asking) return;
  asking = true;
  live
    .request("ask.status", {})
    .then((reply) => {
      if (reply && typeof reply.hosted === "boolean") {
        publish({ hosted: reply.hosted, model: reply.model ?? null, viewerKeys: reply.viewer_keys === true });
      }
    })
    .catch(() => undefined)
    .finally(() => {
      asking = false;
    });
}

/** Turns the hosted model off for this page once the server says its key was refused. */
export function hostedOff(): void {
  publish({ hosted: false, model: null, viewerKeys: status?.viewerKeys ?? false });
}

/** What the server says of hosted models, asked once a connection opens; null until it answers. */
function useStatus(): HostedStatus | null {
  const live = useRequests();
  const open = useSyncExternalStore(live.subscribe, () => live.getConnection() === "open");
  useEffect(() => {
    if (open) ask(live);
  }, [open, live]);
  return useSyncExternalStore(subscribe, getStatus, getStatus);
}

/** The hosted model's name where the owner set one up, or null. */
export function useHosted(): string | null {
  const held = useStatus();
  return held?.hosted ? held.model : null;
}

/** Whether the owner lets viewers give their own key, or null until the server has said. */
export function useViewerKeysAllowed(): boolean | null {
  const held = useStatus();
  return held === null ? null : held.viewerKeys;
}
