//! Leader Path: where each of the epoch's scheduled leaders sits and how far the schedule's turns
//! hop. Drawn from whatever schedule the bank holds; nothing here reorders it.

use {
    super::{Collector, Replies, WANTED_FOR_MILLIS, json_or_null},
    crate::{bank_view::BankView, geoip},
    serde::Serialize,
    solana_clock::Epoch,
    solana_pubkey::Pubkey,
    std::{
        collections::HashMap,
        str::FromStr,
        sync::{Arc, atomic::Ordering},
    },
};

const GATHER_EVERY_MILLIS: u64 = 30_000;

/// The vote state version tag whose account carries a location: tag 4, the layout after V4
/// (SIMD-0674 draft).
const LOCATED_VERSION: u32 = 4;
/// Byte offset of the location's three i32 LE ECEF metres in such an account.
const LOCATION_OFFSET: usize = 132;
const LOCATION_END: usize = LOCATION_OFFSET + 12;

/// Two registered points this close, or one this close to a city's point, are one city.
const SAME_CITY_KM: f64 = 50.0;
const EARTH_RADIUS_KM: f64 = 6371.0;

/// Sparkline spans across the epoch's turns.
pub(super) const BINS: usize = 120;

/// Russia east of this longitude counts as Asia.
const URALS_LON: f64 = 60.0;

/// How a leader was placed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u8)]
pub enum Source {
    Unplaced = 0,
    Country = 1,
    City = 2,
    Registered = 3,
}

/// One leader's place.
#[derive(Debug, Clone, PartialEq)]
pub struct Place {
    pub source: Source,
    pub country: Option<&'static str>,
    pub continent: Option<&'static str>,
    /// The embedded table's city id.
    pub city: Option<u16>,
    pub point: Option<(f64, f64)>,
    /// The city's own point, kept beside a registered point for the mixed same-city test.
    pub city_point: Option<(f64, f64)>,
}

impl Place {
    const UNPLACED: Place = Place {
        source: Source::Unplaced,
        country: None,
        continent: None,
        city: None,
        point: None,
        city_point: None,
    };
}

/// The location a located vote account registered; none for another version or all zeros.
pub fn registered_point(data: &[u8]) -> Option<[i32; 3]> {
    let version = u32::from_le_bytes(*data.first_chunk::<4>()?);
    if version != LOCATED_VERSION {
        return None;
    }
    let (xyz, _) = data.get(LOCATION_OFFSET..LOCATION_END)?.as_chunks::<4>();
    let point = [
        i32::from_le_bytes(*xyz.first()?),
        i32::from_le_bytes(*xyz.get(1)?),
        i32::from_le_bytes(*xyz.get(2)?),
    ];
    (point != [0; 3]).then_some(point)
}

/// WGS84 latitude and longitude in degrees of an ECEF point in metres.
pub fn lat_lon([x, y, z]: [i32; 3]) -> (f64, f64) {
    const A: f64 = 6_378_137.0;
    const E2: f64 = 6.694_379_990_14e-3;
    let (x, y, z) = (f64::from(x), f64::from(y), f64::from(z));
    let p = x.hypot(y);
    let mut lat = z.atan2(p * (1.0 - E2));
    for _ in 0..5 {
        let n = A / (1.0 - E2 * lat.sin().powi(2)).sqrt();
        lat = (z + E2 * n * lat.sin()).atan2(p);
    }
    (lat.to_degrees(), y.atan2(x).to_degrees())
}

/// Great-circle distance in kilometres.
pub fn haversine_km(a: (f64, f64), b: (f64, f64)) -> f64 {
    let (lat_a, lat_b) = (a.0.to_radians(), b.0.to_radians());
    let h = ((lat_b - lat_a) / 2.0).sin().powi(2)
        + lat_a.cos() * lat_b.cos() * ((b.1 - a.1).to_radians() / 2.0).sin().powi(2);
    2.0 * EARTH_RADIUS_KM * h.sqrt().min(1.0).asin()
}

