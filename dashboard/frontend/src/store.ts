/** Everything the websocket has told us. Notifications are coalesced to at
 *  most one per `RENDER_INTERVAL_MS`, on an animation frame. */

import type { BlockReply, JumpPart, JumpReply, RangeReply } from "./archive";
import { leaderAt, NO_LEADER, type LeaderRef } from "./schedule";
import type { SlotRange } from "./slotHistory";
import type { ServerCondition } from "./scheduleConditions";
import type { Only, SlowCutOffs } from "./scheduleFilters";
import type {
  ClusterCharts,
  Displays,
  EpochInfo,
  Envelope,
  FiguresPage,
  GossipPeers,
  HostRange,
  LeaderFigures,
  LeaderPath,
  LeaderRow,
  MissList,
  NetworkSample,
  Peer,
  ProducedBlock,
  ProducedDetail,
  FutureReply,
  ScheduleSummary,
  Published,
  SlotChart,
  SlotCost,
  SlotEntry,
  SkippedWindow,
  SlotWaterfall,
  ThreadsSample,
  TpsSample,
  WrittenList,
} from "./types";

/** What both history scans take: the schedule's filters, a range, and where to start. */
export interface ScanParams {
  query: string;
  ours: boolean;
  before: number;
  only: readonly Only[];
  where: readonly ServerCondition[];
  from_slot: number | null;
  to_slot: number | null;
  from_millis: number | null;
  to_millis: number | null;
  slow: SlowCutOffs | null;
}

/** Each request the server answers, as `topic.key`, with its parameters and reply. */
export interface Requests {
  "slot.range": { params: { first_slot: number; count: number }; reply: SlotRange };
  "slot.chart": {
    params: { series: readonly string[]; before: number; from: number; to: number; points: number; top: number; identity?: string; each?: number };
    reply: SlotChart | null;
  };
  "host.range": {
    params: { series: readonly string[]; from: number; to: number; points: number };
    reply: HostRange | null;
  };
  "slot.search": {
    params: ScanParams & { forward: boolean; until_millis: number | null };
    reply: { turns: SlotRange[]; next: number | null; slow: SlowCutOffs | null };
  };
  "slot.summary": { params: ScanParams; reply: ScheduleSummary | null };
  "slot.future": { params: ScanParams; reply: FutureReply | null };
  "epoch.query": { params: { epoch: number }; reply: EpochInfo | null };
  "summary.displays": { params: Record<string, never>; reply: Displays };
  "summary.misses": { params: Record<string, never>; reply: MissList };
  "summary.written": { params: Record<string, never>; reply: WrittenList };
  "peers.gossip": { params: Record<string, never>; reply: GossipPeers | null };
  "peers.leaders": { params: Record<string, never>; reply: LeaderRow[] | null };
  "handoff.bin": { params: { from: number | null; to: number | null }; reply: LeaderFigures[] | null };
  "cluster.charts": { params: Record<string, never>; reply: ClusterCharts | null };
  "cluster.path": { params: Record<string, never>; reply: LeaderPath | null };
  "produced.figures": { params: { before?: number }; reply: FiguresPage | null };
  "produced.detail": { params: { first: number; last: number }; reply: ProducedDetail | null };
  "rewind.range": { params: Record<string, never>; reply: RangeReply | null };
  "ask.status": {
    params: Record<string, never>;
    reply: { hosted: boolean; model: string | null; viewer_keys?: boolean } | null;
  };
  "ask.tool": { params: { name: string; input: unknown }; reply: { result?: unknown; error?: string } | null };
  "rewind.read": { params: { segment: number; block: number }; reply: BlockReply | null };
  "rewind.jump": { params: { segment: number; at: number; part: JumpPart }; reply: JumpReply | null };
}

/** Slots kept for the strip and the schedule. Matches the server's overview length. */
const MAX_SLOTS = 512;

/** This validator's own leader slots kept beyond that window, for the
 *  schedule. Matches `OWN_SLOTS_KEPT` on the server. */
