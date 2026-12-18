import { describe, expect, it } from "vitest";
import {
  bundlesValue,
  capacity,
  executionView,
  spanRatio,
  leadingView,
  schedulerView,
  shareOfGroup,
  versionsTitle,
  versionsValue,
} from "./slotDetail";
import type { LeaderTiming, ProducedBlock, SlotCost, SlotWaterfall } from "./types";
import { waterfallRows } from "./waterfall";

function block(over: Partial<ProducedBlock> = {}): ProducedBlock {
  return {
    slot: 443_077_280,
    slot_time_millis: 400,
    blockhash: "hash",
    duration_nanos: 396_000_000,
    transactions: 1_516,
    non_vote_transactions: 851,
    failed_transactions: 94,
    entries: 1_502,
    block_cost: 62_387_500,
    block_cost_limit: 87_500_000,
    account_cost_limit: 35_000_000,
    total_fees: 20_060,
    priority_fees: 12_480,
    tips: null,
    bundles: null,
    versions: null,
    execution: null,
    certificate: null,
    leading: null,
    ...over,
  };
}

function cost(over: Partial<SlotCost> = {}): SlotCost {
  return {
    slot: 443_077_280,
    costliest_account: "94qWNrtmfn42h3ZjUZwWvK1MEo9uVmmrBPd2hpNjYDjb",
    costliest_cost: 7_175_000,
    block_cost: 62_387_500,
    accounts: 3_914,
    contended: 0,
    new_account_data: 11_400,
    in_flight: 0,
    ...over,
  };
}

function slot(over: Partial<SlotWaterfall> = {}): SlotWaterfall {
  return {
    slot: 443_077_280,
    source: "scheduler",
    received: 894,
    not_held: 0,
    check_queue_full: 0,
    unparsable: 0,
    bad_locks: 0,
    compute_budget: 0,
    too_old: 0,
    already_processed: 0,
    fee_payer: 0,
    filtered: 0,
    nonce_conflict: 0,
    buffered: 894,
    queue_full: 0,
    nonce_evicted: 0,
    cleared: 0,
    cleaned: 0,
    scheduled: 856,
    blocked_conflicts: 0,
    blocked_threads: 0,
    finished: 851,
    retried: 0,
    ...over,
  } as SlotWaterfall;
}

describe("how the block's compute limit was spent", () => {
  it("splits the limit into three shares that account for all of it", () => {
    const c = capacity(block(), cost())!;
    expect(c.top + c.rest + c.free).toBeCloseTo(1, 10);
    expect(c.top).toBeCloseTo(7_175_000 / 87_500_000, 10);
    expect(c.rest).toBeCloseTo((62_387_500 - 7_175_000) / 87_500_000, 10);
  });

  it("draws the costliest account against the limit, not against the block", () => {
    // Only the share of the limit can share a bar with the headroom: here 11.5% of the block is
    // 8.2% of the limit.
    const c = capacity(block(), cost())!;
    expect(c.top).toBeLessThan(7_175_000 / 62_387_500);
    expect(c.top).toBeCloseTo(0.082, 3);
  });

  it("gives the whole bar to headroom on an empty block", () => {
    const c = capacity(block({ block_cost: 0 }), undefined)!;
    expect(c).toEqual({ top: 0, rest: 0, free: 1 });
  });

  it("leaves the costliest segment out where no cost was reported", () => {
    const c = capacity(block(), undefined)!;
    expect(c.top).toBe(0);
    expect(c.rest).toBeCloseTo(62_387_500 / 87_500_000, 10);
  });

  it("has nothing to draw where the limit is unknown", () => {
    expect(capacity(block({ block_cost_limit: 0 }), cost())).toBeNull();
  });

  it("never draws past its own track when the two figures disagree", () => {
    // Block cost and the cost tracker's total are captured from different
    // places on the bank, so they can round against each other.
    const c = capacity(block({ block_cost: 99_000_000 }), cost({ costliest_cost: 99_000_000 }))!;
    expect(c.free).toBe(0);
    expect(c.top + c.rest).toBeCloseTo(1, 10);
  });
});

