// Leader Path: places, groups, hops and map geometry from a `cluster.path` reply and the epoch's turns.
import { LAND_HEIGHT, LAND_NORTH, LAND_WIDTH } from "./landPath";
import type { LeaderPath } from "./types";

export type Region = "eu" | "na" | "as" | "sa" | "other";
export const REGIONS: readonly Region[] = ["eu", "na", "as", "sa", "other"];
export const REGION_NAMES: Record<Region, string> = {
  eu: "Europe",
  na: "North America",
  as: "Asia",
  sa: "South America",
  other: "Elsewhere",
};
/** The filter keys on narrow screens. */
export const REGION_SHORT: Record<Region, string> = {
  eu: "Europe",
  na: "N. Am.",
  as: "Asia",
  sa: "S. Am.",
  other: "Other",
};
/** "Elsewhere" groups the smaller continents; the leading chip names each. */
const CONTINENT_NAMES: Record<string, string> = {
  EU: "Europe",
  NA: "North America",
  AS: "Asia",
  SA: "South America",
  OC: "Oceania",
  AF: "Africa",
  AN: "Antarctica",
};

/** Every name the leading chip can show, so it can hold the widest. */
export const LEADING_NAMES: readonly string[] = [...Object.values(CONTINENT_NAMES), "no location"];

export function continentName(continent: string | null): string | null {
  return continent === null ? null : (CONTINENT_NAMES[continent] ?? continent);
}

export const SLOTS_PER_TURN = 4;
/** Two registered points, or one and a city's point, this close are one city. */
export const SAME_CITY_KM = 50;
/** A group is scanned this far each way, so a long stretch in one region stays cheap. */
export const GROUP_SCAN = 64;
const EARTH_RADIUS_KM = 6371;
const COUNTRY_ONLY = 1;
const REGISTERED = 3;

type LatLon = readonly [number, number];
type Xy = readonly [number, number];

export interface Placed {
  region: Region | null;
  /** Groups break where this changes; null for a leader with no country. */
  continent: string | null;
  /** What hops are measured from; null for a leader placed by country alone. */
  point: LatLon | null;
  /** Where the map draws it. */
  xy: Xy | null;
  registered: boolean;
  city: number | null;
  cityPoint: LatLon | null;
  /** "City, CC", "CC", or empty. */
  label: string;
  stake: number;
}

export function regionOf(continent: string | null): Region | null {
  if (continent === null) return null;
  if (continent === "EU") return "eu";
  if (continent === "NA") return "na";
  if (continent === "AS") return "as";
  if (continent === "SA") return "sa";
  return "other";
}