const MAX_OWN_SLOTS = 64;

/** Our newest blocks, waterfalls and costs kept live; the slot page asks for the rest. Matches
 *  `PRODUCED_BLOCKS` on the server. */
const MAX_PRODUCED_BLOCKS = 500;

/** TPS samples kept for the chart. */
const MAX_TPS_SAMPLES = 300;
/** Clock readings kept for the offset: a minute, so a clock step ages out. */
const CLOCK_READINGS = 60;

/** Thread samples kept: the minute the host card draws. */
const MAX_THREAD_SAMPLES = 60;

/** The shortest gap between renders, under a slot so each block still draws on its own. A render
 *  every frame starved message handling and left the page seconds behind the feed. */
const RENDER_INTERVAL_MS = 150;

/** Past epochs the validator answers with a schedule for, `EPOCHS_KEPT` less the current one. */
const PAST_EPOCHS = 2;

export type ConnectionState = "connecting" | "open" | "closed";

/** A request sent to the validator and not yet answered. The server answers
 *  every request, so one never settled means the connection went away. */
interface Pending {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

/** `held` with `block` in its slot's place, replacing an older copy, capped at `cap` newest. */
function withBlock<T extends { slot: number }>(held: readonly T[], block: T, cap: number): T[] {
  const next = held.filter((kept) => kept.slot !== block.slot);
  const at = next.findIndex((kept) => kept.slot > block.slot);
  next.splice(at === -1 ? next.length : at, 0, block);
  return next.slice(-cap);
}

/** `held` with `sample` appended where it is newer than the last, capped at
 *  `cap`. The retained history and the live samples overlap by design. */
function appendNewer<T>(held: T[], sample: T, stamp: (sample: T) => number, cap: number): T[] {
  const last = held[held.length - 1];
  return !last || stamp(sample) > stamp(last) ? [...held, sample].slice(-cap) : held;
}

export class Store {
  /** Latest value for each `topic.key`, exactly as published. */
  private values = new Map<string, unknown>();
  private slots = new Map<number, SlotEntry>();
  /** `slots` in order, until they next change. */
  private sorted: readonly SlotEntry[] | null = null;
  private tps: TpsSample[] = [];
  private network: NetworkSample[] = [];
  private threads: ThreadsSample[] = [];
  private connection: ConnectionState = "connecting";
  /** This clock less the validator's, per reading, newest last, and the
   *  smallest of them. */
  private clockOffsets: number[] = [];
  private clockOffset: number | null = null;
  /** The smallest offset this connection has seen, which the lag is measured from. */
  private quickestOffset: number | null = null;
  private feedLag: number | null = null;
  private sender: ((frame: string) => void) | null = null;
  private pending = new Map<number, Pending>();
  private nextRequestId = 1;
  /** The peer list the index below was built from, to know when it is stale. */
  private peers: Peer[] | null = null;
  private peerIndex = new Map<string, Peer>();
  /** Resolved leaders by slot, so lookups return the same object and the
   *  memoised rows hold. Cleared when the epoch or peer table changes. */
  private leaderCache = new Map<number, LeaderRef>();
  /** Us, rebuilt only when one of the three values it is made of changes. */
  private ours: LeaderRef = NO_LEADER;
  /** Names and icons for the whole cluster, empty until `loadDisplays`. */
  private displays = new Map<string, { name: string | null; icon: string | null }>();
  /** Epochs other than the current one, fetched on demand. */
  private epochs = new Map<number, EpochInfo>();
  /** Epochs asked for and not yet answered. */
  private epochsAsked = new Map<number, Promise<void>>();
  /** Bumped whenever a leader could newly resolve, for memos over resolved
   *  leaders. */
  private leaderRevision = 0;
  /** The live store a past view sends requests through and shares fetched tables with. */
  private upstream: Store | null = null;
  /** The past view following this store, told when a fetched table lands. */
  private downstream: Store | null = null;
  /** The moment a past view shows; null on the live store. */
  private clock: (() => number) | null = null;

