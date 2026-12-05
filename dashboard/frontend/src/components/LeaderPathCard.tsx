import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactElement } from "react";
import { count, shortKey } from "../format";
import { LAND_HEIGHT, LAND_PATH, LAND_WIDTH } from "../landPath";
import {
  fitRows,
  GROUP_SCAN,
  LEADING_NAMES,
  REGIONS,
  REGION_NAMES,
  REGION_SHORT,
  SLOTS_PER_TURN,
  arcPaths,
  continentName,
  dotRadius,
  groupAt,
  hopText,
  mergeDots,
  nextTurns,
  percent,
  placeLeaders,
  regionCentres,
  ribbonRuns,
  ribbonSlotMillis,
  ribbonTurns,
  sparkLine,
  type Centre,
  type Dot,
  type Placed,
  type Region,
} from "../leaderPath";
import type { EpochInfo, LeaderPathFigures } from "../types";
import { useMedia } from "../useMedia";
import { usePolledRequest } from "../usePolledRequest";
import { useRequests, useStore } from "../useStore";
import { Explain } from "./primitives";

/** Inside the server's thirty-second wanted window, as the charts poll. */
const POLL_MS = 15_000;
/** Next Leaders rows when the list sits under the map. */
const LIST_ROWS = 9;
/** Arcs drawn past the current turn. */
const ARCS_AHEAD = 12;

const colour = (region: Region | null) => `var(--lp-${region ?? "none"})`;
const regionAttr = (region: Region | null) => region ?? "none";

function untilText(seconds: number): string {
  return seconds < 60 ? `in ${seconds.toFixed(1)} s` : `in ${Math.round(seconds / 60)} min`;
}

interface Now {
  /** Index of the current turn in the epoch's turns. */
  turn: number;
  slotInTurn: number;
  slotMillis: number;
  nowSlot: number;
}

/** Land, glows and every leader's dot: redrawn only with a new reply. */
const MapBase = memo(function MapBase({
  dots,
  centres,
  most,
  onHover,
}: {
  dots: Dot[];
  centres: Partial<Record<Region, Centre>>;
  most: number;
  onHover: (dot: Dot | null) => void;
}) {
  return (
    <>
      <defs>
        {REGIONS.map((region) => (
          <radialGradient key={region} id={`lp-glow-${region}`}>
            <stop offset="0%" className="lp-glow-stop" style={{ stopColor: colour(region), stopOpacity: 0.5 }} />
            <stop offset="55%" className="lp-glow-stop" style={{ stopColor: colour(region), stopOpacity: 0.16 }} />
            <stop offset="100%" className="lp-glow-stop" style={{ stopColor: colour(region), stopOpacity: 0 }} />
          </radialGradient>
        ))}
      </defs>
      <rect className="lp-ocean" x={0} y={0} width={LAND_WIDTH} height={LAND_HEIGHT} />
      {REGIONS.map((region) => {
        const centre = centres[region];
        return centre ? (
          <circle
            key={region}
            className={`lp-glow is-${region}`}
            cx={centre.x}
            cy={centre.y}
            r={centre.r}
            fill={`url(#lp-glow-${region})`}
          />
        ) : null;
      })}
      <path className="lp-land" d={LAND_PATH} />
      {dots.map((dot) => {
        const r = dotRadius(dot.stake, most);
        return (
          <circle
            key={`${dot.xy[0]},${dot.xy[1]}`}
            className="lp-dot"
            data-r={regionAttr(dot.region)}
            cx={dot.xy[0]}
            cy={dot.xy[1]}
            r={r}
            style={{ "--lp-c": colour(dot.region) } as CSSProperties}
            onMouseEnter={() => onHover(dot)}
            onMouseLeave={() => onHover(null)}
          />
        );
      })}
    </>
  );
});

interface Arc {
  key: string;
  d: string;
  kind: "trail" | "ahead" | "into-next" | "next" | "glow" | "current";
  region: Region | null;
}

