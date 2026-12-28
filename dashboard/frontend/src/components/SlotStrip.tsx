import {
  memo,
  useEffect,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
} from "react";
import { count, shortKey, slotDelta } from "../format";
import { readSlotStripFolded, writeSlotStripFolded } from "../layout";
import { preloadLogo, upcomingIcons } from "../logo";
import { turnSpan, type LeaderRef } from "../schedule";
import { barHeight } from "../slotScale";
import type { SlotEntry, SlotLevel } from "../types";
import { useStore } from "../useStore";
import { useAlpenglow } from "../consensus";
import { ExpandButton } from "./ExpandPanel";
import { Logo } from "./Logo";
import { Explain, PeakLine } from "./primitives";

const STRIP_LENGTH = 64;

const RIBBON_LABEL = `Last ${STRIP_LENGTH} slots by commitment level`;

/** Four turns ahead, so a leader's logo is cached before its name appears. */
const PRELOAD_SLOTS = 16;

const LEVELS: Array<[SlotLevel, string, string]> = [
  ["incomplete", "pending", "Received but not yet replayed, or still arriving"],
  ["completed", "processed", "Replayed and frozen by this validator"],
  ["optimistically_confirmed", "confirmed", "The cluster has voted to confirm it"],
  ["rooted", "rooted", "This validator has rooted it"],
  ["finalized", "finalized", "Rooted by a supermajority of stake"],
  ["skipped", "skipped", "The leader produced no block, or it did not arrive in time"],
];

const LEVEL_NAMES = new Map<SlotLevel, string>(
  LEVELS.map(([level, label]) => [level, label]),
);

type Marker = "finalized" | "root" | "confirmed" | "voted" | "processed" | "highest" | "height";

interface Position {
  marker: Marker;
  label: string;
  slot: number | undefined;
  explanation: string;
}

/** The phone layout's tiles: the vote, then the settled levels; the slot itself is in each tooltip. */
const TILES: Array<[Marker, string]> = [
  ["voted", "is-voted"],
  ["confirmed", "level-optimistically_confirmed"],
  ["finalized", "level-finalized"],
  ["root", "level-rooted"],
];

export function markerTip(explanation: string, slot: number | undefined): string {
  return slot === undefined ? explanation : `${explanation}: ${count(slot)}`;
}

