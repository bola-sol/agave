import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
});

afterEach(() => {
  vi.useRealTimers();
});
import merge from "../../src/rewind_merge.json";
import { Archive, type BlockReply, type JumpReply } from "./archive";
import { recording, slotsBlock, value } from "./archive.fixture";
import { Ring } from "./ring";
import { Store } from "./store";
import type { Envelope } from "./types";

const newest = (store: Store) => store.getSlots().at(-1)?.slot;

/** As a validator that cannot answer one, which leaves the page to fetch a block at a time. */
const noJump = () => Promise.resolve(null);

describe("archive", () => {
  it("replays a recorded segment as the live feed would have been held", async () => {
    const blocks = [
      { keyframe: true, first: 1_000, last: 1_000, records: [[1_000, value("cluster", "testnet")]] } as BlockReply,
      slotsBlock(1_000, 10, 20),
      slotsBlock(21_000, 30, 20),
    ];
    const archive = new Archive(recording([{ start: 1_000, blocks }]), () => 0);
    await archive.refresh();
    expect(await archive.ensure(40_000)).toBe(true);

    const live = new Store();
    const ring = new Ring(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY);
    for (const block of blocks) {
      for (const [at, envelope] of block.records) {
        ring.record(envelope, at, 0, live);
        live.apply(envelope, at);
      }
    }
    for (const at of [1_000, 9_500, 21_000, 33_000, 40_000]) {
      const fromArchive = new Store();
      const fromLive = new Store();
      archive.ringAt(at)?.stateAt(at, fromArchive);
      ring.stateAt(at, fromLive);
      expect(fromArchive.getSlots()).toEqual(fromLive.getSlots());
      expect(fromArchive.get("summary", "cluster")).toBe("testnet");
    }
  });

  it("loads only as far as asked, a block at a time", async () => {
    const requests = recording([{ start: 0, blocks: [slotsBlock(0, 0, 10), slotsBlock(10_000, 10, 10), slotsBlock(20_000, 20, 10)] }], { jumps: false });
    const archive = new Archive(requests, () => 0);
    await archive.refresh();
    expect(archive.ringAt(5_000)).toBeNull();
    await archive.ensure(12_000);
    expect(requests.reads).toEqual(["0:0", "0:1"]);
    expect(archive.ringAt(12_000)).not.toBeNull();
    expect(archive.ringAt(25_000)).toBeNull();
  });

  /** Eight blocks of ten slots, a slot a second. */
  const eight = () => Array.from({ length: 8 }, (_, i) => slotsBlock(i * 10_000, i * 10, 10));

  it("jumps to a moment with two requests, showing it as a block at a time would", async () => {
    const requests = recording([{ start: 0, blocks: eight() }]);
    const jumped = new Archive(requests, () => 0);
    const stepped = new Archive(recording([{ start: 0, blocks: eight() }], { jumps: false }), () => 0);
    await Promise.all([jumped.refresh(), stepped.refresh()]);
    expect(await jumped.ensure(65_500)).toBe(true);
    await stepped.ensure(65_500);
    expect(requests.reads).toEqual(["0:head@65500", "0:tail@65500"]);
    for (const at of [30_000, 44_000, 65_500]) {
      const [here, there] = [new Store(), new Store()];
      jumped.ringAt(at)?.stateAt(at, here);
      stepped.ringAt(at)?.stateAt(at, there);
      expect(here.getSlots()).toEqual(there.getSlots());
      expect(newest(here)).toBe(Math.floor(at / 1_000));
    }
    // Before the blocks sent whole there is nothing to step back to.
    expect(jumped.ringAt(29_999)).toBeNull();
  });

  it("goes on a block at a time from a jump, and jumps again to what is far off or earlier", async () => {
    const requests = recording([{ start: 0, blocks: [...eight(), ...eight().map((_, i) => slotsBlock((8 + i) * 10_000, (8 + i) * 10, 10))] }]);
    const archive = new Archive(requests, () => 0);
    await archive.refresh();
    await archive.ensure(45_000);
    await archive.ensure(52_000);
    expect(requests.reads.splice(0)).toEqual(["0:head@45000", "0:tail@45000", "0:5"]);
    await archive.ensure(35_000);
    expect(requests.reads.splice(0)).toEqual([]);
    await archive.ensure(150_000);
    expect(requests.reads.splice(0)).toEqual(["0:head@150000", "0:tail@150000"]);
    await archive.ensure(5_000);
    expect(requests.reads.splice(0)).toEqual(["0:head@5000", "0:tail@5000"]);
    expect(archive.ringAt(5_000)).not.toBeNull();
  });

  it("loads whole from where playback stands, with nothing left out on the way", async () => {
    const requests = recording([
      { start: 0, blocks: eight() },
      { start: 80_000, blocks: [slotsBlock(80_000, 80, 10), slotsBlock(90_000, 90, 10)] },
    ]);
    const archive = new Archive(requests, () => 0);
    await archive.refresh();
    await archive.ensure(75_000);
    requests.reads.splice(0);
    await archive.ensure(95_000, undefined, 75_000);
    expect(requests.reads).toEqual(["80000:0", "80000:1"]);
  });

  it("stops at the next block once the moment is no longer wanted", async () => {
    const requests = recording([{ start: 0, blocks: eight() }], { jumps: false });
    const archive = new Archive(requests, () => 0);
    await archive.refresh();
    expect(await archive.ensure(75_000, () => requests.reads.length < 2)).toBe(false);
    expect(requests.reads).toEqual(["0:0", "0:1"]);
  });

  it("jumps past a segment only just begun, as when playback was about to enter it", async () => {
    const requests = recording([{ start: 0, blocks: eight() }]);
    const archive = new Archive(requests, () => 0);
    await archive.refresh();
    const [, moved] = await Promise.all([archive.ensure(5_000, undefined, 0), archive.ensure(75_000)]);
    expect(moved).toBe(true);
    expect(requests.reads).toEqual(["0:0", "0:head@75000", "0:tail@75000"]);
  });

  it("asks once for a moment asked for twice", async () => {
    const requests = recording([{ start: 0, blocks: eight() }]);
    const archive = new Archive(requests, () => 0);
    await archive.refresh();
    expect(await Promise.all([archive.ensure(75_000), archive.ensure(75_000)])).toEqual([true, true]);
    expect(requests.reads).toEqual(["0:head@75000", "0:tail@75000"]);
  });

  it("asks only for the last of several moves made during a jump", async () => {
    const requests = recording([{ start: 0, blocks: eight() }]);
    const archive = new Archive(requests, () => 0);
    await archive.refresh();
    let last = 0;
    const move = (at: number) => {
      last = at;
      return archive.ensure(at, () => last === at);
    };
    expect(await Promise.all([move(75_000), move(35_000), move(25_000), move(5_000)])).toEqual([false, false, false, true]);
    expect(requests.reads).toEqual(["0:head@75000", "0:tail@75000", "0:head@5000", "0:tail@5000"]);
    expect(archive.ringAt(5_000)).not.toBeNull();
  });

  it("fetches a block at a time when the two answers do not fit or one is refused", async () => {
    for (const refused of [{ blocks: [0, 2], first: 0, last: 0, records: [] }, { error: "unknown" }]) {
      const requests = recording([{ start: 0, blocks: eight() }]);
      const archive = new Archive(
        { ...requests, jump: (segment, at, part) => (part === "head" ? Promise.resolve(refused as unknown as JumpReply) : requests.jump(segment, at, part)) },
        () => 0,
      );
      await archive.refresh();
      expect(await archive.ensure(45_000)).toBe(true);
      expect(requests.reads.slice(1)).toEqual(["0:0", "0:1", "0:2", "0:3", "0:4"]);
    }
  });

  it("fetches a block at a time for a while after a jump failed on the connection, keeping what it has", async () => {
    const requests = recording([{ start: 0, blocks: eight() }]);
    let fail = true;
    const archive = new Archive(
      { ...requests, jump: (segment, at, part) => (fail ? Promise.reject(new Error("connection lost")) : requests.jump(segment, at, part)) },
      () => 0,
    );
    await archive.refresh();
    expect(await archive.ensure(25_000)).toBe(false);
    fail = false;
    expect(archive.canFetch()).toBe(false);
    vi.setSystemTime(Date.now() + 2_000);
    expect(await archive.ensure(5_000)).toBe(true);
    expect(await archive.ensure(75_000)).toBe(true);
    expect(requests.reads.splice(0)).toEqual(["0:0", "0:1", "0:2", "0:3", "0:4", "0:5", "0:6", "0:7"]);
    await archive.ensure(15_000);
    expect(requests.reads).toEqual([]);
  });

  it("jumps again once that while is over", async () => {
    const requests = recording([{ start: 0, blocks: eight() }]);
    let fail = true;
    const archive = new Archive(
      { ...requests, jump: (segment, at, part) => (fail ? Promise.reject(new Error("connection lost")) : requests.jump(segment, at, part)) },
      () => 0,
    );
    await archive.refresh();
    await archive.ensure(45_000);
    fail = false;
    vi.setSystemTime(Date.now() + 5 * 60_000);
    expect(await archive.ensure(45_000)).toBe(true);
    expect(requests.reads).toEqual(["0:head@45000", "0:tail@45000"]);
  });

  it("holds the same after only the lines the validator keeps as after all of them", () => {
    const lines = merge.lines as [number, string, string, unknown][];
    const [all, kept] = [new Store(), new Store()];
    lines.forEach(([at, topic, key, value], index) => {
      const envelope = { topic, key, value } as Envelope;
      all.apply(envelope, at);
      if (merge.kept.includes(index)) kept.apply(envelope, at);
    });
    expect(kept.getSlots()).toEqual(all.getSlots());
    // Every field a view takes from another store, the order values arrived in aside.
    const held = (store: Store) => {
      const { values, slots, tps, network, threads, clockOffsets, clockOffset, quickestOffset, feedLag } = store as unknown as Record<string, unknown>;
      return { values, slots, tps, network, threads, clockOffsets, clockOffset, quickestOffset, feedLag };
    };
    expect(held(kept)).toEqual(held(all));
  });

  it("moves recorded times by the clock offset", async () => {
    const archive = new Archive(recording([{ start: 0, blocks: [slotsBlock(0, 0, 10)] }]), () => 500);
    await archive.refresh();
    expect(archive.start()).toBe(500);
    expect(await archive.ensure(9_500)).toBe(true);
    const view = new Store();
    archive.ringAt(5_400)?.stateAt(5_400, view);
    expect(newest(view)).toBe(4);
    archive.ringAt(5_500)?.stateAt(5_500, view);
    expect(newest(view)).toBe(5);
  });

  it("finds the gaps between segments and snaps a moment in one to what follows", async () => {
    const archive = new Archive(
      recording([
        { start: 0, blocks: [slotsBlock(0, 0, 10)] },
        { start: 9_500, blocks: [slotsBlock(9_500, 10, 10)] },
        { start: 60_000, blocks: [slotsBlock(60_000, 100, 10)] },
      ]),
      () => 0,
    );
    await archive.refresh();
    expect(archive.gaps()).toEqual([[18_500, 60_000]]);
    expect(archive.snap(30_000)).toBe(60_000);
    expect(archive.snap(5_000)).toBe(5_000);
    expect(archive.segmentAt(30_000)).toBeNull();
  });

  it("keeps two segments loaded and drops the least recently used", async () => {
    const requests = recording([0, 100_000, 200_000].map((start) => ({ start, blocks: [slotsBlock(start, start / 1_000, 5)] })));
    const archive = new Archive(requests, () => 0);
    await archive.refresh();
    await archive.ensure(1_000);
    await archive.ensure(101_000);
    expect(archive.ringAt(1_000)).not.toBeNull();
    await archive.ensure(201_000);
    expect(archive.ringAt(101_000)).toBeNull();
    expect(archive.ringAt(1_000)).not.toBeNull();
    expect(archive.ringAt(201_000)).not.toBeNull();
  });

  it("ends a segment at a refused block and fetches nothing more of it", async () => {
    const requests = recording([{ start: 0, blocks: [slotsBlock(0, 0, 5)] }]);
    const archive = new Archive(
      { range: () => Promise.resolve({ enabled: true, segments: [[0, 9_000, 2]] }), read: requests.read, jump: noJump },
      () => 0,
    );
    await archive.refresh();
    expect(await archive.ensure(8_000)).toBe(true);
    expect(await archive.ensure(8_000)).toBe(true);
    expect(requests.reads).toEqual(["0:0", "0:1"]);
    const view = new Store();
    archive.ringAt(8_000)?.stateAt(8_000, view);
    expect(newest(view)).toBe(4);
  });

  it("asks again for a block whose fetch failed on the connection, after a pause", async () => {
    const requests = recording([{ start: 0, blocks: [slotsBlock(0, 0, 10)] }]);
    let fail = true;
    const archive = new Archive(
      {
        range: requests.range,
        jump: noJump,
        read: (segment, block) => (fail ? Promise.reject(new Error("connection lost")) : requests.read(segment, block)),
      },
      () => 0,
    );
    await archive.refresh();
    expect(await archive.ensure(5_000)).toBe(false);
    fail = false;
    // Not straight away, so a dropped connection is not asked in a loop.
    expect(archive.canFetch()).toBe(false);
    expect(await archive.ensure(5_000)).toBe(false);
    vi.setSystemTime(Date.now() + 2_000);
    expect(await archive.ensure(5_000)).toBe(true);
    expect(archive.ringAt(5_000)).not.toBeNull();
  });

  it("drops a segment whose first block is gone, as one deleted when it aged out", async () => {
    const archive = new Archive(
      {
        range: () => Promise.resolve({ enabled: true, segments: [[0, 9_000, 1], [10_000, 19_000, 1]] }),
        jump: noJump,
        read: (segment) => Promise.resolve(segment === 0 ? null : slotsBlock(10_000, 10, 10)),
      },
      () => 0,
    );
    await archive.refresh();
    expect(await archive.ensure(5_000)).toBe(false);
    expect(archive.start()).toBe(10_000);
    expect(archive.snap(5_000)).toBe(10_000);
  });

  it("is off when the validator records nothing", async () => {
    const archive = new Archive({ range: () => Promise.resolve({ enabled: false }), read: () => Promise.resolve(null), jump: noJump }, () => 0);
    await archive.refresh();
    expect(archive.isEnabled()).toBe(false);
    expect(archive.start()).toBeNull();
  });
});