/// A country's continent, with Russia east of the Urals in Asia.
fn continent_at(country: &str, point: Option<(f64, f64)>) -> Option<&'static str> {
    if country == "RU" && point.is_some_and(|(_, lon)| lon > URALS_LON) {
        return Some("AS");
    }
    geoip::continent(country)
}

/// A registered point first, then the gossip address's city, then its country.
pub fn place(
    registered: Option<[i32; 3]>,
    city: Option<&geoip::City>,
    country: Option<&'static str>,
) -> Place {
    let city_point = city.map(|city| (city.lat, city.lon));
    let (source, point) = match (registered, city_point) {
        (Some(xyz), _) => (Source::Registered, Some(lat_lon(xyz))),
        (None, Some(point)) => (Source::City, Some(point)),
        (None, None) if country.is_some() => (Source::Country, None),
        (None, None) => return Place::UNPLACED,
    };
    Place {
        source,
        country,
        continent: country.and_then(|country| continent_at(country, point)),
        city: city.map(|city| city.id),
        point,
        city_point,
    }
}

/// Where the map draws a leader: its point, else one inside its country, which no figure measures.
fn drawn_at(place: &Place) -> Option<(f64, f64)> {
    place
        .point
        .or_else(|| place.country.and_then(geoip::country_point))
}

/// Whether two leaders sit in one city; none where either has no city or point to compare.
fn same_city(a: &Place, b: &Place) -> Option<bool> {
    let registered = |place: &Place| place.source == Source::Registered;
    match (registered(a), registered(b)) {
        (true, true) => Some(haversine_km(a.point?, b.point?) < SAME_CITY_KM),
        (false, false) => Some(a.city? == b.city?),
        (true, false) => Some(haversine_km(a.point?, b.city_point?) < SAME_CITY_KM),
        (false, true) => Some(haversine_km(a.city_point?, b.point?) < SAME_CITY_KM),
    }
}

/// Measured handoffs over a span of turns.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Tally {
    hops: u32,
    km: f64,
    region_pairs: u32,
    region_same: u32,
    city_pairs: u32,
    city_same: u32,
}

impl Tally {
    fn add(&mut self, a: &Place, b: &Place) {
        if let (Some(from), Some(to)) = (a.point, b.point) {
            self.hops = self.hops.saturating_add(1);
            self.km += haversine_km(from, to);
        }
        if let (Some(from), Some(to)) = (a.continent, b.continent) {
            self.region_pairs = self.region_pairs.saturating_add(1);
            self.region_same = self.region_same.saturating_add(u32::from(from == to));
        }
        if let Some(same) = same_city(a, b) {
            self.city_pairs = self.city_pairs.saturating_add(1);
            self.city_same = self.city_same.saturating_add(u32::from(same));
        }
    }

    fn mean_km(&self) -> Option<f64> {
        (self.hops > 0).then(|| self.km / f64::from(self.hops))
    }
}

fn share(same: u32, pairs: u32) -> Option<f64> {
    (pairs > 0).then(|| f64::from(same) / f64::from(pairs))
}

/// The epoch's figures over every handoff in its schedule.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Figures {
    /// Turns that pass to a different leader.
    pub handoffs: u32,
    pub hops: u32,
    pub mean_hop_km: Option<f64>,
    pub region_pairs: u32,
    pub region_share: Option<f64>,
    pub city_pairs: u32,
    pub city_share: Option<f64>,
    pub bins: Bins,
}

/// Each figure per equal span of the epoch's turns; null where nothing was measured.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Bins {
    pub hop: Vec<Option<f64>>,
    pub region: Vec<Option<f64>>,
    pub city: Vec<Option<f64>>,
}