describe("grouping the scheduler's counters", () => {
  it("covers every row the waterfall produces, in exactly one place", () => {
    // The guard on the group lists. A counter added upstream that nobody
    // assigned would otherwise disappear from the drawer without a word.
    for (const source of ["scheduler", "bam"] as const) {
      const rows = waterfallRows(slot({ source }));
      const view = schedulerView(slot({ source }));
      const placed = [
        ...view.chain.map((link) => link.key),
        ...view.groups.flatMap((g) => [...g.rows, ...g.aside].map((r) => r.key)),
      ];
      expect([...placed].sort()).toEqual([...rows.map((r) => r.key)].sort());
    }
  });

  it("puts what was lost at the top of its group, largest first", () => {
    const view = schedulerView(
      slot({ blocked_conflicts: 17, blocked_threads: 71, retried: 7 }),
    );
    const schedule = view.groups.find((g) => g.key === "schedule")!;
    expect(schedule.rows.map((r) => r.count)).toEqual([71, 17, 7]);
    expect(schedule.hits).toBe(3);
    expect(schedule.total).toBe(95);
  });

  it("keeps the quiet counters in pipeline order below the loud ones", () => {
    const view = schedulerView(slot({ already_processed: 6, too_old: 17 }));
    const intake = view.groups.find((g) => g.key === "intake")!;
    expect(intake.rows.slice(0, 2).map((r) => r.key)).toEqual(["too_old", "already_processed"]);
    expect(intake.hits).toBe(2);

    const pipeline = waterfallRows(slot()).map((row) => row.key);
    const quiet = intake.rows.slice(2).map((r) => r.key);
    expect(quiet).toEqual([...quiet].sort((a, b) => pipeline.indexOf(a) - pipeline.indexOf(b)));
    expect(quiet).not.toHaveLength(0);
  });

  it("holds the batch-counted rows apart from the transaction totals", () => {
    const view = schedulerView(slot({ source: "bam", not_held: 4, too_old: 17 }));
    const intake = view.groups.find((g) => g.key === "intake")!;
    expect(intake.aside.map((r) => r.key)).toEqual(["not_held"]);
    expect(intake.rows.map((r) => r.key)).not.toContain("not_held");
    expect(intake.total).toBe(17);
  });

  it("counts that row as an ordinary loss on a stock validator", () => {
    // The same counter holds something else entirely there: traffic forwarded
    // on rather than batches that arrived too late.
    const view = schedulerView(slot({ not_held: 9 }));
    const intake = view.groups.find((g) => g.key === "intake")!;
    expect(intake.aside).toHaveLength(0);
    expect(intake.total).toBe(9);
  });
});

describe("what the strip says", () => {
  it("names the first link for its unit where the unit changes", () => {
    expect(schedulerView(slot()).chain[0].label).toBe("received");
    expect(schedulerView(slot({ source: "bam" })).chain[0].label).toBe("batches");
  });

  it("works completion against the first figure counted in transactions", () => {
    const view = schedulerView(slot({ source: "bam", received: 377, buffered: 900, finished: 855 }));
    expect(view.completion).toBeCloseTo(855 / 900, 10);
  });

  it("caps completion, since a slot can finish more than arrived in it", () => {
    expect(schedulerView(slot({ received: 100, finished: 140 })).completion).toBe(1);
  });

  it("has no completion to report where nothing arrived", () => {
    expect(schedulerView(slot({ received: 0, buffered: 0, finished: 0 })).completion).toBeNull();
  });

  it("names the worst counter across all the groups", () => {
    const view = schedulerView(slot({ too_old: 17, blocked_threads: 71, cleared: 3 }));
    expect(view.worst?.key).toBe("blocked_threads");
    expect(view.lost).toBe(91);
    expect(view.nonZero).toBe(3);
  });

  it("names none on a slot that lost nothing", () => {
    const view = schedulerView(slot());
    expect(view.worst).toBeNull();
    expect(view.lost).toBe(0);
    expect(view.nonZero).toBe(0);
    expect(view.counters).toBeGreaterThan(0);
  });
});

