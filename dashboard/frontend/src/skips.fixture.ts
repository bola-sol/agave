import type { SkippedWindow, WindowSlot } from "./types";

export function windowSlot(over: Partial<WindowSlot> = {}): WindowSlot {
  return {
    skipped: true,
    open_millis: null,
    sent_micros: null,
    fast_handover: false,
    parent_switched: false,
    votes: null,
    ...over,
  };
}

/** A window of 200 ms slots, all skipped unless given. */
export function skippedWindow(slot: number, over: Partial<SkippedWindow> = {}): SkippedWindow {
  return {
    slot,
    at_millis: 1_000_000,
    slot_nanos: 200_000_000,
    timed: true,
    catching_up: false,
    slots: Array.from({ length: 4 }, () => windowSlot()),
    replayed: null,
    finalized: null,
    disk_wait: null,
    disk_busy: null,
    ...over,
  };
}
