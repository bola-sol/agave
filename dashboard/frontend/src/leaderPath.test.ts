import { describe, expect, it } from "vitest";
import {
  LEADING_NAMES,
  arcPaths,
  continentName,
  fitRows,
  groupAt,
  hopText,
  km,
  mergeDots,
  nextTurns,
  percent,
  placeLeaders,
  project,
  regionOf,
  ribbonRuns,
  ribbonTurns,
  sameCity,
  sparkLine,
  type Placed,
} from "./leaderPath";
import type { LeaderPath } from "./types";

function reply(rows: { source: number; continent: string | null; country: string | null; city: number | null; at: [number, number] | null; stake: number }[]): LeaderPath {
  return {
    epoch: 7,
    cities: [
      { name: "Frankfurt", country: "DE", lat: 50.11, lon: 8.68 },
      { name: "Amsterdam", country: "NL", lat: 52.37, lon: 4.9 },
      { name: "Tokyo", country: "JP", lat: 35.69, lon: 139.69 },
    ],
    source: rows.map((row) => row.source),
    continent: rows.map((row) => row.continent),
    country: rows.map((row) => row.country),
    city: rows.map((row) => row.city),
    lat: rows.map((row) => row.at?.[0] ?? null),
    lon: rows.map((row) => row.at?.[1] ?? null),
    stake: rows.map((row) => row.stake),
    figures: {
      handoffs: 0,
      hops: 0,
      mean_hop_km: null,
      region_pairs: 0,
      region_share: null,
      city_pairs: 0,
      city_share: null,
      bins: { hop: [], region: [], city: [] },
    },
  };
}

const PLACES: Placed[] = placeLeaders(
  reply([
    { source: 2, continent: "EU", country: "DE", city: 0, at: [50.11, 8.68], stake: 50 },
    { source: 2, continent: "EU", country: "NL", city: 1, at: [52.37, 4.9], stake: 30 },
    { source: 2, continent: "AS", country: "JP", city: 2, at: [35.69, 139.69], stake: 10 },
    { source: 1, continent: "NA", country: "US", city: null, at: [39.54, -97.48], stake: 5 },
    { source: 3, continent: "EU", country: "DE", city: 0, at: [50.2, 8.7], stake: 5 },
    { source: 0, continent: null, country: null, city: null, at: null, stake: 0 },
  ]),
);

