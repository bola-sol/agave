/** A fake recording for the archive and rewind tests. */

import type { ArchiveRequests, BlockReply, JumpReply } from "./archive";
import type { Envelope, SlotEntry } from "./types";

export function slot(number: number): Envelope {
  const entry: SlotEntry = {
    slot: number,
    level: "completed",
    block: null,
    duration_nanos: null,
    time_millis: null,
    shreds: null,
    replayed_millis: null,
    reward: null,
    left_out: null,
    mine: false,
  };
  return { topic: "slot", key: "update", value: entry } as Envelope;
}

export const value = (key: string, held: unknown): Envelope => ({ topic: "summary", key, value: held }) as Envelope;

/** Blocks before the one jumped to that come whole, as `WHOLE_BEFORE` in `rewind_log.rs`. */
const WHOLE_BEFORE = 3;

/** A recording on the validator: each segment its blocks, served as `rewind.range`, `rewind.read` and
 *  `rewind.jump`, whose heads come unmerged. Without `jumps`, a jump is not answered. */
export function recording(segments: { start: number; blocks: BlockReply[] }[], { jumps = true } = {}): ArchiveRequests & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    range: () =>
      Promise.resolve({
        enabled: true,
        segments: segments.map(({ start, blocks }) => [start, blocks.at(-1)?.last ?? start, blocks.length]),
      }),
    read: (segment, block) => {
      reads.push(`${segment}:${block}`);
      return Promise.resolve(segments.find((held) => held.start === segment)?.blocks[block] ?? null);
    },
    jump: (segment, at, part) => {
      if (!jumps) return Promise.resolve(null);
      reads.push(`${segment}:${part}@${at}`);
      const blocks = segments.find((held) => held.start === segment)?.blocks ?? [];
      const until = blocks.filter(({ first }) => first <= at).length;
      if (until === 0) return Promise.resolve(null);
      const whole = Math.max(0, until - 1 - WHOLE_BEFORE);
      const [from, to] = part === "head" ? [0, whole] : [whole, until];
      const sent = blocks.slice(from, to);
      const reply: JumpReply = {
        blocks: [from, to],
        first: sent[0]?.first ?? segment,
        last: sent.at(-1)?.last ?? segment,
        records: sent.flatMap(({ records }) => records),
      };
      return Promise.resolve(reply);
    },
  };
}

/** A block of one slot a second from `from`, at `start` + i seconds. */
export function slotsBlock(start: number, from: number, count: number, keyframe = false): BlockReply {
  const records: [number, Envelope][] = [];
  for (let i = 0; i < count; i += 1) records.push([start + i * 1_000, slot(from + i)]);
  return { keyframe, first: start, last: start + (count - 1) * 1_000, records };
}
