/** What a hosted model read before answering, in a few words the page writes: for the progress
 *  line while it reads and the answer's source line. Only the seven reads are named, with their
 *  inputs held as the server holds them. */

import type { Read } from "./askLoop";
import type { ReadTool } from "./askSpec";
import { count } from "./format";

const READ_NAMES: Readonly<Record<ReadTool, string>> = {
  slots: "slots",
  slot_stats: "slot figures",
  our_blocks: "our blocks",
  our_leader_slots: "our leader slots",
  host: "machine readings",
  peers: "peers",
  vote_misses: "unrewarded votes",
};

/** The longest span each timed read takes, in minutes, as the server clamps it. */
const MAX_MINUTES: Readonly<Partial<Record<ReadTool, number>>> = { slot_stats: 360, host: 2880 };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A whole number from the read's input, or null. */
function whole(input: unknown, name: string): number | null {
  const value = isRecord(input) ? input[name] : undefined;
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

const known = (name: string): name is ReadTool => Object.hasOwn(READ_NAMES, name);

/** A read in a few words, or null for one the page does not name. */
export function readLabel(read: Read): string | null {
  if (!known(read.name)) return null;
  const name = READ_NAMES[read.name];
  const first = whole(read.input, "first_slot");
  if (read.name === "slots" && first !== null) {
    const span = Math.min(Math.max(whole(read.input, "count") ?? 1, 1), 16);
    return span > 1 ? `${name} ${count(first)} to ${count(first + span - 1)}` : `slot ${count(first)}`;
  }
  if (read.name === "our_blocks" && first !== null) {
    const last = whole(read.input, "last_slot") ?? first;
    const low = Math.min(first, last);
    const high = Math.min(Math.max(first, last), low + 7);
    return high > low ? `${name} ${count(low)} to ${count(high)}` : `our block ${count(low)}`;
  }
  const most = MAX_MINUTES[read.name];
  const minutes = whole(read.input, "minutes");
  if (most !== undefined && minutes !== null) return `${name} over ${count(Math.min(Math.max(minutes, 1), most))} min`;
  if (read.name === "our_leader_slots") {
    return `${name} ${isRecord(read.input) && read.input.epoch === "last" ? "last" : "this"} epoch`;
  }
  return name;
}

/** The reads that returned records, as one phrase, each named once. */
export function readsPhrase(reads: readonly Read[]): string {
  const named = reads.filter((read) => read.error === null).map(readLabel);
  return [...new Set(named.filter((label): label is string => label !== null))].join(", ");
}

/** The progress line while reads run: the newest read the page names. */
export function readingLine(reads: readonly Read[]): string {
  const label = [...reads].reverse().map(readLabel).find((held) => held !== null);
  return label ? `Reading ${label}…` : "Asking the hosted model…";
}
