
import { count, duration } from "./format";
import type { SnapshotArchive, Snapshots, SnapshotWritten } from "./types";

/** A due snapshot with no archive this long after is taken as skipped. */
const PREPARING_MILLIS = 120_000;

export interface SnapshotLine {
  detail: string;
  title: string | undefined;
}

export function agoLabel(millis: number): string {
  const seconds = Math.floor(millis / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** Where the validator takes the next one. */
export function blocksUntil(height: number, interval: number): number {
  return interval - (height % interval);
}

/** Ages are read against the validator's clock, which arrives every second. */
export function snapshotLine(
  snapshots: Snapshots,
  nowMillis: number | undefined,
  blockHeight: number | undefined,
  slotMillis: number | undefined,
): SnapshotLine | null {
  const newest = snapshots.incremental ?? snapshots.full;
  if (!newest) return null;
  const parts = [count(newest.slot)];
  if (nowMillis !== undefined && newest.written_millis !== null) {
    parts.push(agoLabel(Math.max(0, nowMillis - newest.written_millis)));
  }
  if (snapshots.incremental && snapshots.full) parts.push(`full ${count(snapshots.full.slot)}`);
  const writing = snapshotWriting(snapshots, nowMillis);
  let title: string | undefined;
  if (writing !== null) title = sentence(writing);
  else if (preparing(snapshots, newest, nowMillis, blockHeight, slotMillis)) title = "Preparing the next snapshot.";
  else title = nextDue(snapshots, blockHeight, slotMillis);
  return { detail: parts.join(" · "), title };
}

/** The validator roots, flushes and cleans for several seconds before it stages a file. */
function preparing(
  snapshots: Snapshots,
  newest: SnapshotArchive,
  nowMillis: number | undefined,
  blockHeight: number | undefined,
  slotMillis: number | undefined,
): boolean {
  if (nowMillis === undefined || blockHeight === undefined || slotMillis === undefined) return false;
  const interval = snapshots.incremental_interval ?? snapshots.full_interval;
  if (interval === null || newest.written_millis === null) return false;
  const sinceDue = (blockHeight % interval) * slotMillis;
  // The archive before the one due is an interval old; half of one absorbs the estimate's error.
  const landed = nowMillis - newest.written_millis < sinceDue + (interval * slotMillis) / 2;
  return sinceDue < PREPARING_MILLIS && !landed;
}

function sentence(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

function nextDue(
  snapshots: Snapshots,
  blockHeight: number | undefined,
  slotMillis: number | undefined,
): string | undefined {
  if (blockHeight === undefined || slotMillis === undefined) return undefined;
  const due = (kind: string, interval: number | null): string | null =>
    interval === null
      ? null
      : `next ${kind} in about ${duration(blocksUntil(blockHeight, interval) * slotMillis, 2)}`;
  const clauses = [due("incremental", snapshots.incremental_interval), due("full", snapshots.full_interval)]
    .filter((clause): clause is string => clause !== null);
  if (clauses.length === 0) return undefined;
  return sentence(clauses.join(", "));
}

export function snapshotWriting(
  snapshots: Snapshots | null | undefined,
  nowMillis: number | undefined,
): string | null {
  const writing = snapshots?.writing;
  if (!writing) return null;
  const soFar =
    nowMillis === undefined ? "" : `, ${duration(Math.max(0, nowMillis - writing.since_millis), 2)} so far`;
  return `writing snapshot ${count(writing.slot)}${soFar}`;
}

export function snapshotWritten(written: SnapshotWritten): string {
  const behind =
    written.fell_behind_slots > 0
      ? `, replay fell ${count(written.fell_behind_slots)} behind the cluster`
      : "";
  return `last snapshot ${count(written.slot)} took ${duration(written.took_millis, 2)}${behind}`;
}