export function SlotStrip({ onExpand }: { onExpand: () => void }): ReactElement {
  const store = useStore();
  const alpenglow = useAlpenglow();
  const processed = store.get("summary", "completed_slot");
  const observedSlotNanos = store.get(
    "summary",
    "observed_slot_duration_nanos",
  );
  const fromLeaderMicros = store.get("summary", "finality_from_leader_micros");

  const [folded, setFolded] = useState(readSlotStripFolded);
  // The strip advances a bar every slot, so entering it pins what is on screen and leaving jumps
  // back to live.
  const [pinned, setPinned] = useState<SlotEntry[] | null>(null);
  // By number rather than position, so it survives the strip scrolling and the bars stay memoised.
  const [cursor, setCursor] = useState<number | null>(null);
  const live = store.getSlots().slice(-STRIP_LENGTH);
  const slots = pinned ?? live;
  // From the live strip, so a pinned strip does not hold the leader still.
  const newest: SlotEntry | undefined = live[live.length - 1];
  const newestSlot = newest?.slot;

  useEffect(() => {
    if (newestSlot === undefined) return;
    for (const icon of upcomingIcons(newestSlot, PRELOAD_SLOTS, (slot) => store.leaderOf(slot, false).icon)) {
      preloadLogo(icon);
    }
  }, [store, newestSlot]);

  // The head's leader holds the newest live slot; its turn is marked wherever the shown bars hold it.
  const turn = newestSlot === undefined ? null : turnSpan(slots.map((entry) => entry.slot), newestSlot);
  const active =
    cursor === null ? null : (slots.find((entry) => entry.slot === cursor) ?? null);
  // Bars are drawn against what the cluster is configured for, so a nominal
  // slot lands at half height and anything at twice nominal fills the bar.
  const nominalMs =
    (store.get("summary", "estimated_slot_duration_nanos") ?? 400_000_000) / 1e6;

  const peakMs = slots.reduce<number | null>((peak, entry) => {
    if (entry.duration_nanos === null) return peak;
    const ms = entry.duration_nanos / 1e6;
    return peak === null || ms > peak ? ms : peak;
  }, null);

  // Most settled first, as deltas from Processed, this validator's own tip. Under alpenglow
  // confirmed, root and finalized coincide.
  const positions: Position[] = [
    {
      marker: "finalized",
      label: "Finalized",
      slot: store.get("summary", "finalized_slot"),
      explanation: alpenglow
        ? "Highest slot with a finalization certificate"
        : "Highest slot a supermajority of stake has rooted",
    },
    {
      marker: "root",
      label: "Root",
      slot: store.get("summary", "root_slot"),
      explanation: "Highest slot this validator has rooted",
    },
    ...(alpenglow
      ? []
      : [
          {
            marker: "confirmed",
            label: "Confirmed",
            slot: store.get("summary", "optimistically_confirmed_slot"),
            explanation: "Highest slot the cluster has voted to confirm",
          } satisfies Position,
        ]),
    {
      marker: "voted",
      label: "Voted",
      slot: store.get("summary", "vote_slot") ?? undefined,
      explanation: alpenglow
        ? "Last slot a certificate carrying this node's vote landed"
        : "The slot this validator last voted on",
    },
    {
      marker: "processed",
      label: "Processed",
      slot: processed,
      explanation: "Highest slot this validator has replayed and frozen",
    },
    {
      marker: "highest",
      label: "Highest",
      slot: store.get("summary", "estimated_slot"),
      explanation: "Highest slot this validator holds a bank for, whether or not it has been replayed",
    },
    {
      marker: "height",
      label: "Block height",
      slot: store.get("summary", "block_height"),
      explanation: "Blocks in the chain to Processed, which is slots less skips",
    },
  ];

  const levels = alpenglow
    ? LEVELS.filter(([level]) => level !== "optimistically_confirmed")
    : LEVELS;
  const ours = slots.filter((entry) => entry.mine).length;

  const release = () => {
    setPinned(null);
    setCursor(null);
  };

  const toggleFolded = () => {
    const next = !folded;
    setFolded(next);
    writeSlotStripFolded(next);
    release();
  };

  // The pointer leaving does not release a strip the keyboard holds, as when a click focuses it and
  // moves off.
  const onMouseLeave = (event: MouseEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(document.activeElement)) return;
    release();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const last = slots.length - 1;
    if (last < 0) return;
    // Movement is by position even though the cursor is a slot number: the
    // arrows mean "the bar beside this one", which is a position.
    const at = slots.findIndex((entry) => entry.slot === cursor);
    const from = at === -1 ? last : at;
    let next: number;
    switch (event.key) {
      case "ArrowLeft":
        next = from - 1;
        break;
      case "ArrowRight":
        next = from + 1;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = last;
        break;
      case "Escape":
        event.currentTarget.blur();
        return;
      default:
        return;
    }
    // Otherwise the arrows scroll the page out from under the strip.
    event.preventDefault();
    setCursor(slots[Math.min(last, Math.max(0, next))].slot);
  };

  return (
    <section className={`slot-strip${folded ? " is-folded" : ""}`}>
      <div className="slot-strip-head">
        <span className="slot-strip-title">Slots</span>
        {/* In the head, not on the strip: a minute covers more slots than
            the strip holds. */}
        <span className="slot-strip-figures">
          <Explain text="Mean time between slots arriving here over the last minute: the cluster's rate as seen from this node.">
            slot time
          </Explain>{" "}
          <b>
            {observedSlotNanos === null || observedSlotNanos === undefined
              ? "—"
              : `${Math.round(observedSlotNanos / 1e6)} ms`}
          </b>
          {alpenglow && (
            <>
              ,{" "}
              <Explain text="Median time from the leader closing a block, by its clock, to finalizing it here, by ours, over the last minute.">
                leader to finalized here
              </Explain>{" "}
              <b>
                {fromLeaderMicros === null || fromLeaderMicros === undefined
                  ? "—"
                  : `${Math.round(fromLeaderMicros / 1e3)} ms`}
              </b>
            </>
          )}{" "}
          over the last minute
        </span>
        {newest && <StripLeader mine={newest.mine} leader={store.leaderOf(newest.slot, newest.mine)} />}
        <ExpandButton title="Slots" onExpand={onExpand} />
        <button type="button" className="fold-toggle" aria-expanded={!folded} onClick={toggleFolded}>
          {folded ? "open" : "fold"}
        </button>
      </div>

      {folded ? (
        <div className="slot-ribbon" role="img" aria-label={RIBBON_LABEL}>
          {slots.map((entry) => (
            <SlotCell key={entry.slot} entry={entry} />
          ))}
        </div>
      ) : (
        <div
          className="slot-bars"
          tabIndex={0}
          role="group"
          aria-label="Recent slots. Use the arrow keys to inspect them."
          onMouseEnter={() => setPinned(live)}
          onMouseLeave={onMouseLeave}
          onFocus={() => {
            setPinned((current) => current ?? live);
            // Only when nothing is chosen yet. A click focuses the strip as well
            // as hovering a bar, and the hovered bar is the one that was meant.
            setCursor((current) => current ?? (slots[slots.length - 1]?.slot ?? null));
          }}
          onBlur={release}
          onKeyDown={onKeyDown}
        >
          {peakMs !== null && (
            <PeakLine
              fraction={barHeight(peakMs, nominalMs) / 100}
              label={`${Math.round(peakMs)} ms peak`}
            />
          )}
          {slots.map((entry) => (
            <SlotBar
              key={entry.slot}
              entry={entry}
              leader={store.leaderOf(entry.slot, entry.mine)}
              active={entry.slot === cursor}
              nominalMs={nominalMs}
              onPoint={setCursor}
            />
          ))}
          {turn && <TurnBracket first={turn.first} count={turn.count} bars={slots.length} />}
        </div>
      )}

      <div className="slot-axis">
        {positions.map(({ marker, label, slot, explanation }) => (
          <div className="slot-position" key={marker}>
            <div className="slot-position-label">
              <Explain text={explanation}>{label}</Explain>
              {marker !== "height" && (
                <span className="slot-position-delta">{slotDelta(slot, processed)}</span>
              )}
            </div>
            <div className="slot-position-value">{count(slot)}</div>
          </div>
        ))}
      </div>
      <SlotAnchor positions={positions} />

      <div className="slot-key">
        {levels.map(([level, label, explanation]) => (
          <Explain className="slot-key-item" text={explanation} key={level}>
            <i className={`slot-key-swatch level-${level}`} />
            {label}
          </Explain>
        ))}
        <Explain className="slot-key-item" text="A slot this validator was scheduled to lead">
          <i className="slot-key-swatch slot-key-mine" />
          ours{ours > 0 && `, ${ours} in window`}
        </Explain>
        <SlotDetail
          entry={pinned === null ? undefined : active}
          leader={store.leaderOf(active?.slot ?? 0, active?.mine ?? false)}
        />
      </div>
    </section>
  );
}