/// Consecutive turns by one leader are no handoff and are skipped.
pub fn figures(turns: &[u16], places: &[Place]) -> Figures {
    let bins = BINS.min(turns.len()).max(1);
    let mut spans = vec![Tally::default(); bins];
    let mut whole = Tally::default();
    let mut handoffs: u32 = 0;
    for (at, pair) in turns.windows(2).enumerate() {
        let [from, to] = [pair[0], pair[1]];
        if from == to {
            continue;
        }
        handoffs = handoffs.saturating_add(1);
        let (Some(a), Some(b)) = (places.get(usize::from(from)), places.get(usize::from(to)))
        else {
            continue;
        };
        whole.add(a, b);
        // The handoff into turn `at + 1`, binned by that turn.
        let bin = at
            .saturating_add(1)
            .saturating_mul(bins)
            .checked_div(turns.len())
            .unwrap_or(0)
            .min(bins.saturating_sub(1));
        if let Some(span) = spans.get_mut(bin) {
            span.add(a, b);
        }
    }
    Figures {
        handoffs,
        hops: whole.hops,
        mean_hop_km: whole.mean_km().map(|km| km.round()),
        region_pairs: whole.region_pairs,
        region_share: share(whole.region_same, whole.region_pairs).map(round3),
        city_pairs: whole.city_pairs,
        city_share: share(whole.city_same, whole.city_pairs).map(round3),
        bins: Bins {
            hop: spans
                .iter()
                .map(|span| span.mean_km().map(f64::round))
                .collect(),
            region: spans
                .iter()
                .map(|span| share(span.region_same, span.region_pairs).map(round3))
                .collect(),
            city: spans
                .iter()
                .map(|span| share(span.city_same, span.city_pairs).map(round3))
                .collect(),
        },
    }
}

fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