describe("a counter's share of its group", () => {
  it("is measured against the group rather than against everything lost", () => {
    const view = schedulerView(slot({ blocked_threads: 71, blocked_conflicts: 17, retried: 7 }));
    const schedule = view.groups.find((g) => g.key === "schedule")!;
    expect(shareOfGroup(schedule, schedule.rows[0])).toBeCloseTo(71 / 95, 10);
  });

  it("is nought in a group that lost nothing, rather than a division by it", () => {
    const view = schedulerView(slot());
    const buffer = view.groups.find((g) => g.key === "buffer")!;
    expect(shareOfGroup(buffer, buffer.rows[0])).toBe(0);
  });
});

describe("executionView", () => {
  const workers = {
    cost_model: 2_100,
    load_execute: 512_000,
    freeze_lock: 300,
    record: 38_000,
    commit: 71_000,
    send_votes: 7_400,
  };
  const votes = { ...workers, cost_model: 0, load_execute: 9_100, record: 3_900, commit: 5_200 };

  it("stacks the workers' stages and the vote worker as one segment", () => {
    const view = executionView({
      non_vote: workers,
      workers: 4,
      longest_batch: 14_800,
      votes,
      window_millis: 402,
    });
    expect(view.total).toBe(656_700);
    expect(view.segments.map((s) => s.key)).toEqual([
      "load",
      "commit",
      "record",
      "send",
      "fixed",
      "votes",
    ]);
    expect(view.segments[4].micros).toBe(2_400);
    expect(view.segments[0].share).toBeCloseTo(512_000 / 656_700, 6);
    expect(view.perSlot).toBeCloseTo(656_700 / 402_000, 6);
    expect(view.perWorker).toBe(157_700);
  });

  it("leaves the vote worker out where it reports nought, as under alpenglow", () => {
    const idle = { ...workers, cost_model: 0, load_execute: 0, record: 0, commit: 0, send_votes: 0, freeze_lock: 0 };
    const view = executionView({
      non_vote: workers,
      workers: 4,
      longest_batch: 14_800,
      votes: idle,
      window_millis: 402,
    });
    expect(view.segments.some((s) => s.key === "votes")).toBe(false);
    expect(view.segments.find((s) => s.key === "send")?.label).toBe("after commit");
  });

  it("puts the ratio beside its ceiling, and alone where no worker reported", () => {
    expect(spanRatio(0.918, 8)).toBe("0.92× of 8");
    expect(spanRatio(0.918, 0)).toBe("0.92×");
    expect(spanRatio(null, 8)).toBe("—");
  });

  it("has no vote segment and no ratios where nothing reported them", () => {
    const view = executionView({
      non_vote: workers,
      workers: 0,
      longest_batch: 0,
      votes: null,
      window_millis: 0,
    });
    expect(view.segments.some((s) => s.key === "votes")).toBe(false);
    expect(view.perSlot).toBeNull();
    expect(view.perWorker).toBeNull();
  });

  it("gives every segment a nought share of an empty slot", () => {
    const empty = {
      cost_model: 0,
      load_execute: 0,
      freeze_lock: 0,
      record: 0,
      commit: 0,
      send_votes: 0,
    };
    const view = executionView({
      non_vote: empty,
      workers: 1,
      longest_batch: 0,
      votes: null,
      window_millis: 400,
    });
    expect(view.total).toBe(0);
    expect(view.segments.every((s) => s.share === 0)).toBe(true);
  });
});

