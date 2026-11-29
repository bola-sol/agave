/** Questions sent through this dashboard to the hosted model its owner set up. The server builds
 *  the model's request and hands back only the tool call, which the page checks and runs. */

import { useEffect, useSyncExternalStore } from "react";
import { readCall, type Called } from "./askSpec";
import type { Store } from "./store";
import { useRequests } from "./useStore";

export interface HostedStatus {
  hosted: boolean;
  model: string | null;
}

export type HostedFailure = "capped" | "limited" | "busy" | "off" | "refused" | "unclear" | "provider" | "slow";

export type HostedReply = Called | { kind: "failed"; reason: HostedFailure } | { kind: "stopped" };

/** An earlier question and how it was read, so a follow-up can lean on it. */
export interface Earlier {
  question: string;
  read_as: string;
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

/** One question; never throws. */
export async function askHosted(
  question: string,
  earlier: readonly Earlier[],
  stop: AbortSignal,
  send: typeof fetch = fetch,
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
    const response = await send("/ask", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question, earlier }),
      signal: controller.signal,
    });
    const body: unknown = await response.json().catch(() => null);
    const fields = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
    if (!response.ok) {
      return { kind: "failed", reason: (typeof fields.error === "string" && ERRORS[fields.error]) || "provider" };
    }
    if (fields.stop === "refusal") return { kind: "failed", reason: "refused" };
    return readCall(fields.call) ?? { kind: "failed", reason: "unclear" };
  } catch {
    if (stop.aborted) return { kind: "stopped" };
    return { kind: "failed", reason: slow ? "slow" : "busy" };
  } finally {
    clearTimeout(timer);
    stop.removeEventListener("abort", halt);
  }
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
      if (reply && typeof reply.hosted === "boolean") publish({ hosted: reply.hosted, model: reply.model ?? null });
    })
    .catch(() => undefined)
    .finally(() => {
      asking = false;
    });
}

/** Turns the hosted model off for this page once the server says its key was refused. */
export function hostedOff(): void {
  publish({ hosted: false, model: null });
}

/** The hosted model's name where the owner set one up, or null. */
export function useHosted(): string | null {
  const live = useRequests();
  const open = useSyncExternalStore(live.subscribe, () => live.getConnection() === "open");
  useEffect(() => {
    if (open) ask(live);
  }, [open, live]);
  const held = useSyncExternalStore(subscribe, getStatus, getStatus);
  return held?.hosted ? held.model : null;
}