  private listeners = new Set<() => void>();
  private notifyPending = false;
  private notifiedAt = Number.NEGATIVE_INFINITY;
  /** Bumped on every change so `useSyncExternalStore` sees a new snapshot. */
  private revision = 0;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getRevision = (): number => this.revision;

  /** The latest value under a key, typed by `Published`. */
  get<T extends keyof Published, K extends keyof Published[T] & string>(
    topic: T,
    key: K,
  ): Published[T][K] | undefined {
    return this.values.get(`${topic}.${key}`) as Published[T][K] | undefined;
  }

  getConnection(): ConnectionState {
    return this.upstream?.getConnection() ?? this.connection;
  }

  /** The moment the store shows: the wall clock when live. */
  now = (): number => this.clock?.() ?? Date.now();

  isLive(): boolean {
    return this.clock === null;
  }

  /** Makes this store a past view of `live`, showing the moment `clock` returns. */
  follow(live: Store, clock: () => number): void {
    this.upstream = live;
    this.clock = clock;
    live.downstream = this;
  }

  /** Takes on `other`'s published state. Arrays are shared, as the store replaces them rather than
   *  changing them. */
  copyFrom(other: Store): void {
    this.values = new Map(other.values);
    this.slots = new Map(other.slots);
    this.sorted = other.sorted;
    this.tps = other.tps;
    this.network = other.network;
    this.threads = other.threads;
    this.clockOffsets = other.clockOffsets;
    this.clockOffset = other.clockOffset;
    this.quickestOffset = other.quickestOffset;
    this.feedLag = other.feedLag;
    this.leadersChanged();
  }

  /** True once enough has arrived for the dashboard to be worth looking at. */
  isReady(): boolean {
    // A booting validator has no slots or identity yet, and the boot sequence is what the page
    // shows, so the splash stops waiting.
    const startup = this.get("summary", "startup_progress");
    if (startup && !startup.running) return true;

    return this.values.has("summary.identity_key") && this.slots.size > 0;
  }

  setConnection(state: ConnectionState): void {
    this.connection = state;
    if (state !== "open") {
      // A reply comes back only on the socket that carried the request, so
      // losing it ends every request in flight.
      this.sender = null;
      this.clockOffsets = [];
      this.clockOffset = null;
      this.quickestOffset = null;
      this.feedLag = null;
      const inflight = [...this.pending.values()];
      this.pending.clear();
      for (const pending of inflight) pending.reject(new Error("connection lost"));
    }
    this.touch();
    // The past view reports this connection, so it redraws with it.
    this.downstream?.touch();
  }

  /** How to write to the current socket, installed by `connect`. */
  setSender(sender: (frame: string) => void): void {
    this.sender = sender;
  }