export function km(a: LatLon | null, b: LatLon | null): number | null {
  if (!a || !b) return null;
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b[0] - a[0]) * rad) / 2) ** 2 +
    Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(((b[1] - a[1]) * rad) / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Equirectangular, matching the land outline. */
export function project(lat: number, lon: number): Xy {
  const scale = LAND_WIDTH / 360;
  const y = Math.max(0, Math.min(LAND_HEIGHT, (LAND_NORTH - lat) * scale));
  return [Math.round((lon + 180) * scale * 10) / 10, Math.round(y * 10) / 10];
}

export function placeLeaders(reply: LeaderPath): Placed[] {
  return reply.source.map((source, at) => {
    const lat = reply.lat[at] ?? null;
    const lon = reply.lon[at] ?? null;
    const drawn: LatLon | null = lat !== null && lon !== null ? [lat, lon] : null;
    const cityAt = reply.city[at] ?? null;
    const city = cityAt === null ? null : (reply.cities[cityAt] ?? null);
    const country = reply.country[at] ?? null;
    const continent = reply.continent[at] ?? null;
    return {
      region: regionOf(continent),
      continent,
      point: source === COUNTRY_ONLY ? null : drawn,
      xy: drawn ? project(drawn[0], drawn[1]) : null,
      registered: source === REGISTERED,
      city: city ? cityAt : null,
      cityPoint: city ? [city.lat, city.lon] : null,
      label: city ? `${city.name}, ${city.country}` : (country ?? ""),
      stake: reply.stake[at] ?? 0,
    };
  });
}

/** Whether two leaders sit in one city; null where either has nothing to compare. */
export function sameCity(a: Placed, b: Placed): boolean | null {
  if (a.registered && b.registered) {
    const d = km(a.point, b.point);
    return d === null ? null : d < SAME_CITY_KM;
  }
  if (!a.registered && !b.registered) return a.city === null || b.city === null ? null : a.city === b.city;
  const d = a.registered ? km(a.point, b.cityPoint) : km(a.cityPoint, b.point);
  return d === null ? null : d < SAME_CITY_KM;
}

/** The hop into a leader from the one before, as the list and handoff block word it. */
export function hopText(from: Placed | undefined, to: Placed | undefined): string {
  if (!from || !to) return "—";
  if (from === to) return "same leader";
  if (sameCity(from, to)) return "same city";
  const d = km(from.point, to.point);
  if (d === null && from.xy && to.xy) return "no city";
  return d === null ? "no location" : `${Math.round(d).toLocaleString("en-US")} km`;
}

/** The run of turns around `at` whose leaders share a continent, as [start, end). */
export function groupAt(turns: readonly number[], places: readonly Placed[], at: number): [number, number] {
  const key = (turn: number) => places[turns[turn] ?? -1]?.continent ?? null;
  const own = key(at);
  let start = at;
  while (start > 0 && at - start < GROUP_SCAN && key(start - 1) === own) start -= 1;
  let end = at + 1;
  while (end < turns.length && end - at < GROUP_SCAN && key(end) === own) end += 1;
  return [start, end];
}

/** One Next Leaders row and the gap under it, in px. */
const ROW_PITCH = 32;

/** Whole Next Leaders rows that fit a list `height` px tall, at least three. */
export function fitRows(height: number): number {
  return Math.max(3, Math.floor((height + 2) / ROW_PITCH));
}

/** Turn indexes from `from` on, a leader's repeat turns folded into its first, up to `limit`. */
export function nextTurns(
  turns: readonly number[],
  from: number,
  limit: number,
  keep: (leader: number) => boolean = () => true,
): number[] {
  const out: number[] = [];
  for (let at = Math.max(0, from); at < turns.length && out.length < limit; at += 1) {
    const leader = turns[at] ?? -1;
    if (at > from && leader === turns[at - 1]) continue;
    if (keep(leader)) out.push(at);
  }
  return out;
}

/** A quadratic arc from `a` to `b`, bowed to one side; one point on the arc at `t`. */
export function arcControl(a: Xy, b: Xy): Xy {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  return [(a[0] + b[0]) / 2 + dy * 0.18, (a[1] + b[1]) / 2 - Math.abs(dx) * 0.18];
}

const fixed = (value: number) => Math.round(value * 10) / 10;

/** The shorter way round: a hop across the map's edge is drawn twice, once from each side. */
export function arcPaths(a: Xy, b: Xy): string[] {
  const path = (from: Xy, to: Xy) => {
    const control = arcControl(from, to);
    return `M${fixed(from[0])},${fixed(from[1])}Q${fixed(control[0])},${fixed(control[1])} ${fixed(to[0])},${fixed(to[1])}`;
  };
  const dx = b[0] - a[0];
  if (Math.abs(dx) <= LAND_WIDTH / 2) return [path(a, b)];
  const shift = dx > 0 ? -LAND_WIDTH : LAND_WIDTH;
  return [path(a, [b[0] + shift, b[1]]), path([a[0] - shift, a[1]], b)];
}

export interface Dot {
  xy: Xy;
  stake: number;
  region: Region | null;
  /** Leader indexes at this point. */
  leaders: number[];
}

/** Leaders at one point drawn as one dot, largest first so small ones sit on top. */
export function mergeDots(places: readonly Placed[]): Dot[] {
  const byPoint = new Map<string, Dot>();
  places.forEach((place, at) => {
    if (!place.xy) return;
    const key = `${place.xy[0]},${place.xy[1]}`;
    const held = byPoint.get(key);
    if (held) {
      held.stake += place.stake;
      held.leaders.push(at);
    } else {
      byPoint.set(key, { xy: place.xy, stake: place.stake, region: place.region, leaders: [at] });
    }
  });
  return [...byPoint.values()].sort((a, b) => b.stake - a.stake);
}

export function dotRadius(stake: number, most: number): number {
  return 2.5 + 7 * Math.sqrt(most > 0 ? stake / most : 0);
}

export interface Centre {
  x: number;
  y: number;
  r: number;
}

/** Each region's stake-weighted centre and a glow radius reaching its larger validators. */
export function regionCentres(places: readonly Placed[]): Partial<Record<Region, Centre>> {
  const total = places.reduce((sum, place) => sum + place.stake, 0) || 1;
  const out: Partial<Record<Region, Centre>> = {};
  for (const region of REGIONS) {
    const members = places.filter((place) => place.region === region && place.xy);
    const weight = members.reduce((sum, place) => sum + place.stake, 0);
    if (members.length === 0 || weight === 0) continue;
    const x = members.reduce((sum, place) => sum + (place.xy?.[0] ?? 0) * place.stake, 0) / weight;
    const y = members.reduce((sum, place) => sum + (place.xy?.[1] ?? 0) * place.stake, 0) / weight;
    const far = Math.max(
      0,
      ...members
        .filter((place) => place.stake / total >= 0.01)
        .map((place) => Math.hypot((place.xy?.[0] ?? x) - x, (place.xy?.[1] ?? y) - y)),
    );
    out[region] = { x: fixed(x), y: fixed(y), r: Math.round(Math.min(220, Math.max(60, far + 40))) };
  }
  return out;
}

export interface Run {
  start: number;
  length: number;
  region: Region | null;
  /** Past the epoch's last turn. */
  beyond: boolean;
}

/** Turns `from` to `to` (end excluded) as runs of one continent; the epoch's end closes a run. */
export function ribbonRuns(turns: readonly number[], places: readonly Placed[], from: number, to: number): Run[] {
  const runs: Run[] = [];
  const key = (turn: number) => (turn < 0 || turn >= turns.length ? "beyond" : (places[turns[turn] ?? -1]?.continent ?? "none"));
  let at = from;
  while (at < to) {
    const own = key(at);
    let end = at + 1;
    while (end < to && key(end) === own) end += 1;
    const leader = turns[at];
    runs.push({
      start: at,
      length: end - at,
      region: own === "beyond" || leader === undefined ? null : (places[leader]?.region ?? null),
      beyond: own === "beyond",
    });
    at = end;
  }
  return runs;
}

/** The slot time the ribbon is laid out by, taken to 50 ms so a jittering measure holds it still. */
export function ribbonSlotMillis(slotMillis: number): number {
  return Math.max(50, Math.round(slotMillis / 50) * 50);
}

/** Turns in the ribbon: about three minutes of turns, fewer on a phone. */
export function ribbonTurns(slotMillis: number, narrow: boolean): number {
  const turns = Math.round(180_000 / (SLOTS_PER_TURN * ribbonSlotMillis(slotMillis)));
  return Math.max(30, Math.min(narrow ? 100 : 240, turns));
}

/** A sparkline over values with gaps; the marker sits at `at`, or the last value before it. */
export function sparkLine(
  values: readonly (number | null)[],
  at: number,
  width = 120,
  height = 36,
): { points: string; marker: Xy | null } {
  const held = values.filter((value): value is number => value !== null);
  if (held.length < 2) return { points: "", marker: null };
  const low = Math.min(...held);
  const span = Math.max(...held) - low || 1;
  const xOf = (index: number) => fixed((index / Math.max(1, values.length - 1)) * (width - 6) + 3);
  const yOf = (value: number) => fixed(height - 4 - ((value - low) / span) * (height - 8));
  let points = "";
  let marker: Xy | null = null;
  values.forEach((value, index) => {
    if (value === null) return;
    points += `${points ? " " : ""}${xOf(index)},${yOf(value)}`;
    if (index <= at) marker = [xOf(index), yOf(value)];
  });
  return { points, marker };
}

export function percent(share: number | null): string {
  if (share === null) return "—";
  return share > 0 && share < 0.005 ? "<1%" : `${Math.round(share * 100)}%`;
}