/** The phone layout: Processed as the anchor, with Highest and Block height beside it and the
 *  other positions as offsets from it. */
function SlotAnchor({ positions }: { positions: Position[] }) {
  const at = new Map(positions.map((position) => [position.marker, position]));
  const processed = at.get("processed");
  const highest = at.get("highest");
  const height = at.get("height");
  const tiles = TILES.flatMap(([marker, dot]) => {
    const position = at.get(marker);
    return position ? [{ position, dot }] : [];
  });
  if (!processed || !highest || !height) return null;
  return (
    <div className="slot-anchor">
      <div className="slot-anchor-head">
        <div className="slot-anchor-tip">
          <div className="slot-anchor-label">
            <Explain text={processed.explanation}>{processed.label}</Explain>
            <span className="slot-anchor-sep" aria-hidden="true">
              ·
            </span>
            <span className="slot-anchor-highest">
              <i className="slot-dot is-highest" />
              <Explain text={markerTip(highest.explanation, highest.slot)}>{highest.label}</Explain>
              <b>{slotDelta(highest.slot, processed.slot)}</b>
            </span>
          </div>
          <div className="slot-anchor-value">{count(processed.slot)}</div>
        </div>
        <div className="slot-anchor-height">
          <Explain text={height.explanation}>{height.label}</Explain>
          <div className="slot-anchor-height-value">{count(height.slot)}</div>
        </div>
      </div>
      <div className={`slot-tiles has-${tiles.length}`}>
        {tiles.map(({ position, dot }) => (
          <div className="slot-tile" key={position.marker}>
            <div className="slot-tile-label">
              <i className={`slot-dot ${dot}`} />
              <Explain text={markerTip(position.explanation, position.slot)}>{position.label}</Explain>
            </div>
            <div className="slot-tile-delta">{slotDelta(position.slot, processed.slot) || "—"}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** No title with the full name: it changes every few slots, and a live title blinks. */
function StripLeader({ mine, leader }: { mine: boolean; leader: LeaderRef }) {
  const name = leader.name ?? (leader.key ? shortKey(leader.key, 4, 4) : "unknown");
  return (
    <span className="slot-strip-leader">
      Leader
      <span className="slot-strip-leader-name">
        <span className="slot-strip-logo">
          <Logo url={leader.icon} size={14} name={leader.name} />
        </span>
        <span className="slot-strip-leader-text">{name}</span>
        {mine && <span className="slot-strip-mine" aria-label="our slot" />}
      </span>
    </span>
  );
}

/** Over the bars of the turn the head's leader holds. Placed from the bar index alone, the bars
 *  being equal and evenly spaced. */
function TurnBracket({ first, count, bars }: { first: number; count: number; bars: number }) {
  const place = { "--bars": bars, "--first": first, "--count": count } as CSSProperties;
  return <div className="slot-turn" aria-hidden="true" style={place} />;
}

/** Always on the row, empty until a slot is pointed at, so it never changes the card's height. */
function SlotDetail({ entry, leader }: { entry: SlotEntry | null | undefined; leader: LeaderRef }) {
  if (entry === undefined) return <span className="slot-detail" role="status" />;
  if (entry === null) {
    return (
      <span className="slot-detail is-idle" role="status">
        paused, tap or arrow to a slot
      </span>
    );
  }
  const durationMs = entry.duration_nanos === null ? null : entry.duration_nanos / 1e6;
  const name = leader.name ?? (leader.key ? shortKey(leader.key, 4, 4) : null);
  return (
    <span className="slot-detail" role="status">
      <b>{count(entry.slot)}</b>
      <span>{LEVEL_NAMES.get(entry.level) ?? entry.level}</span>
      {durationMs !== null && <span>{Math.round(durationMs)} ms</span>}
      {name && (
        <span className="slot-detail-leader">
          <Logo url={leader.icon} size={12} name={leader.name} />
          {name}
        </span>
      )}
      {entry.block && <span>{count(entry.block.transactions)} txns</span>}
      {entry.mine && <span className="slot-detail-mine">ours</span>}
    </span>
  );
}

/** A slot's level colour and our marking, the same classes on a bar and a ribbon cell. */
export function slotClasses(entry: Pick<SlotEntry, "level" | "mine">): string {
  return `level-${entry.level}${entry.mine ? " mine" : ""}`;
}

/** The folded strip's cell: colour only, nothing from its place in the row. */
const SlotCell = memo(function SlotCell({ entry }: { entry: SlotEntry }) {
  return <i className={`slot-ribbon-cell ${slotClasses(entry)}`} />;
});

/** Memoised on the entry, which the store keeps stable for slots that did
 *  not change. `onPoint` is the raw setState. */
const SlotBar = memo(function SlotBar({
  entry,
  leader,
  active,
  nominalMs,
  onPoint,
}: {
  entry: SlotEntry;
  leader: LeaderRef;
  active: boolean;
  nominalMs: number;
  onPoint: (slot: number) => void;
}) {
  const durationMs = entry.duration_nanos === null ? null : entry.duration_nanos / 1e6;
  const height = barHeight(durationMs, nominalMs);
  const name = leader.name ?? (leader.key ? shortKey(leader.key, 4, 4) : null);
  const title = [
    `slot ${entry.slot}`,
    LEVEL_NAMES.get(entry.level) ?? entry.level,
    durationMs === null ? null : `${Math.round(durationMs)} ms`,
    name,
    entry.block === null ? null : `${count(entry.block.transactions)} txns`,
    entry.mine ? "our leader slot" : null,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    // Labelled rather than titled: the detail row carries this visually, and a
    // native tooltip on top of it would only repeat itself over the bars.
    <div
      className={`slot-bar ${slotClasses(entry)}${active ? " is-active" : ""}`}
      aria-label={title}
      onMouseEnter={() => onPoint(entry.slot)}
    >
      <div className="slot-bar-fill" style={{ height: `${height}%` }} />
    </div>
  );
});