function arcsAround(turns: readonly number[], places: readonly Placed[], turn: number): Arc[] {
  const [start, end] = groupAt(turns, places, turn);
  const [, nextEnd] = end < turns.length ? groupAt(turns, places, end) : [end, end];
  const hop = (at: number): [Placed, Placed] | null => {
    const from = places[turns[at - 1] ?? -1];
    const to = places[turns[at] ?? -1];
    if (!from?.xy || !to?.xy || Math.hypot(to.xy[0] - from.xy[0], to.xy[1] - from.xy[1]) < 2) return null;
    return [from, to];
  };
  const arcs: Arc[] = [];
  const push = (at: number, kind: Arc["kind"]) => {
    const pair = hop(at);
    if (!pair) return;
    const [from, to] = pair;
    if (!from.xy || !to.xy) return;
    arcPaths(from.xy, to.xy).forEach((d, index) => arcs.push({ key: `${kind}-${at}-${index}`, d, kind, region: to.region }));
  };
  for (let at = turn - 2; at < turn; at += 1) push(at, "trail");
  for (let at = nextEnd; at <= turn + ARCS_AHEAD; at += 1) push(at, "ahead");
  push(end, "into-next");
  for (let at = end + 1; at < nextEnd; at += 1) push(at, "next");
  for (let at = Math.max(start + 1, turn); at < end; at += 1) {
    push(at, "glow");
    push(at, "current");
  }
  return arcs;
}

function MapPanel({
  epoch,
  places,
  now,
  nameOf,
  pinned,
  head,
  strip,
  stripRead,
  legend,
}: {
  epoch: EpochInfo;
  places: Placed[];
  now: Now;
  nameOf: (key: string) => string;
  pinned: Region | null;
  head: ReactElement;
  strip: ReactElement;
  stripRead: string | null;
  legend: ReactElement | null;
}): ReactElement {
  const [hovered, setHovered] = useState<Dot | null>(null);
  const dots = useMemo(() => mergeDots(places), [places]);
  const centres = useMemo(() => regionCentres(places), [places]);
  const most = useMemo(() => Math.max(0, ...dots.map((dot) => dot.stake)), [dots]);
  const { turns, leaders } = epoch;
  const { turn } = now;
  const arcs = useMemo(() => arcsAround(turns, places, turn), [turns, places, turn]);
  const total = useMemo(() => places.reduce((sum, place) => sum + place.stake, 0) || 1, [places]);
  const current = places[turns[turn] ?? -1];
  const radius = current ? dotRadius(current.stake, most) : 0;
  let next: Placed | undefined;
  for (let at = turn + 1; at < Math.min(turns.length, turn + 20); at += 1) {
    if (turns[at] !== turns[turn]) {
      next = places[turns[at] ?? -1];
      break;
    }
  }
  const circumference = 2 * Math.PI * (radius + 7);
  const turnMillis = now.slotMillis * SLOTS_PER_TURN;
  const elapsed = now.slotInTurn * now.slotMillis;

  let read = pinned ? `following ${REGION_NAMES[pinned]}` : "this group bright, the next dashed";
  if (hovered) {
    const first = hovered.leaders[0] ?? -1;
    const more = hovered.leaders.length - 1;
    const place = places[first];
    read = [
      `${nameOf(leaders[first] ?? "")}${more > 0 ? ` and ${more} more` : ""}`,
      place?.label ?? "",
      `${((hovered.stake / total) * 100).toFixed(1)}% stake`,
    ]
      .filter(Boolean)
      .join(" · ");
  }
  if (stripRead) read = stripRead;

  return (
    <section className="card lp-map-card">
      <div className="lp-card-head">
        {head}
        <span className="lp-read">{read}</span>
      </div>
      <div className="lp-map-wrap">
        <svg
          className="lp-map"
          viewBox={`0 0 ${LAND_WIDTH} ${LAND_HEIGHT}`}
          role="img"
          aria-label="Map of the epoch's leaders; the leading region glows and the current group's hops are drawn in its colour"
        >
          <MapBase dots={dots} centres={centres} most={most} onHover={setHovered} />
          {arcs.map((arc) => (
            <path
              key={arc.key}
              className={`lp-arc is-${arc.kind}`}
              data-r={regionAttr(arc.region)}
              d={arc.d}
              style={{ "--lp-c": colour(arc.region) } as CSSProperties}
            />
          ))}
          {current?.xy && (
            <g
              className="lp-halo"
              style={{ transform: `translate(${current.xy[0]}px, ${current.xy[1]}px)`, "--lp-c": colour(current.region) } as CSSProperties}
            >
              <circle key={`pulse-${turn}`} className="lp-pulse" r={radius + 4} />
              <circle className="lp-halo-outer" r={radius + 18} />
              <circle className="lp-halo-inner" r={radius + 10} />
              <circle className="lp-halo-ring" r={radius + 3.5} />
              <circle
                key={`ring-${turn}`}
                className="lp-progress"
                r={radius + 7}
                transform="rotate(-90)"
                style={
                  {
                    strokeDasharray: circumference,
                    "--lp-len": `${circumference}`,
                    animationDuration: `${turnMillis}ms`,
                    animationDelay: `-${elapsed}ms`,
                  } as CSSProperties
                }
              />
              <text className="lp-halo-label" x={radius + 22} y={4}>
                {nameOf(leaders[turns[turn] ?? -1] ?? "")}
              </text>
            </g>
          )}
          {next?.xy && <circle className="lp-next-ring" cx={next.xy[0]} cy={next.xy[1]} r={dotRadius(next.stake, most) + 4} />}
        </svg>
        {legend && <div className="lp-map-legend">{legend}</div>}
        <div className="lp-map-foot">{strip}</div>
      </div>
    </section>
  );
}