  /** Asks the validator for something too large or too rarely read to push.
   *  Rejects rather than queues without a connection. */
  request<R extends keyof Requests>(
    route: R,
    params: Requests[R]["params"],
  ): Promise<Requests[R]["reply"]> {
    if (this.upstream) return this.upstream.request(route, params);
    const sender = this.sender;
    if (sender === null) return Promise.reject(new Error("not connected"));

    const [topic, key] = route.split(".");
    const id = this.nextRequestId;
    this.nextRequestId += 1;
    return new Promise<Requests[R]["reply"]>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      try {
        sender(JSON.stringify({ topic, key, id, params }));
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** Moves when an epoch schedule, the peer table or the name table arrives,
   *  which is when `leaderOf` can answer differently for other validators. */
  getLeaderRevision = (): number => this.leaderRevision;

  /** Fetches an epoch's schedule unless it is held or on its way. Only the current one is pushed. */
  async loadEpoch(epoch: number): Promise<void> {
    if (this.upstream) return this.upstream.loadEpoch(epoch);
    if (this.epochs.has(epoch)) return;
    let asked = this.epochsAsked.get(epoch);
    if (asked === undefined) {
      asked = this.fetchEpoch(epoch).finally(() => this.epochsAsked.delete(epoch));
      this.epochsAsked.set(epoch, asked);
    }
    return asked;
  }

  private async fetchEpoch(epoch: number): Promise<void> {
    const record = await this.request("epoch.query", { epoch });
    // One not held yet may be once the validator has read its recording back.
    if (!record) return;
    this.epochs.set(epoch, record);
    this.tablesChanged();
  }

  /** Fetches the schedules of the past epochs from the one holding `slot` on. */
  async loadEpochsFrom(slot: number): Promise<void> {
    const current = this.upstream ? this.upstream.get("epoch", "new") : this.get("epoch", "new");
    if (current === undefined || current.slots_in_epoch <= 0) return;
    const reach = Math.ceil((current.start_slot - slot) / current.slots_in_epoch);
    const back = Math.min(PAST_EPOCHS, current.epoch, Math.max(0, reach));
    await Promise.all(Array.from({ length: back }, (_, index) => this.loadEpoch(current.epoch - 1 - index)));
  }

  /** A fetched table landed, which both this store and its past view resolve leaders from. */
  private tablesChanged(): void {
    this.leadersChanged();
    this.downstream?.leadersChanged();
  }

  /** Every answer already given was given without whatever just arrived. */
  private leadersChanged(): void {
    this.leaderRevision += 1;
    this.leaderCache.clear();
    this.touch();
  }

  /** Who leads a slot and what to call them: the key from the epoch's turn
   *  array, the name and icon from the peer table. */
  leaderOf(slot: number, mine: boolean): LeaderRef {
    // Ours takes no lookup: our own slots are kept past the reach of both
    // sources, and the validator says who we are directly.
    if (mine) return this.ourLeader();

    const cached = this.leaderCache.get(slot);
    if (cached) return cached;

    const key = this.leaderAtAny(slot);
    // The peer table first, being rebuilt every few seconds where the display table is fetched
    // once.
    const shown = key === null ? undefined : (this.peersByIdentity().get(key) ?? this.shared().displays.get(key));
    const leader: LeaderRef =
      key === null ? NO_LEADER : { key, name: shown?.name ?? null, icon: shown?.icon ?? null };
    this.leaderCache.set(slot, leader);
    return leader;
  }

  /** Who leads a slot, from whichever epoch's arrays cover it. */
  private leaderAtAny(slot: number): string | null {
    const here = leaderAt(this.get("epoch", "new"), slot);
    if (here !== null) return here;
    for (const past of this.shared().epochs.values()) {
      const there = leaderAt(past, slot);
      if (there !== null) return there;
    }
    return null;
  }

  /** Fetches the cluster's names and icons, once per session. */
  async loadDisplays(): Promise<void> {
    if (this.upstream) return this.upstream.loadDisplays();
    if (this.displays.size > 0) return;
    const table = await this.request("summary.displays", {});
    const next = new Map<string, { name: string | null; icon: string | null }>();
    table.keys.forEach((key, index) => {
      next.set(key, { name: table.names[index] ?? null, icon: table.icons[index] ?? null });
    });
    this.displays = next;
    this.tablesChanged();
  }

  /** The store holding the fetched tables: the live one. */
  private shared(): Store {
    return this.upstream ?? this;
  }

  /** This validator, from the same three values the header is drawn from. */
  private ourLeader(): LeaderRef {
    const key = this.get("summary", "identity_key") ?? null;
    const name = this.get("summary", "identity_name") ?? null;
    const icon = this.get("summary", "identity_icon") ?? null;
    // Rebuilt on change rather than per call: the rows that draw a leader are
    // memoised on their props, and a fresh object each render would defeat it.
    const ours = this.ours;
    if (ours.key !== key || ours.name !== name || ours.icon !== icon) {
      this.ours = { key, name, icon };
    }
    return this.ours;
  }

  /** A validator's display name by identity, from the same sources as a slot's leader. */
  nameOf(key: string): string | null {
    if (key === this.get("summary", "identity_key")) return this.get("summary", "identity_name") ?? null;
    return this.peersByIdentity().get(key)?.name ?? this.shared().displays.get(key)?.name ?? null;
  }

  /** A validator's two-letter country, from the peer table. */
  countryOf(key: string): string | null {
    return this.peersByIdentity().get(key)?.country ?? null;
  }

  /** The peer table by identity, rebuilt when the array is replaced. */
  private peersByIdentity(): Map<string, Peer> {
    const peers = this.get("peers", "all") ?? [];
    if (this.peers !== peers) {
      this.peers = peers;
      this.peerIndex = new Map(peers.map((peer) => [peer.identity, peer]));
    }
    return this.peerIndex;
  }

  /** Slots in ascending order; the same array until they change. */
  getSlots(): readonly SlotEntry[] {
    this.sorted ??= [...this.slots.values()].sort((a, b) => a.slot - b.slot);
    return this.sorted;
  }

  getTps(): TpsSample[] {
    return this.tps;
  }

  getNetwork(): NetworkSample[] {
    return this.network;
  }

  /** How far this clock runs ahead of the validator's, in milliseconds: the
   *  smallest recent reading, since delivery delay only adds. */
  getClockOffset(): number | null {
    return this.clockOffset;
  }

  /** How much later than this connection's quickest delivery the newest server
   *  clock arrived, in milliseconds: the backlog between here and the validator. */
  getFeedLag(): number | null {
    return this.feedLag;
  }

  getThreads(): ThreadsSample[] {
    return this.threads;
  }

  /** `at` is when the envelope arrived, which a replay passes from the recording. A key that adds to
   *  what is held, rather than replacing it, is also listed in `rewind_log.rs`. */
  apply(envelope: Envelope, at = Date.now()): void {
    const { topic, key, value } = envelope;

    // Replies to our own requests carry an id and are not state; one nobody is waiting on, as after
    // a reconnect, is dropped.
    if (envelope.id !== undefined) {
      const pending = this.pending.get(envelope.id);
      if (pending) {
        this.pending.delete(envelope.id);
        pending.resolve(value);
      }
      return;
    }

    // The histories are lists; a frame that is not one is a server bug and is
    // dropped whole rather than applied part way.
    const stamp = (sample: { timestamp_nanos: number }) => sample.timestamp_nanos;
    if (topic === "slot" && key === "overview") {
      if (!Array.isArray(value)) return;
      this.slots.clear();
      for (const entry of value as SlotEntry[]) this.slots.set(entry.slot, entry);
      this.sorted = null;
      this.trimSlots();
    } else if (topic === "slot" && key === "update") {
      const entry = value as SlotEntry;
      const added = !this.slots.has(entry.slot);
      this.slots.set(entry.slot, entry);
      this.sorted = null;
      if (added) this.trimSlots();
    } else if (topic === "summary" && key === "network_history") {
      if (!Array.isArray(value)) return;
      this.network = (value as NetworkSample[]).slice(-MAX_TPS_SAMPLES);
    } else if (topic === "summary" && key === "network_sample") {
      this.network = appendNewer(this.network, value as NetworkSample, stamp, MAX_TPS_SAMPLES);
    } else if (topic === "summary" && key === "threads_history") {
      if (!Array.isArray(value)) return;
      this.threads = (value as ThreadsSample[]).slice(-MAX_THREAD_SAMPLES);
    } else if (topic === "summary" && key === "threads_sample") {
      this.threads = appendNewer(this.threads, value as ThreadsSample, stamp, MAX_THREAD_SAMPLES);
    } else if (topic === "summary" && key === "tps_history") {
      if (!Array.isArray(value)) return;
      this.tps = (value as TpsSample[]).slice(-MAX_TPS_SAMPLES);
    } else if (topic === "summary" && key === "produced_block") {
      // The whole list comes only on connecting; after that, each block that changed.
      const held = this.get("summary", "produced_blocks") ?? [];
      this.values.set("summary.produced_blocks", withBlock(held, value as ProducedBlock, MAX_PRODUCED_BLOCKS));
    } else if (topic === "summary" && key === "produced_skip") {
      const held = this.get("summary", "produced_skips") ?? [];
      this.values.set("summary.produced_skips", withBlock(held, value as SkippedWindow, MAX_PRODUCED_BLOCKS));
    } else if (topic === "summary" && key === "slot_waterfall") {
      const held = this.get("summary", "slot_waterfalls") ?? [];
      this.values.set("summary.slot_waterfalls", withBlock(held, value as SlotWaterfall, MAX_PRODUCED_BLOCKS));
    } else if (topic === "summary" && key === "slot_cost") {
      const held = this.get("summary", "slot_costs") ?? [];
      this.values.set("summary.slot_costs", withBlock(held, value as SlotCost, MAX_PRODUCED_BLOCKS));
    } else if (topic === "summary" && key === "produced_floor") {
      if (typeof value !== "number") return;
      this.values.set("summary.produced_floor", value);
      // The lists kept for a connecting client are replaced; a connected one drops the rest here.
      const above = <T extends { slot: number }>(held: readonly T[] | undefined) =>
        held?.filter((kept) => kept.slot >= value);
      const blocks = above(this.get("summary", "produced_blocks"));
      if (blocks) this.values.set("summary.produced_blocks", blocks);
      const waterfalls = above(this.get("summary", "slot_waterfalls"));
      if (waterfalls) this.values.set("summary.slot_waterfalls", waterfalls);
      const costs = above(this.get("summary", "slot_costs"));
      if (costs) this.values.set("summary.slot_costs", costs);
      const skips = above(this.get("summary", "produced_skips"));
      if (skips) this.values.set("summary.produced_skips", skips);
      const turns = this.get("summary", "produced_turns")?.filter((turn) => turn.first >= value);
      if (turns) this.values.set("summary.produced_turns", turns);
    } else if (topic === "summary" && key === "tps_sample") {
      this.tps = appendNewer(this.tps, value as TpsSample, (sample) => sample.slot, MAX_TPS_SAMPLES);
    } else {
      const serverTime = topic === "summary" && key === "server_time_nanos";
      if (serverTime && typeof value === "number") {
        const offset = at - value / 1e6;
        this.clockOffsets = [...this.clockOffsets, offset].slice(-CLOCK_READINGS);
        this.clockOffset = Math.min(...this.clockOffsets);
        this.quickestOffset =
          this.quickestOffset === null ? offset : Math.min(this.quickestOffset, offset);
        this.feedLag = offset - this.quickestOffset;
      }
      this.values.set(`${topic}.${key}`, value);
      // The two things a resolved leader is made of. Either changing makes
      // every answer already given potentially wrong.
      if (topic === "epoch" || topic === "peers") this.leadersChanged();
    }

    this.touch();
  }

  private trimSlots(): void {
    if (this.slots.size <= MAX_SLOTS) return;
    const ordered = [...this.slots.values()].sort((a, b) => a.slot - b.slot);
    // Split rather than walked oldest first, because our own slots are kept to a separate depth.
    const own = ordered.filter((entry) => entry.mine).slice(-MAX_OWN_SLOTS);
    const rest = ordered.filter((entry) => !entry.mine).slice(-MAX_SLOTS);
    this.slots = new Map([...rest, ...own].map((entry) => [entry.slot, entry]));
    this.sorted = null;
  }

  private touch(): void {
    // Unwatched, as a keyframe or a view not shown: the next reader takes the new revision.
    if (this.listeners.size === 0) {
      this.revision += 1;
      return;
    }
    if (this.notifyPending) return;
    this.notifyPending = true;
    const notify = () =>
      requestAnimationFrame(() => {
        this.notifyPending = false;
        this.notifiedAt = performance.now();
        this.revision += 1;
        for (const listener of this.listeners) listener();
      });
    const wait = this.notifiedAt + RENDER_INTERVAL_MS - performance.now();
    if (wait > 0) setTimeout(notify, wait);
    else notify();
  }
}