describe("leader path", () => {
  it("measures great circles as the server does", () => {
    expect(km([50.11, 8.68], [50.11, 8.68])).toBe(0);
    expect(Math.abs((km([50.11, 8.68], [52.37, 4.9]) ?? 0) - 364)).toBeLessThan(2);
    expect(Math.abs((km([51.51, -0.13], [40.71, -74.01]) ?? 0) - 5570)).toBeLessThan(10);
    expect(Math.abs((km([0, 0], [0, 180]) ?? 0) - 20015)).toBeLessThan(1);
    expect(km(null, [0, 0])).toBeNull();
  });

  it("buckets continents into the four colours", () => {
    expect(["EU", "NA", "AS", "SA", "OC", "AF"].map(regionOf)).toEqual(["eu", "na", "as", "sa", "other", "other"]);
    expect(regionOf(null)).toBeNull();
    expect(["OC", "AF", "XX"].map(continentName)).toEqual(["Oceania", "Africa", "XX"]);
    expect(["EU", "NA", "AS", "SA", "OC", "AF", "AN"].every((code) => LEADING_NAMES.includes(continentName(code) ?? ""))).toBe(true);
    expect(LEADING_NAMES).toContain("no location");
    expect([0, 0.004, 0.006, null].map(percent)).toEqual(["0%", "<1%", "1%", "—"]);
  });

  it("places and labels leaders", () => {
    expect(PLACES[0]).toMatchObject({ region: "eu", label: "Frankfurt, DE", registered: false, city: 0 });
    expect(PLACES[3]).toMatchObject({ region: "na", label: "US", point: null, xy: project(39.54, -97.48) });
    expect(PLACES[4]?.registered).toBe(true);
    expect(PLACES[5]).toMatchObject({ region: null, label: "" });
    expect(project(84, -180)).toEqual([0, 0]);
    expect(project(-60, 180)).toEqual([1000, 400]);
  });

  it("finds one city by entry or by distance", () => {
    const [frankfurt, amsterdam, , country, registered, none] = PLACES as [Placed, Placed, Placed, Placed, Placed, Placed];
    expect(sameCity(frankfurt, frankfurt)).toBe(true);
    expect(sameCity(frankfurt, amsterdam)).toBe(false);
    expect(sameCity(registered, frankfurt)).toBe(true);
    expect(sameCity(registered, amsterdam)).toBe(false);
    expect(sameCity(country, frankfurt)).toBeNull();
    expect(hopText(frankfurt, registered)).toBe("same city");
    expect(hopText(frankfurt, amsterdam)).toBe("364 km");
    expect(hopText(frankfurt, frankfurt)).toBe("same leader");
    expect(hopText(country, frankfurt)).toBe("no city");
    expect(hopText(country, none)).toBe("no location");
    expect(hopText(frankfurt, none)).toBe("no location");
    expect(hopText(undefined, none)).toBe("—");
  });

  it("groups turns by continent and folds repeat turns", () => {
    const turns = [0, 0, 1, 4, 2, 2, 3, 0];
    expect(groupAt(turns, PLACES, 0)).toEqual([0, 4]);
    expect(groupAt(turns, PLACES, 3)).toEqual([0, 4]);
    expect(groupAt(turns, PLACES, 5)).toEqual([4, 6]);
    expect(groupAt(turns, PLACES, 7)).toEqual([7, 8]);
    expect(nextTurns(turns, 0, 9)).toEqual([0, 2, 3, 4, 6, 7]);
    expect(nextTurns(turns, 1, 2)).toEqual([1, 2]);
    expect(nextTurns(turns, 0, 9, (leader) => PLACES[leader]?.region === "eu")).toEqual([0, 2, 3, 7]);
  });

  it("fits whole Next Leaders rows to the list height", () => {
    expect(fitRows(30)).toBe(3);
    expect(fitRows(286)).toBe(9);
    expect(fitRows(285)).toBe(8);
    expect(fitRows(414)).toBe(13);
  });

  it("draws a hop across the map's edge from both sides", () => {
    expect(arcPaths([100, 100], [200, 100])).toHaveLength(1);
    const wrapped = arcPaths([950, 150], [30, 160]);
    expect(wrapped).toHaveLength(2);
    expect(wrapped[0]).toMatch(/ 1030,160$/);
    expect(wrapped[1]).toMatch(/^M-50,150/);
  });

  it("merges leaders at one point into one dot", () => {
    const twice = placeLeaders(
      reply([
        { source: 2, continent: "EU", country: "DE", city: 0, at: [50.11, 8.68], stake: 2 },
        { source: 2, continent: "EU", country: "DE", city: 0, at: [50.11, 8.68], stake: 3 },
        { source: 2, continent: "AS", country: "JP", city: 2, at: [35.69, 139.69], stake: 9 },
      ]),
    );
    const dots = mergeDots(twice);
    expect(dots.map((dot) => [dot.stake, dot.leaders])).toEqual([
      [9, [2]],
      [5, [0, 1]],
    ]);
  });

  it("runs the ribbon by continent and stops at the epoch's end", () => {
    const turns = [0, 1, 2, 2, 3];
    expect(ribbonRuns(turns, PLACES, 0, 7).map((run) => [run.start, run.length, run.region, run.beyond])).toEqual([
      [0, 2, "eu", false],
      [2, 2, "as", false],
      [4, 1, "na", false],
      [5, 2, null, true],
    ]);
    expect(ribbonTurns(400, false)).toBe(113);
    expect(ribbonTurns(200, false)).toBe(225);
    expect(ribbonTurns(200, true)).toBe(100);
    expect(ribbonTurns(10_000, false)).toBe(30);
    expect(ribbonTurns(390, false)).toBe(ribbonTurns(415, false));
  });

  it("draws sparklines over gaps with a marker at now", () => {
    expect(sparkLine([1], 0)).toEqual({ points: "", marker: null });
    const line = sparkLine([1, null, 3, 2], 1, 120, 36);
    expect(line.points.split(" ")).toHaveLength(3);
    expect(line.marker).toEqual([3, 32]);
  });
});