function HandoffNow({
  epoch,
  places,
  turn,
  nameOf,
}: {
  epoch: EpochInfo;
  places: Placed[];
  turn: number;
  nameOf: (key: string) => string;
}): ReactElement {
  const { turns, leaders } = epoch;
  const currentAt = turns[turn] ?? -1;
  const previousAt = turns[turn - 1] ?? -1;
  const current = places[currentAt];
  const previous = places[previousAt];
  const name = (at: number) => nameOf(leaders[at] ?? "");
  const where = (place: Placed | undefined) => (place?.label ? `, ${place.label}` : "");
  const from =
    current && previous && currentAt !== previousAt
      ? `${name(previousAt)}${where(previous)}  →  ${name(currentAt)}${where(current)}`
      : current
        ? `${name(currentAt)} keeps leading`
        : " ";
  return (
    <div className="lp-hero">
      <span className="lp-hero-label">This handoff</span>
      <b className="lp-hero-hop">{currentAt === previousAt ? "same leader" : hopText(previous, current)}</b>
      <i
        className="lp-hero-bar"
        style={
          {
            "--lp-from": colour(previous?.region ?? null),
            "--lp-c": colour(current?.region ?? null),
          } as CSSProperties
        }
      />
      <span className="lp-hero-from">{from}</span>
    </div>
  );
}

