/** A viewer's own model key, kept for this browser session or, when asked, on this device. It goes
 *  only to the provider, from this browser; nothing here sends it to the dashboard. */

import { useSyncExternalStore } from "react";

export interface ViewerKey {
  key: string;
  model: string;
  /** Kept on this device rather than for the session. */
  remembered: boolean;
}

const KEY = "agave-dashboard-ask-key";

/** Storage refused, as in private browsing, reads as none and writes nothing. */
function area(name: "sessionStorage" | "localStorage"): Storage | null {
  try {
    return window[name];
  } catch {
    return null;
  }
}

function read(store: Storage | null, remembered: boolean): ViewerKey | null {
  try {
    const held: unknown = JSON.parse(store?.getItem(KEY) ?? "null");
    if (typeof held !== "object" || held === null) return null;
    const { key, model } = held as Record<string, unknown>;
    return typeof key === "string" && typeof model === "string" && fits(key, model) ? { key, model, remembered } : null;
  } catch {
    return null;
  }
}

/** A key is one word; a model id is letters, digits and a few marks. */
export function fits(key: string, model: string): boolean {
  return /^\S{8,300}$/.test(key) && /^[A-Za-z0-9._:@-]{1,64}$/.test(model);
}

let held: ViewerKey | null | undefined;
const listeners = new Set<() => void>();

/** The key held now: the session's first, then the device's. */
export function current(): ViewerKey | null {
  if (held === undefined) held = read(area("sessionStorage"), false) ?? read(area("localStorage"), true);
  return held;
}

function publish(next: ViewerKey | null): void {
  held = next;
  for (const listener of listeners) listener();
}

/** Keeps the key where asked and takes it out of the other place. */
export function saveKey(next: ViewerKey): void {
  const [keep, drop] = next.remembered ? ["localStorage", "sessionStorage"] as const : ["sessionStorage", "localStorage"] as const;
  try {
    area(drop)?.removeItem(KEY);
    area(keep)?.setItem(KEY, JSON.stringify({ key: next.key, model: next.model }));
  } catch {
    // Kept for this page only where storage is refused.
  }
  publish(next);
}

export function forgetKey(): void {
  try {
    area("sessionStorage")?.removeItem(KEY);
    area("localStorage")?.removeItem(KEY);
  } catch {
    // Nothing held to forget.
  }
  publish(null);
}

/** Another tab's save or forget reaches this one, so a forgotten key is not kept on here. */
function heardFromAnotherTab(event: StorageEvent): void {
  if (event.key !== KEY && event.key !== null) return;
  held = undefined;
  publish(current());
}

const subscribe = (listener: () => void): (() => void) => {
  if (listeners.size === 0) window.addEventListener("storage", heardFromAnotherTab);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("storage", heardFromAnotherTab);
  };
};

/** For a test: hears changes as the hook does. */
export const onKeyChange = subscribe;

export function useViewerKey(): ViewerKey | null {
  return useSyncExternalStore(subscribe, current, current);
}
