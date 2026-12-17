import { describe, expect, it } from "vitest";
import { agoLabel, blocksUntil, snapshotLine, snapshotWriting, snapshotWritten } from "./snapshot";
import type { Snapshots } from "./types";

const both: Snapshots = {
  full: { slot: 441_600_000, written_millis: 1_000_000 },
  incremental: { slot: 441_685_500, written_millis: 9_960_000 },
  full_interval: 25_000,
  incremental_interval: 100,
  writing: null,
  last_written: null,
};

describe("snapshotWriting", () => {
  it("names the slot being staged and how long it has run", () => {
    const line = snapshotWriting(
      { ...both, writing: { slot: 441_700_000, since_millis: 9_958_000 } },
      10_000_000,
    );
    expect(line).toBe("writing snapshot 441,700,000, 42s so far");
  });

  it("leaves the elapsed clause out before the validator's clock arrives", () => {
    const line = snapshotWriting({ ...both, writing: { slot: 441_700_000, since_millis: 1 } }, undefined);
    expect(line).toBe("writing snapshot 441,700,000");
  });

  it("is nothing where no archive is being staged", () => {
    expect(snapshotWriting(both, 10_000_000)).toBeNull();
    expect(snapshotWriting(undefined, 10_000_000)).toBeNull();
  });
});

describe("snapshotWritten", () => {
  it("says what the last write took and what replay lost to it", () => {
    expect(snapshotWritten({ slot: 441_600_000, took_millis: 188_000, fell_behind_slots: 210 })).toBe(
      "last snapshot 441,600,000 took 3m 8s, replay fell 210 behind the cluster",
    );
  });

  it("drops the clause where replay kept up", () => {
    expect(snapshotWritten({ slot: 441_600_000, took_millis: 188_000, fell_behind_slots: 0 })).toBe(
      "last snapshot 441,600,000 took 3m 8s",
    );
  });
});

describe("agoLabel", () => {
  it("uses the largest unit that fits, rounded down", () => {
    expect(agoLabel(40_500)).toBe("40s ago");
    expect(agoLabel(16 * 60_000 + 40_000)).toBe("16m ago");
    expect(agoLabel(2 * 3_600_000 + 5 * 60_000)).toBe("2h ago");
    expect(agoLabel(3 * 86_400_000 + 7 * 3_600_000)).toBe("3d ago");
  });

  it("changes unit exactly at the boundary", () => {
    expect(agoLabel(59_999)).toBe("59s ago");
    expect(agoLabel(60_000)).toBe("1m ago");
    expect(agoLabel(3_600_000)).toBe("1h ago");
    expect(agoLabel(86_400_000)).toBe("1d ago");
  });
});

describe("blocksUntil", () => {
  it("counts to the next multiple above the height", () => {
    expect(blocksUntil(393_444_647, 100)).toBe(53);
    expect(blocksUntil(393_444_647, 25_000)).toBe(5_353);
  });

  it("names the one after when the height is on a multiple", () => {
    expect(blocksUntil(1_000, 100)).toBe(100);
  });
});

describe("snapshotLine", () => {
  it("leads with the incremental, then its age, then the full it sits on", () => {
    const line = snapshotLine(both, 10_000_000, 393_444_647, 400);
    expect(line?.detail).toBe("441,685,500 · 40s ago · full 441,600,000");
  });

  it("names when the next of each kind is due, on the hover", () => {
    const landed = { ...both, incremental: { slot: 441_685_500, written_millis: 9_990_000 } };
    const line = snapshotLine(landed, 10_000_000, 393_444_647, 400);
    expect(line?.title).toBe("Next incremental in about 21s, next full in about 35m 41s.");
  });

  it("says a snapshot is being written in place of when the next is due", () => {
    const writing = { ...both, writing: { slot: 441_700_000, since_millis: 9_958_000 } };
    expect(snapshotLine(writing, 10_000_000, 393_444_647, 400)).toEqual({
      detail: "441,685,500 · 40s ago · full 441,600,000",
      title: "Writing snapshot 441,700,000, 42s so far.",
    });
  });

  it("says the next is being prepared from when it is due until its archive lands", () => {
    const hover = (writtenMillis: number, height: number): string | undefined =>
      snapshotLine(
        { ...both, incremental_interval: 2_500, incremental: { slot: 1, written_millis: writtenMillis } },
        10_000_000,
        height,
        400,
      )?.title;
    expect(hover(9_000_000, 12_499)).toMatch(/^Next incremental in about/);
    expect(hover(9_000_000, 12_500)).toBe("Preparing the next snapshot.");
    expect(hover(9_000_000, 12_520)).toBe("Preparing the next snapshot.");
    expect(hover(9_999_000, 12_520)).toMatch(/^Next incremental in about/);
  });

  it("does not go back to preparing where the slot estimate runs long", () => {
    const landed = { ...both, incremental_interval: 2_500, incremental: { slot: 1, written_millis: 9_905_000 } };
    expect(snapshotLine(landed, 10_000_000, 12_750, 400)?.title).toMatch(/^Next incremental in about/);
  });

  it("counts down again where a due snapshot never came", () => {
    const skipped = { ...both, incremental_interval: 2_500, incremental: { slot: 1, written_millis: 9_000_000 } };
    expect(snapshotLine(skipped, 10_000_000, 12_799, 400)?.title).toBe("Preparing the next snapshot.");
    expect(snapshotLine(skipped, 10_000_000, 12_800, 400)?.title).toMatch(/^Next incremental in about/);
  });

  it("falls back to the full alone where there is no incremental", () => {
    const line = snapshotLine({ ...both, incremental: null, incremental_interval: null }, 2_000_000, 393_444_647, 400);
    expect(line?.detail).toBe("441,600,000 · 16m ago");
    expect(line?.title).toBe("Next full in about 35m 41s.");
  });

  it("leaves the age out where the file could not be read", () => {
    const unread = { ...both, incremental: { slot: 441_685_500, written_millis: null } };
    expect(snapshotLine(unread, 10_000_000, undefined, undefined)?.detail).toBe(
      "441,685,500 · full 441,600,000",
    );
  });

  it("has no hover before the block height or the slot rate is known", () => {
    expect(snapshotLine(both, 10_000_000, undefined, 400)?.title).toBeUndefined();
  });

  it("is nothing where no archive is on disk", () => {
    expect(snapshotLine({ ...both, full: null, incremental: null }, 1, 1, 1)).toBeNull();
  });
});