function NextLeaders({
  epoch,
  places,
  now,
  nameOf,
  pinned,
  onClear,
}: {
  epoch: EpochInfo;
  places: Placed[];
  now: Now;
  nameOf: (key: string) => string;
  pinned: Region | null;
  onClear: () => void;
}): ReactElement {
  const { turns, leaders, start_slot } = epoch;
  const keep = pinned ? (leader: number) => places[leader]?.region === pinned : undefined;
  const list = useRef<HTMLUListElement>(null);
  // Beside the map the list takes as many rows as fit its height.
  const [fit, setFit] = useState<number | null>(null);
  useLayoutEffect(() => {
    const element = list.current;
    const top = element?.closest(".lp-top");
    const map = top?.querySelector(".lp-map-card");
    const drawn = map?.querySelector(".lp-map-wrap");
    const side = element?.closest(".lp-side");
    if (!element || !top || !(map instanceof HTMLElement) || !drawn || !(side instanceof HTMLElement)) return;
    // Measured against the drawn map, which keeps its height whatever the list holds.
    const measure = () => {
      const stacked = side.offsetTop > map.offsetTop + 8;
      setFit(stacked ? null : fitRows(drawn.getBoundingClientRect().bottom - element.getBoundingClientRect().top));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(top);
    return () => observer.disconnect();
  }, []);
  const rows = nextTurns(turns, now.turn, fit ?? LIST_ROWS, keep);
  const turnMillis = now.slotMillis * SLOTS_PER_TURN;
  let lastGroup = -1;
  return (
    <>
      <div className="lp-card-head">
        <h3>{pinned ? `Next Leaders in ${REGION_NAMES[pinned]}` : "Next Leaders"}</h3>
        {pinned && (
          <button type="button" className="lp-key" onClick={onClear}>
            Show all
          </button>
        )}
      </div>
      <ul ref={list} className={`lp-rows${fit === null ? "" : " is-fit"}`}>
        {rows.map((at, index) => {
          const leader = turns[at] ?? -1;
          const place = places[leader];
          const [group] = groupAt(turns, places, at);
          const divided = index > 0 && group !== lastGroup;
          lastGroup = group;
          const isNow = at === now.turn;
          const seconds = Math.max(0, ((start_slot + at * SLOTS_PER_TURN - now.nowSlot) * now.slotMillis) / 1000);
          const previous = turns[at - 1];
          return (
            <li
              key={at}
              className={`lp-row${isNow ? " is-now" : ""}${divided ? " is-divided" : ""}`}
              data-r={regionAttr(place?.region ?? null)}
              style={{ "--lp-c": colour(place?.region ?? null) } as CSSProperties}
            >
              <span className="lp-when">{isNow ? "now" : untilText(seconds)}</span>
              <span className="lp-name">
                {nameOf(leaders[leader] ?? "")}
                {place?.label && <small>{place.label}</small>}
              </span>
              <span className="lp-hop">{previous === undefined ? "" : hopText(places[previous], place)}</span>
              {isNow && (
                <i
                  key={`bar-${now.turn}`}
                  className="lp-row-bar"
                  style={{ animationDuration: `${turnMillis}ms`, animationDelay: `-${now.slotInTurn * now.slotMillis}ms` }}
                />
              )}
            </li>
          );
        })}
        {rows.length === 0 && <li className="lp-row is-empty">No more turns this epoch</li>}
      </ul>
    </>
  );
}

function Ribbon({
  epoch,
  places,
  now,
  nameOf,
  narrow,
  onRead,
}: {
  epoch: EpochInfo;
  places: Placed[];
  now: Now;
  nameOf: (key: string) => string;
  narrow: boolean;
  onRead: (text: string | null) => void;
}): ReactElement {
  const [hoverTurn, setHoverTurn] = useState<number | null>(null);
  const still = useMedia("(prefers-reduced-motion: reduce)");
  const { turns, leaders, start_slot } = epoch;
  const span = ribbonTurns(now.slotMillis, narrow);
  const back = Math.round(span * 0.08);
  const from = now.turn - back;
  const runs = useMemo(() => ribbonRuns(turns, places, from, from + span + 1), [turns, places, from, span]);
  const cell = 100 / (span + 1);
  const turnMillis = now.slotMillis * SLOTS_PER_TURN;
  // One linear slide a turn, ending one turn along, where the next turn's layout starts.
  const begin = () => {
    const phase = now.slotInTurn / SLOTS_PER_TURN;
    return { turn: now.turn, phase, at: Date.now(), millis: Math.max(1, (1 - phase) * turnMillis) };
  };
  const [slide, setSlide] = useState(begin);
  if (slide.turn !== now.turn) setSlide(begin());
  const slideStyle = {
    width: `${((span + 1) / span) * 100}%`,
    "--lp-slide-from": `-${((slide.phase / (span + 1)) * 100).toFixed(3)}%`,
    "--lp-slide-to": `-${cell.toFixed(3)}%`,
    animationDuration: `${Math.round(slide.millis)}ms`,
  } as CSSProperties;
  const turnSeconds = (ribbonSlotMillis(now.slotMillis) * SLOTS_PER_TURN) / 1000;
  const minutes = Math.max(1, Math.round((span * turnSeconds) / 60));
  const ticks = [
    { label: "now", at: back },
    { label: "+1 min", at: back + 60 / turnSeconds },
    { label: "+2 min", at: back + 120 / turnSeconds },
  ];
  const epochEnd = turns.length < from + span ? turns.length : null;
  const pick = (event: MouseEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    // Reduced motion holds the ribbon where the turn was first seen.
    const moved = still ? slide.phase : Math.min(1, slide.phase + (Date.now() - slide.at) / turnMillis);
    const at = Math.floor(((event.clientX - box.left) / box.width) * span + moved);
    setHoverTurn(from + Math.max(0, Math.min(span, at)));
  };

  let read: string | null = null;
  if (hoverTurn !== null && turns[hoverTurn] !== undefined) {
    const leader = turns[hoverTurn] ?? -1;
    const place = places[leader];
    const first = start_slot + hoverTurn * SLOTS_PER_TURN;
    const offset = Math.round(((first - now.nowSlot) * now.slotMillis) / 1000);
    const [start, end] = groupAt(turns, places, hoverTurn);
    const previous = turns[hoverTurn - 1];
    read = [
      `${nameOf(leaders[leader] ?? "")}${place?.label ? ` ${place.label}` : ""}`,
      offset >= 0 ? `in ${offset} s` : `${-offset} s ago`,
      previous !== undefined && previous !== leader ? `${hopText(places[previous], place)} from ${nameOf(leaders[previous] ?? "")}` : "",
      `turn ${hoverTurn - start + 1} of ${end - start} here`,
      `slots ${count(first)}–${count(first + SLOTS_PER_TURN - 1)}`,
    ]
      .filter(Boolean)
      .join(" · ");
  }

  useEffect(() => {
    onRead(read);
  }, [onRead, read]);
  useEffect(() => () => onRead(null), [onRead]);

  return (
    <>
      <div
        className="lp-lane"
        role="img"
        aria-label={`Turns by region, the next ${minutes} minutes`}
        onMouseMove={pick}
        onClick={pick}
        onMouseLeave={() => setHoverTurn(null)}
      >
        <div
          key={now.turn}
          className="lp-lane-shift"
          style={slideStyle}
        >
          {runs.map((run) => {
            const current = run.start <= now.turn && now.turn < run.start + run.length;
            const past = run.start + run.length <= now.turn;
            return (
              <i
                key={run.start}
                className={`lp-pill${current ? " is-current" : ""}${past ? " is-past" : ""}${run.beyond ? " is-beyond" : ""}${run.region === null && !run.beyond ? " is-unplaced" : ""}`}
                data-r={run.beyond ? undefined : regionAttr(run.region)}
                style={{ flexBasis: `calc(${(run.length * cell).toFixed(4)}% - 2px)`, "--lp-c": colour(run.region) } as CSSProperties}
              >
                {hoverTurn !== null && hoverTurn >= run.start && hoverTurn < run.start + run.length && (
                  <b className="lp-pill-hover" style={{ left: `${((hoverTurn - run.start) / run.length) * 100}%`, width: `${100 / run.length}%` }} />
                )}
              </i>
            );
          })}
          {epochEnd !== null && <span className="lp-epoch-mark" style={{ left: `${((epochEnd - from) * cell).toFixed(4)}%` }} />}
        </div>
        <span className="lp-now-mark" style={{ left: `${(back / span) * 100}%` }} />
      </div>
      <div className="lp-ticks" aria-hidden="true">
        {ticks.map((tick) => (
          <span key={tick.label} style={{ left: `${(tick.at / span) * 100}%` }}>
            {tick.label}
          </span>
        ))}
        <div key={now.turn} className="lp-lane-shift is-ticks" style={slideStyle}>
          {epochEnd !== null && <span style={{ left: `${((epochEnd - from) * cell).toFixed(4)}%` }}>epoch {epoch.epoch + 1}</span>}
        </div>
      </div>
    </>
  );
}

function Tiles({ figures, turn, turns }: { figures: LeaderPathFigures; turn: number; turns: number }): ReactElement {
  const bins = figures.bins.hop.length;
  const at = turns > 0 ? Math.floor((turn * bins) / turns) : 0;
  const tiles = [
    {
      label: "Mean hop",
      explain: null,
      value: figures.mean_hop_km === null ? "—" : `${count(figures.mean_hop_km)} km`,
      line: sparkLine(figures.bins.hop, at),
    },
    {
      label: "Region handoff",
      explain: "Share of handoffs where the next leader is in the same region.",
      value: percent(figures.region_share),
      line: sparkLine(figures.bins.region, at),
    },
    {
      label: "City handoff",
      explain: "Share of handoffs where the next leader is in the same city.",
      value: percent(figures.city_share),
      line: sparkLine(figures.bins.city, at),
    },
  ];
  return (
    <div className="lp-tiles">
      {tiles.map((tile) => (
        <div key={tile.label} className="lp-tile">
          <div className="lp-tile-text">
            <h4>{tile.explain ? <Explain text={tile.explain}>{tile.label}</Explain> : tile.label}</h4>
            <b>{tile.value}</b>
          </div>
          <span className="lp-spark" aria-hidden="true">
            <svg viewBox="0 0 120 36" preserveAspectRatio="none">
              {tile.line.points && <polyline points={tile.line.points} />}
            </svg>
            {tile.line.marker && (
              <i style={{ left: `${(tile.line.marker[0] / 120) * 100}%`, top: `${(tile.line.marker[1] / 36) * 100}%` }} />
            )}
          </span>
        </div>
      ))}
    </div>
  );
}

/** The longest count a group shows: turn GROUP_SCAN of 2 × GROUP_SCAN − 2. */
const WIDEST_TURNS = `· turn ${GROUP_SCAN} of ${2 * GROUP_SCAN - 2} here`;

/** The chip's line over a hidden copy per name at its widest, so the chip keeps one width. */
function LeadingLine({ name, turns }: { name: string; turns: string }): ReactElement {
  return (
    <span className="lp-chip-text">
      <span className="lp-chip-line">
        <b>Leading: {name}</b>
        <span>{turns}</span>
      </span>
      {LEADING_NAMES.map((each) => (
        <span key={each} className="lp-chip-line is-sizer" aria-hidden="true">
          <b>Leading: {each}</b>
          <span>{WIDEST_TURNS}</span>
        </span>
      ))}
    </span>
  );
}

function RegionKey({
  places,
  pinned,
  onPin,
  onFocus,
  narrow,
}: {
  places: Placed[];
  pinned: Region | null;
  onPin: (region: Region) => void;
  onFocus: (region: Region | null) => void;
  narrow: boolean;
}): ReactElement {
  const shares = useMemo(() => {
    const total = places.reduce((sum, place) => sum + place.stake, 0) || 1;
    const of = (keep: (place: Placed) => boolean) =>
      places.filter(keep).reduce((sum, place) => sum + place.stake, 0) / total;
    return {
      regions: REGIONS.filter((region) => places.some((place) => place.region === region)).map((region) => ({
        region,
        share: of((place) => place.region === region),
      })),
      unplaced: of((place) => place.region === null),
    };
  }, [places]);
  return (
    <div className="lp-keys">
      {shares.regions.map(({ region, share }) => (
        <button
          key={region}
          type="button"
          className={`lp-key${pinned === region ? " is-on" : ""}`}
          aria-pressed={pinned === region}
          aria-label={`${REGION_NAMES[region]} ${percent(share)}`}
          title={narrow ? REGION_NAMES[region] : undefined}
          style={{ "--lp-c": colour(region) } as CSSProperties}
          onMouseEnter={() => onFocus(region)}
          onMouseLeave={() => onFocus(null)}
          onClick={() => onPin(region)}
        >
          <i className="lp-swatch" />
          {narrow ? REGION_SHORT[region] : REGION_NAMES[region]} {percent(share)}
        </button>
      ))}
      {places.some((place) => place.region === null) && (
        <span className="lp-key is-static" title={narrow ? "no location" : undefined}>
          <i className="lp-swatch is-unplaced" />
          {narrow ? "no loc." : "no location"} {percent(shares.unplaced)}
        </span>
      )}
    </div>
  );
}

export function LeaderPathCard(): ReactElement {
  const store = useStore();
  const requests = useRequests();
  const epoch = store.get("epoch", "new") ?? null;
  const epochNumber = epoch?.epoch;
  // A new epoch asks at once and keeps asking until the reply is for it.
  const reply = usePolledRequest("cluster.path", POLL_MS, epochNumber, (got) => epochNumber === undefined || got.epoch >= epochNumber);
  const completed = store.get("summary", "completed_slot");
  const slotNanos = store.get("summary", "observed_slot_duration_nanos") ?? store.get("summary", "estimated_slot_duration_nanos");
  const narrow = useMedia("(max-width: 699px)");
  const [pinned, setPinned] = useState<Region | null>(null);
  const wideMap = useMedia("(min-width: 1400px)");
  const [stripRead, setStripRead] = useState<string | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const places = useMemo(() => (reply ? placeLeaders(reply) : []), [reply]);
  useEffect(() => {
    void requests.loadDisplays().catch(() => {});
  }, [requests]);

  const ready = reply !== null && epoch !== null && reply.epoch === epoch.epoch && epoch.turns.length > 0;
  if (!ready || completed == null) {
    return (
      <section className="fold is-open is-fixed lp-shell" aria-label="Leader Path">
        <h2 className="fold-title">Leader Path</h2>
        <p className="lp-gathering">Gathering where this epoch's leaders sit.</p>
      </section>
    );
  }
  const nowSlot = Math.max(epoch.start_slot, Math.min(epoch.end_slot, completed + 1));
  const offset = nowSlot - epoch.start_slot;
  const now: Now = {
    turn: Math.min(epoch.turns.length - 1, Math.floor(offset / SLOTS_PER_TURN)),
    slotInTurn: offset % SLOTS_PER_TURN,
    slotMillis: slotNanos ? slotNanos / 1e6 : 400,
    nowSlot,
  };
  const nameOf = (key: string) => store.nameOf(key) ?? shortKey(key, 4, 4);
  const current = places[epoch.turns[now.turn] ?? -1];
  const [start, end] = groupAt(epoch.turns, places, now.turn);
  // Hover dims without a render; leaving puts back the pinned region.
  const focus = (region: Region | null) => {
    const element = wrap.current;
    if (!element) return;
    const shown = region ?? pinned;
    if (shown) element.dataset.focus = shown;
    else delete element.dataset.focus;
  };
  const pin = (region: Region) => setPinned((held) => (held === region ? null : region));

  const chip = (
    <h2 className="lp-chip" style={{ "--lp-c": colour(current?.region ?? null) } as CSSProperties}>
      <i className="lp-chip-dot" />
      <LeadingLine
        name={continentName(current?.continent ?? null) ?? "no location"}
        turns={
          now.turn - start >= GROUP_SCAN || end - now.turn >= GROUP_SCAN
            ? `· ${GROUP_SCAN}+ turns here`
            : `· turn ${now.turn - start + 1} of ${end - start} here`
        }
      />
    </h2>
  );

  const key = <RegionKey places={places} pinned={pinned} onPin={pin} onFocus={focus} narrow={narrow} />;

  const body = (
    <div className="lp" ref={wrap} data-region={regionAttr(current?.region ?? null)} data-focus={pinned ?? undefined}>
      <div className="lp-top">
        <MapPanel
          epoch={epoch}
          places={places}
          now={now}
          nameOf={nameOf}
          pinned={pinned}
          head={chip}
          strip={<Ribbon epoch={epoch} places={places} now={now} nameOf={nameOf} narrow={narrow} onRead={setStripRead} />}
          stripRead={stripRead}
          legend={wideMap ? key : null}
        />
        <section className="card lp-side">
          <HandoffNow epoch={epoch} places={places} turn={now.turn} nameOf={nameOf} />
          <NextLeaders epoch={epoch} places={places} now={now} nameOf={nameOf} pinned={pinned} onClear={() => setPinned(null)} />
        </section>
      </div>
      <div className="lp-under">
        {!wideMap && key}
        <Tiles figures={reply.figures} turn={now.turn} turns={epoch.turns.length} />
      </div>
    </div>
  );
  return (
    <section className="fold is-open is-fixed lp-shell" aria-label="Leader Path">
      {body}
    </section>
  );
}