fn round3(value: f64) -> f64 {
    (value * 1000.0).round() / 1000.0
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct CityRow {
    name: &'static str,
    country: &'static str,
    lat: f64,
    lon: f64,
}

/// One column per field, each parallel to that epoch's `epoch.new` leaders.
#[derive(Debug, Clone, PartialEq, Serialize)]
struct LeaderPath {
    epoch: Epoch,
    /// The cities the leaders are in; `city` indexes this list.
    cities: Vec<CityRow>,
    source: Vec<u8>,
    continent: Vec<Option<&'static str>>,
    country: Vec<Option<&'static str>>,
    city: Vec<Option<usize>>,
    /// Where the map draws each leader; for `Source::Country`, a point inside the country.
    lat: Vec<Option<f64>>,
    lon: Vec<Option<f64>>,
    stake: Vec<u64>,
    figures: Figures,
}

impl Replies {
    /// Notes the ask and returns the held reply; null after a lapse until the next gather.
    /// `None` on a poisoned lock.
    pub fn ask_leader_path(&self, now_millis: u64) -> Option<Arc<str>> {
        let before = self.leader_path_wanted.swap(now_millis, Ordering::Relaxed);
        let mut held = self.leader_path.write().ok()?;
        if now_millis.saturating_sub(before) > WANTED_FOR_MILLIS {
            *held = Arc::from("null");
        }
        Some(held.clone())
    }
}

impl Collector {
    /// While a page asks: at once after a lapse or a new epoch, then every thirty seconds.
    pub(super) fn leader_path_due(&self, now_millis: u64, epoch: Epoch) -> bool {
        let wanted = self.replies.leader_path_wanted.load(Ordering::Relaxed);
        now_millis.saturating_sub(wanted) <= WANTED_FOR_MILLIS
            && (now_millis.saturating_sub(self.leader_path_made) >= GATHER_EVERY_MILLIS
                || self.leader_path_epoch != Some(epoch))
    }

    pub(super) fn collect_leader_path(&mut self, bank: &dyn BankView) {
        let epoch = bank.epoch();
        let epochs = self.epochs.read().unwrap();
        let Some(info) = epochs
            .iter()
            .find(|info| info.epoch == epoch && !info.turns.is_empty())
        else {
            return;
        };
        let mut staked: HashMap<Pubkey, u64> = HashMap::new();
        // Of an identity's located vote accounts, the one with the most stake; ties to the lowest
        // address.
        let mut registered: HashMap<Pubkey, (u64, Pubkey, [i32; 3])> = HashMap::new();
        bank.for_each_epoch_vote_account(epoch, &mut |account| {
            let (vote, stake) = (account.vote, account.stake);
            let held = staked.entry(*account.identity).or_default();
            *held = held.saturating_add(stake);
            let Some(point) = registered_point(account.data) else {
                return;
            };
            let entry = (stake, *vote, point);
            registered
                .entry(*account.identity)
                .and_modify(|held| {
                    if (stake, std::cmp::Reverse(*vote)) > (held.0, std::cmp::Reverse(held.1)) {
                        *held = entry;
                    }
                })
                .or_insert(entry);
        });
        // A mirror passes no accounts; its rank map holds each ranked identity's stake.
        if staked.is_empty()
            && bank.is_alpenglow()
            && let Some(epoch_stakes) = bank.epoch_stakes(epoch)
        {
            for rank in 0..epoch_stakes.ranks.len() {
                if let Some(entry) = epoch_stakes.ranks.entry(rank) {
                    staked.insert(entry.identity, entry.stake);
                }
            }
        }
        if staked.is_empty() {
            return;
        }
        let gossip: HashMap<Pubkey, std::net::IpAddr> = self
            .src
            .all_peers()
            .into_iter()
            .map(|(contact, _)| contact)
            .chain(std::iter::once(self.src.my_contact()))
            .filter_map(|contact| Some((contact.pubkey, contact.gossip?.ip())))
            .collect();

        let places: Vec<(Place, u64)> = info
            .leaders
            .iter()
            .map(|identity| {
                let Ok(key) = Pubkey::from_str(identity) else {
                    return (Place::UNPLACED, 0);
                };
                let ip = gossip.get(&key);
                let place = place(
                    registered.get(&key).map(|(_, _, point)| *point),
                    ip.and_then(|ip| geoip::city(*ip)),
                    ip.and_then(|ip| geoip::country(*ip)),
                );
                (place, staked.get(&key).copied().unwrap_or(0))
            })
            .collect();
        let drawn: Vec<Option<(f64, f64)>> =
            places.iter().map(|(place, _)| drawn_at(place)).collect();
        let only: Vec<Place> = places.iter().map(|(place, _)| place.clone()).collect();
        let figures = figures(&info.turns, &only);
        drop(epochs);

        let mut cities: Vec<CityRow> = Vec::new();
        let mut city_at: HashMap<u16, usize> = HashMap::new();
        let city = places
            .iter()
            .map(|(place, _)| {
                let id = place.city?;
                if let Some(at) = city_at.get(&id) {
                    return Some(*at);
                }
                let found = geoip::city_by_id(id)?;
                let at = cities.len();
                cities.push(CityRow {
                    name: &found.name,
                    country: &found.country,
                    lat: found.lat,
                    lon: found.lon,
                });
                city_at.insert(id, at);
                Some(at)
            })
            .collect();
        let reply = LeaderPath {
            epoch,
            cities,
            source: places.iter().map(|(place, _)| place.source as u8).collect(),
            continent: places.iter().map(|(place, _)| place.continent).collect(),
            country: places.iter().map(|(place, _)| place.country).collect(),
            city,
            lat: drawn
                .iter()
                .map(|at| at.map(|(lat, _)| round2(lat)))
                .collect(),
            lon: drawn
                .iter()
                .map(|at| at.map(|(_, lon)| round2(lon)))
                .collect(),
            stake: places.iter().map(|(_, stake)| *stake).collect(),
            figures,
        };
        self.leader_path_epoch = Some(epoch);
        if let Ok(mut held) = self.replies.leader_path.write() {
            *held = json_or_null(&reply);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// ECEF metres of a point on the ellipsoid, for building test accounts.
    fn ecef(lat: f64, lon: f64) -> [i32; 3] {
        const A: f64 = 6_378_137.0;
        const E2: f64 = 6.694_379_990_14e-3;
        let (lat, lon) = (lat.to_radians(), lon.to_radians());
        let n = A / (1.0 - E2 * lat.sin().powi(2)).sqrt();
        [
            (n * lat.cos() * lon.cos()).round() as i32,
            (n * lat.cos() * lon.sin()).round() as i32,
            (n * (1.0 - E2) * lat.sin()).round() as i32,
        ]
    }

    fn account(version: u32, point: [i32; 3], len: usize) -> Vec<u8> {
        let mut data = vec![0u8; len];
        data[..4].copy_from_slice(&version.to_le_bytes());
        let bytes: Vec<u8> = point.iter().flat_map(|value| value.to_le_bytes()).collect();
        if let Some(slot) = data.get_mut(LOCATION_OFFSET..LOCATION_END) {
            slot.copy_from_slice(&bytes);
        }
        data
    }

    #[test]
    fn test_reads_a_registered_point() {
        let point = [3_915_000, 600_000, 4_870_000];
        assert_eq!(registered_point(&account(4, point, 951)), Some(point));
        assert_eq!(
            registered_point(&account(4, point, LOCATION_END)),
            Some(point)
        );
        assert_eq!(registered_point(&account(4, [0; 3], 951)), None);
        assert_eq!(registered_point(&account(3, point, 951)), None);
        assert_eq!(registered_point(&account(4, point, LOCATION_END - 1)), None);
        assert_eq!(registered_point(&[4, 0, 0]), None);
    }

    #[test]
    fn test_converts_ecef_and_measures_great_circles() {
        for (lat, lon) in [
            (50.11, 8.68),
            (-33.87, 151.21),
            (1.29, 103.85),
            (40.71, -74.01),
        ] {
            let (back_lat, back_lon) = lat_lon(ecef(lat, lon));
            assert!(
                (back_lat - lat).abs() < 1e-4 && (back_lon - lon).abs() < 1e-4,
                "{lat},{lon}"
            );
        }
        let frankfurt = (50.11, 8.68);
        let amsterdam = (52.37, 4.9);
        let new_york = (40.71, -74.01);
        let london = (51.51, -0.13);
        assert_eq!(haversine_km(frankfurt, frankfurt), 0.0);
        assert!((haversine_km(frankfurt, amsterdam) - 364.0).abs() < 2.0);
        assert!((haversine_km(london, new_york) - 5_570.0).abs() < 10.0);
        assert!((haversine_km((0.0, 0.0), (0.0, 180.0)) - 20_015.0).abs() < 1.0);
    }

    fn city(id: u16, lat: f64, lon: f64) -> geoip::City {
        geoip::City {
            id,
            name: String::new(),
            country: String::new(),
            lat,
            lon,
        }
    }

    #[test]
    fn test_places_by_registered_point_then_city_then_country() {
        let frankfurt = city(1, 50.11, 8.68);
        let registered = place(Some(ecef(52.37, 4.9)), Some(&frankfurt), Some("DE"));
        assert_eq!(registered.source, Source::Registered);
        assert!((registered.point.unwrap().0 - 52.37).abs() < 1e-4);
        assert_eq!(registered.city_point, Some((50.11, 8.68)));
        assert_eq!(
            place(None, Some(&frankfurt), Some("DE")).source,
            Source::City
        );
        let country = place(None, None, Some("DE"));
        assert_eq!(
            (country.source, country.continent, country.point),
            (Source::Country, Some("EU"), None)
        );
        assert_eq!(drawn_at(&country), geoip::country_point("DE"));
        assert_eq!(drawn_at(&registered), registered.point);
        assert_eq!(place(None, None, None), Place::UNPLACED);
        assert_eq!(drawn_at(&Place::UNPLACED), None);
        let novosibirsk = city(2, 55.03, 82.92);
        assert_eq!(
            place(None, Some(&novosibirsk), Some("RU")).continent,
            Some("AS")
        );
        let moscow = city(3, 55.76, 37.62);
        assert_eq!(place(None, Some(&moscow), Some("RU")).continent, Some("EU"));
        assert_eq!(place(None, None, Some("RU")).continent, Some("EU"));
    }

    #[test]
    fn test_one_city_by_point_or_by_name() {
        let frankfurt = city(1, 50.11, 8.68);
        let limburg = city(2, 50.39, 8.06);
        let at_city = |city: &geoip::City| place(None, Some(city), Some("DE"));
        let at_point = |lat, lon| place(Some(ecef(lat, lon)), None, Some("DE"));
        // Neither registered: the same city entry, however close.
        assert_eq!(
            same_city(&at_city(&frankfurt), &at_city(&frankfurt)),
            Some(true)
        );
        assert_eq!(
            same_city(&at_city(&frankfurt), &at_city(&limburg)),
            Some(false)
        );
        // Both registered: within 50 km, either side of the edge.
        let a = at_point(50.11, 8.68);
        let near = at_point(50.11 + 49.5 / 111.2, 8.68);
        let far = at_point(50.11 + 50.5 / 111.2, 8.68);
        assert_eq!(same_city(&a, &near), Some(true));
        assert_eq!(same_city(&a, &far), Some(false));
        // One registered: its point against the other's city point.
        assert_eq!(same_city(&near, &at_city(&frankfurt)), Some(true));
        assert_eq!(same_city(&at_city(&frankfurt), &far), Some(false));
        // Nothing to compare.
        assert_eq!(
            same_city(&place(None, None, Some("DE")), &at_city(&frankfurt)),
            None
        );
        assert_eq!(same_city(&a, &place(None, None, Some("DE"))), None);
    }

    #[test]
    fn test_figures_skip_repeat_turns_and_unplaced_leaders() {
        let frankfurt = city(1, 50.11, 8.68);
        let amsterdam = city(2, 52.37, 4.9);
        let sao_paulo = city(3, -23.55, -46.63);
        let sydney = city(4, -33.87, 151.21);
        let places = [
            place(None, Some(&frankfurt), Some("DE")),
            place(None, Some(&amsterdam), Some("NL")),
            place(None, Some(&sao_paulo), Some("BR")),
            place(None, Some(&sydney), Some("AU")),
            place(None, None, Some("DE")),
            Place::UNPLACED,
            place(None, Some(&frankfurt), Some("DE")),
        ];
        // 0 0 1 | 1 2 3 4 5 6 0
        let turns = [0, 0, 1, 1, 2, 3, 4, 5, 6, 0];
        let figures = figures(&turns, &places);
        assert_eq!(figures.handoffs, 7);
        // 0→1, 1→2, 2→3, 6→0 have points; 3→4, 4→5, 5→6 don't.
        assert_eq!(figures.hops, 4);
        let expected = haversine_km((50.11, 8.68), (52.37, 4.9))
            + haversine_km((52.37, 4.9), (-23.55, -46.63))
            + haversine_km((-23.55, -46.63), (-33.87, 151.21));
        assert_eq!(figures.mean_hop_km, Some((expected / 4.0).round()));
        // Continents: 0→1 EU EU, 1→2 EU SA, 2→3 SA OC, 3→4 OC EU, 6→0 EU EU; 4→5 and 5→6 unplaced.
        assert_eq!(figures.region_pairs, 5);
        assert_eq!(figures.region_share, Some(0.4));
        // Cities: 0→1 no, 1→2 no, 2→3 no, 6→0 the same entry.
        assert_eq!(figures.city_pairs, 4);
        assert_eq!(figures.city_share, Some(0.25));
        assert_eq!(figures.bins.hop.len(), turns.len());
        assert_eq!(figures.bins.hop[0], None);
        assert_eq!(figures.bins.city[9], Some(1.0));
    }

    #[test]
    fn test_figures_bin_a_long_epoch() {
        let places = [
            place(None, Some(&city(1, 50.11, 8.68)), Some("DE")),
            place(None, Some(&city(2, 52.37, 4.9)), Some("NL")),
        ];
        let turns: Vec<u16> = (0..1_000).map(|at| (at % 2) as u16).collect();
        let long = figures(&turns, &places);
        assert_eq!(long.handoffs, 999);
        assert_eq!(long.bins.hop.len(), BINS);
        assert!(long.bins.region.iter().all(|share| *share == Some(1.0)));
        assert_eq!(figures(&[], &places).handoffs, 0);
        assert_eq!(figures(&[0], &places).bins.hop, vec![None]);
    }
}