describe("leadingView", () => {
  const timing = (over: Partial<LeaderTiming> = {}): LeaderTiming => ({
    start_micros: 46_000,
    parent_wait_micros: null,
    open_millis: 400,
    broadcast_micros: 411_000,
    shredding_micros: 9_800,
    scheduler_receive_micros: 142_000,
    scheduler_schedule_micros: 31_000,
    fast_handover: false,
    parent_switched: false,
    ...over,
  });

  it("lays the start and the open bank end to end", () => {
    const view = leadingView(4_000, timing())!;
    expect(view.segments.map((segment) => [segment.label, segment.micros])).toEqual([
      ["getting started", 46_000],
      ["building", 400_000],
    ]);
    expect(view.total).toBe(446_000);
    expect(view.fromStart).toBe(true);
    expect(view.slow).toEqual({ micros: 46_000, label: "getting started" });
    expect(view.place).toBe("slot 1 of 4 in the turn");
  });

  it("splits the start into the wait for the parent and the rest where 4.4 reports both", () => {
    const view = leadingView(4_000, timing({ start_micros: 46_000, parent_wait_micros: 41_800 }))!;
    expect(view.segments.map((segment) => [segment.label, segment.micros])).toEqual([
      ["waiting for the parent", 41_800],
      ["opening the bank", 4_200],
      ["building", 400_000],
    ]);
    expect(view.total).toBe(446_000);
    expect(view.slow).toEqual({ micros: 41_800, label: "waiting for the parent" });
    // A slow start that was not the wait is called out as a whole.
    expect(leadingView(1, timing({ start_micros: 46_000, parent_wait_micros: 1_000 }))!.slow).toEqual({
      micros: 46_000,
      label: "getting started",
    });
  });

  it("starts at the open bank under tower, which has no start report", () => {
    const view = leadingView(4_003, timing({ start_micros: null, fast_handover: true, parent_switched: true }))!;
    expect(view.segments.map((segment) => segment.key)).toEqual(["load"]);
    expect(view.fromStart).toBe(false);
    expect(view.slow).toBeNull();
    expect(view.place).toBe("slot 4 of 4 in the turn, fast handover, parent switched");
  });

  it("marks only a start long against the open bank, and has nothing to show before a report", () => {
    expect(leadingView(1, timing({ start_micros: 2_000 }))!.slow).toBeNull();
    expect(
      leadingView(1, timing({ start_micros: null, open_millis: null, broadcast_micros: 411_000 })),
    ).toBeNull();
  });
});

describe("versionsValue", () => {
  it("gives each version its share, legacy first", () => {
    expect(versionsValue({ legacy: 312, v0: 41, v1: 0, v2: 0 })).toBe("88%, 12%, 0%, 0%");
    expect(versionsValue({ legacy: 0, v0: 0, v1: 5, v2: 5 })).toBe("0%, 0%, 50%, 50%");
  });

  it("has no share to give for an empty block", () => {
    expect(versionsValue({ legacy: 0, v0: 0, v1: 0, v2: 0 })).toBe("—");
  });

  it("reads v2 as none in feed recorded before it existed", () => {
    expect(versionsValue({ legacy: 3, v0: 1, v1: 0 })).toBe("75%, 25%, 0%, 0%");
    expect(versionsTitle({ legacy: 3, v0: 1, v1: 0 })).toBe(
      "3 legacy, 1 v0, 0 v1, 0 v2 of 4 transactions.",
    );
  });

  it("puts the counts on the hover", () => {
    expect(versionsTitle({ legacy: 1312, v0: 41, v1: 0, v2: 7 })).toBe(
      "1,312 legacy, 41 v0, 0 v1, 7 v2 of 1,360 transactions.",
    );
  });
});

describe("bundlesValue", () => {
  it("names the executed count, and the sanitised count only where some were not", () => {
    expect(bundlesValue({ sanitized: 17, executed: 14 })).toBe("14 of 17");
    expect(bundlesValue({ sanitized: 14, executed: 14 })).toBe("14");
    expect(bundlesValue({ sanitized: 0, executed: 0 })).toBe("0");
  });
});
