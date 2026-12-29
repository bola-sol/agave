//! The country and city of an IPv4 address, from DB-IP's IP to Country Lite and IP to City Lite
//! (CC BY 4.0) as packed by `geoip/generate.py`. Cities cover only networks hosting a staked
//! validator. A point inside each country is Natural Earth's, from `geoip/points.py`.

use {
    flate2::read::GzDecoder,
    std::{io::Read, net::IpAddr, sync::OnceLock},
};

static PACKED: &[u8] = include_bytes!("../geoip/country-ipv4.bin.gz");
static CITY_PACKED: &[u8] = include_bytes!("../geoip/city-ipv4.bin.gz");
/// A code, latitude and longitude per line.
static COUNTRY_POINTS: &str = include_str!("../geoip/country-points.txt");

const MAGIC: &[u8] = b"GEO4";
const CITY_MAGIC: &[u8] = b"GEC1";

/// A range the city table places in no city.
const NO_CITY: u16 = u16::MAX;

/// A range DB-IP places in no country.
const UNKNOWN: u8 = u8::MAX;

#[derive(Debug)]
struct Table {
    codes: Vec<String>,
    /// First address of each range; a range runs to the next one's first.
    starts: Vec<u32>,
    countries: Vec<u8>,
}

impl Table {
    fn country(&self, ip: u32) -> Option<&str> {
        let at = self
            .starts
            .partition_point(|start| *start <= ip)
            .checked_sub(1)?;
        let country = *self.countries.get(at)?;
        if country == UNKNOWN {
            return None;
        }
        self.codes.get(usize::from(country)).map(String::as_str)
    }
}

/// A city of the embedded table; `id` is its index there, the same for every address in it.
#[derive(Debug, Clone, PartialEq)]
pub struct City {
    pub id: u16,
    pub name: String,
    pub country: String,
    pub lat: f64,
    pub lon: f64,
}

#[derive(Debug)]
struct CityTable {
    cities: Vec<City>,
    starts: Vec<u32>,
    index: Vec<u16>,
}

impl CityTable {
    fn city(&self, ip: u32) -> Option<&City> {
        let at = self
            .starts
            .partition_point(|start| *start <= ip)
            .checked_sub(1)?;
        let city = *self.index.get(at)?;
        if city == NO_CITY {
            return None;
        }
        self.cities.get(usize::from(city))
    }
}

fn table() -> Option<&'static Table> {
    static TABLE: OnceLock<Option<Table>> = OnceLock::new();
    TABLE
        .get_or_init(|| {
            decode(PACKED)
                .inspect_err(|err| log::error!("dashboard: country table unreadable: {err}"))
                .ok()
        })
        .as_ref()
}

/// The two-letter code of the country `ip` is in: its city's, since the two tables can disagree,
/// else the country table's; none for IPv6 or an unplaced range.
pub fn country(ip: IpAddr) -> Option<&'static str> {
    if let Some(city) = city(ip) {
        return Some(&city.country);
    }
    let IpAddr::V4(ip) = ip.to_canonical() else {
        return None;
    };
    table()?.country(u32::from(ip))
}

/// A latitude and longitude inside a country; none for a code without one.
pub fn country_point(country: &str) -> Option<(f64, f64)> {
    COUNTRY_POINTS.lines().find_map(|line| {
        let mut fields = line.split_ascii_whitespace();
        if fields.next()? != country {
            return None;
        }
        Some((fields.next()?.parse().ok()?, fields.next()?.parse().ok()?))
    })
}

fn city_table() -> Option<&'static CityTable> {
    static TABLE: OnceLock<Option<CityTable>> = OnceLock::new();
    TABLE
        .get_or_init(|| {
            decode_cities(CITY_PACKED)
                .inspect_err(|err| log::error!("dashboard: city table unreadable: {err}"))
                .ok()
        })
        .as_ref()
}

/// The city DB-IP places `ip` in; none for IPv6, an unplaced range or a network the table omits.
pub fn city(ip: IpAddr) -> Option<&'static City> {
    let IpAddr::V4(ip) = ip.to_canonical() else {
        return None;
    };
    city_table()?.city(u32::from(ip))
}

/// A city by its id in the embedded table.
pub fn city_by_id(id: u16) -> Option<&'static City> {
    city_table()?.cities.get(usize::from(id))
}

/// The table's own copy of a country code; none for a code it does not hold.
pub fn code(code: &str) -> Option<&'static str> {
    table()?
        .codes
        .iter()
        .find(|held| *held == code)
        .map(String::as_str)
}

/// Each ISO country code's continent, as two letters: AF, AN, AS, EU, NA, OC or SA.
const CONTINENTS: [(&str, &str); 7] = [
    (
        "AF",
        "AO BF BI BJ BW CD CF CG CI CM CV DJ DZ EG EH ER ET GA GH GM GN GQ GW KE KM LR LS LY MA \
         MG ML MR MU MW MZ NA NE NG RE RW SC SD SH SL SN SO SS ST SZ TD TG TN TZ UG YT ZA ZM ZW",
    ),
    ("AN", "AQ BV GS HM TF"),
    (
        "AS",
        "AE AF AM AZ BD BH BN BT CC CN CX GE HK ID IL IN IO IQ IR JO JP KG KH KP KR KW KZ LA LB \
         LK MM MN MO MV MY NP OM PH PK PS QA SA SG SY TH TJ TL TM TR TW UZ VN YE",
    ),
    (
        "EU",
        "AD AL AT AX BA BE BG BY CH CY CZ DE DK EE ES FI FO FR GB GG GI GR HR HU IE IM IS IT JE \
         LI LT LU LV MC MD ME MK MT NL NO PL PT RO RS RU SE SI SJ SK SM UA VA XK",
    ),
    (
        "NA",
        "AG AI AW BB BL BM BQ BS BZ CA CR CU CW DM DO GD GL GP GT HN HT JM KN KY LC MF MQ MS MX \
         NI PA PM PR SV SX TC TT UM US VC VG VI",
    ),
    (
        "OC",
        "AS AU CK FJ FM GU KI MH MP NC NF NR NU NZ PF PG PN PW SB TK TO TV VU WF WS",
    ),
    ("SA", "AR BO BR CL CO EC FK GF GY PE PY SR UY VE"),
];

/// The continent of a two-letter country code; none for a code outside the table.
pub fn continent(country: &str) -> Option<&'static str> {
    CONTINENTS
        .iter()
        .find(|(_, codes)| codes.split_ascii_whitespace().any(|code| code == country))
        .map(|(continent, _)| *continent)
}

fn gunzip(packed: &[u8]) -> Result<Vec<u8>, &'static str> {
    let mut bytes = Vec::new();
    GzDecoder::new(packed)
        .read_to_end(&mut bytes)
        .map_err(|_| "not gzip")?;
    Ok(bytes)
}

/// A u32 LE row count and that many LEB128 start deltas, strictly rising from 0.0.0.0.
fn read_starts(rest: &[u8]) -> Result<(Vec<u32>, &[u8]), &'static str> {
    let (row_count, mut rest) = rest.split_first_chunk::<4>().ok_or("truncated")?;
    let row_count = usize::try_from(u32::from_le_bytes(*row_count)).map_err(|_| "too many rows")?;
    let mut starts = Vec::with_capacity(row_count.min(rest.len()));
    let mut start: u32 = 0;
    for _ in 0..row_count {
        let (delta, tail) = leb128(rest).ok_or("bad range start")?;
        start = start
            .checked_add(delta)
            .ok_or("range start past the last address")?;
        if starts.last().is_some_and(|last| *last >= start) {
            return Err("range starts out of order");
        }
        starts.push(start);
        rest = tail;
    }
    if starts.first() != Some(&0) {
        return Err("first range does not start at 0.0.0.0");
    }
    Ok((starts, rest))
}

fn decode(packed: &[u8]) -> Result<Table, &'static str> {
    let bytes = gunzip(packed)?;
    let rest = bytes.strip_prefix(MAGIC).ok_or("wrong header")?;
    let (&code_count, rest) = rest.split_first().ok_or("truncated")?;
    if code_count == UNKNOWN {
        return Err("too many countries");
    }
    let (codes, rest) = rest
        .split_at_checked(usize::from(code_count).saturating_mul(2))
        .ok_or("truncated")?;
    let codes = codes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|code| std::str::from_utf8(code).map(str::to_owned))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "country code not text")?;
    let (starts, rest) = read_starts(rest)?;
    if rest.len() != starts.len() {
        return Err("country column the wrong length");
    }
    if rest
        .iter()
        .any(|country| *country != UNKNOWN && *country >= code_count)
    {
        return Err("country index out of range");
    }
    Ok(Table {
        codes,
        starts,
        countries: rest.to_vec(),
    })
}

fn decode_cities(packed: &[u8]) -> Result<CityTable, &'static str> {
    let bytes = gunzip(packed)?;
    let rest = bytes.strip_prefix(CITY_MAGIC).ok_or("wrong header")?;
    let (count, mut rest) = rest.split_first_chunk::<2>().ok_or("truncated")?;
    let count = u16::from_le_bytes(*count);
    if count == NO_CITY {
        return Err("too many cities");
    }
    let mut cities = Vec::with_capacity(usize::from(count));
    for id in 0..count {
        let (&length, tail) = rest.split_first().ok_or("truncated")?;
        let (name, tail) = tail
            .split_at_checked(usize::from(length))
            .ok_or("truncated")?;
        let (country, tail) = tail.split_first_chunk::<2>().ok_or("truncated")?;
        let (lat, tail) = tail.split_first_chunk::<2>().ok_or("truncated")?;
        let (lon, tail) = tail.split_first_chunk::<2>().ok_or("truncated")?;
        let lat = f64::from(i16::from_le_bytes(*lat)) / 100.0;
        let lon = f64::from(i16::from_le_bytes(*lon)) / 100.0;
        if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
            return Err("city point off the globe");
        }
        cities.push(City {
            id,
            name: std::str::from_utf8(name)
                .map_err(|_| "city name not text")?
                .to_owned(),
            country: std::str::from_utf8(country)
                .map_err(|_| "country code not text")?
                .to_owned(),
            lat,
            lon,
        });
        rest = tail;
    }
    let (starts, rest) = read_starts(rest)?;
    let (index, tail) = rest.as_chunks::<2>();
    if index.len() != starts.len() || !tail.is_empty() {
        return Err("city column the wrong length");
    }
    let index: Vec<u16> = index.iter().map(|at| u16::from_le_bytes(*at)).collect();
    if index.iter().any(|at| *at != NO_CITY && *at >= count) {
        return Err("city index out of range");
    }
    Ok(CityTable {
        cities,
        starts,
        index,
    })
}

fn leb128(bytes: &[u8]) -> Option<(u32, &[u8])> {
    let mut value: u64 = 0;
    for (at, byte) in bytes.iter().enumerate().take(5) {
        let shift = u32::try_from(at).ok()?.checked_mul(7)?;
        value |= u64::from(byte & 0x7f).checked_shl(shift)?;
        if byte & 0x80 == 0 {
            return Some((u32::try_from(value).ok()?, bytes.get(at.checked_add(1)?..)?));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use {
        super::*,
        flate2::{Compression, write::GzEncoder},
        std::{io::Write, net::Ipv4Addr},
    };

    #[test]
    fn test_continents_cover_the_staked_countries() {
        for (country, expected) in [
            ("DE", "EU"),
            ("NL", "EU"),
            ("US", "NA"),
            ("KY", "NA"),
            ("SG", "AS"),
            ("JP", "AS"),
            ("BR", "SA"),
            ("AU", "OC"),
            ("ZA", "AF"),
        ] {
            assert_eq!(continent(country), Some(expected), "{country}");
        }
        assert_eq!(continent("ZZ"), None);
        // Every code is listed once.
        let mut codes: Vec<&str> = CONTINENTS
            .iter()
            .flat_map(|(_, codes)| codes.split_ascii_whitespace())
            .collect();
        let listed = codes.len();
        codes.sort_unstable();
        codes.dedup();
        assert_eq!(codes.len(), listed);
        assert!(codes.iter().all(|code| code.len() == 2));
    }

    #[test]
    fn test_every_embedded_country_has_a_continent() {
        let table = decode(PACKED).unwrap();
        let missing: Vec<&str> = table
            .codes
            .iter()
            .map(String::as_str)
            .filter(|code| continent(code).is_none())
            .collect();
        assert!(missing.is_empty(), "no continent for {missing:?}");
    }

    #[test]
    fn test_every_embedded_country_has_a_point() {
        let table = decode(PACKED).unwrap();
        let missing: Vec<&str> = table
            .codes
            .iter()
            .map(String::as_str)
            .filter(|code| {
                !country_point(code).is_some_and(|(lat, lon)| {
                    (-90.0..=90.0).contains(&lat) && (-180.0..=180.0).contains(&lon)
                })
            })
            .collect();
        assert!(
            missing.is_empty(),
            "no point for {missing:?}; run points.py"
        );
        assert_eq!(country_point("ZZ"), None);
    }

    #[test]
    fn test_every_city_country_is_in_the_country_table() {
        let missing: Vec<&str> = city_table()
            .unwrap()
            .cities
            .iter()
            .map(|city| city.country.as_str())
            .filter(|country| code(country).is_none())
            .collect();
        assert!(missing.is_empty(), "not in the country table: {missing:?}");
    }

    #[test]
    fn test_a_city_decides_the_country_before_the_country_table() {
        let (countries, cities) = (table().unwrap(), city_table().unwrap());
        for start in countries.starts.iter().chain(&cities.starts) {
            let expected = cities
                .city(*start)
                .map(|city| city.country.as_str())
                .or_else(|| countries.country(*start));
            assert_eq!(country(Ipv4Addr::from(*start).into()), expected);
        }
    }

    fn pack(codes: &[&str], rows: &[(u32, u8)]) -> Vec<u8> {
        let mut raw = MAGIC.to_vec();
        raw.push(codes.len() as u8);
        for code in codes {
            raw.extend_from_slice(code.as_bytes());
        }
        raw.extend_from_slice(&(rows.len() as u32).to_le_bytes());
        let mut previous = 0;
        for (start, _) in rows {
            let mut delta = start.checked_sub(previous).unwrap();
            loop {
                let byte = (delta & 0x7f) as u8;
                delta >>= 7;
                raw.push(if delta == 0 { byte } else { byte | 0x80 });
                if delta == 0 {
                    break;
                }
            }
            previous = *start;
        }
        raw.extend(rows.iter().map(|(_, country)| *country));
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&raw).unwrap();
        encoder.finish().unwrap()
    }

    fn ip(text: &str) -> u32 {
        u32::from(text.parse::<Ipv4Addr>().unwrap())
    }

    #[test]
    fn looks_up_the_range_holding_the_address() {
        let table = decode(&pack(
            &["AU", "DE"],
            &[
                (0, UNKNOWN),
                (ip("1.0.0.0"), 0),
                (ip("2.0.0.0"), 1),
                (ip("200.0.0.0"), UNKNOWN),
            ],
        ))
        .unwrap();
        assert_eq!(table.country(ip("0.255.255.255")), None);
        assert_eq!(table.country(ip("1.0.0.0")), Some("AU"));
        assert_eq!(table.country(ip("1.255.255.255")), Some("AU"));
        assert_eq!(table.country(ip("2.0.0.0")), Some("DE"));
        assert_eq!(table.country(ip("199.255.255.255")), Some("DE"));
        assert_eq!(table.country(u32::MAX), None);
    }

    #[test]
    fn refuses_a_damaged_table() {
        let good = pack(&["AU"], &[(0, UNKNOWN), (16, 0)]);
        assert!(decode(&good).is_ok());
        assert!(decode(&good[..good.len() / 2]).is_err());
        assert_eq!(
            decode(&pack(&["AU"], &[(0, UNKNOWN), (16, 1)])).unwrap_err(),
            "country index out of range"
        );
        assert_eq!(
            decode(&pack(&["AU"], &[(16, 0)])).unwrap_err(),
            "first range does not start at 0.0.0.0"
        );
    }

    fn pack_cities(cities: &[(&str, &str, i16, i16)], rows: &[(u32, u16)]) -> Vec<u8> {
        let mut raw = CITY_MAGIC.to_vec();
        raw.extend_from_slice(&(cities.len() as u16).to_le_bytes());
        for (name, country, lat, lon) in cities {
            raw.push(name.len() as u8);
            raw.extend_from_slice(name.as_bytes());
            raw.extend_from_slice(country.as_bytes());
            raw.extend_from_slice(&lat.to_le_bytes());
            raw.extend_from_slice(&lon.to_le_bytes());
        }
        raw.extend_from_slice(&(rows.len() as u32).to_le_bytes());
        let mut previous = 0;
        for (start, _) in rows {
            let mut delta = start.checked_sub(previous).unwrap();
            loop {
                let byte = (delta & 0x7f) as u8;
                delta >>= 7;
                raw.push(if delta == 0 { byte } else { byte | 0x80 });
                if delta == 0 {
                    break;
                }
            }
            previous = *start;
        }
        for (_, city) in rows {
            raw.extend_from_slice(&city.to_le_bytes());
        }
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&raw).unwrap();
        encoder.finish().unwrap()
    }

    #[test]
    fn looks_up_the_city_holding_the_address() {
        let table = decode_cities(&pack_cities(
            &[
                ("Frankfurt", "DE", 5011, 868),
                ("São Paulo", "BR", -2355, -4663),
            ],
            &[
                (0, NO_CITY),
                (ip("5.0.0.0"), 0),
                (ip("5.0.1.0"), 1),
                (ip("5.0.2.0"), NO_CITY),
            ],
        ))
        .unwrap();
        assert_eq!(table.city(ip("4.255.255.255")), None);
        let frankfurt = table.city(ip("5.0.0.255")).unwrap();
        assert_eq!(
            (
                frankfurt.id,
                frankfurt.name.as_str(),
                frankfurt.country.as_str()
            ),
            (0, "Frankfurt", "DE")
        );
        assert_eq!((frankfurt.lat, frankfurt.lon), (50.11, 8.68));
        let sao_paulo = table.city(ip("5.0.1.0")).unwrap();
        assert_eq!((sao_paulo.id, sao_paulo.lat), (1, -23.55));
        assert_eq!(table.city(ip("5.0.2.0")), None);
    }

    #[test]
    fn refuses_a_damaged_city_table() {
        let good = pack_cities(&[("Oslo", "NO", 5991, 1075)], &[(0, NO_CITY), (16, 0)]);
        assert!(decode_cities(&good).is_ok());
        assert!(decode_cities(&good[..good.len() / 2]).is_err());
        assert_eq!(
            decode_cities(&pack_cities(&[("Oslo", "NO", 5991, 1075)], &[(0, 1)])).unwrap_err(),
            "city index out of range"
        );
        assert_eq!(
            decode_cities(&pack_cities(&[("Oslo", "NO", 9100, 0)], &[(0, 0)])).unwrap_err(),
            "city point off the globe"
        );
        assert_eq!(
            decode_cities(&pack(&["AU"], &[(0, 0)])).unwrap_err(),
            "wrong header"
        );
    }

    #[test]
    fn reads_the_embedded_city_table() {
        let table = decode_cities(CITY_PACKED).unwrap();
        assert!(table.cities.len() > 1_000);
        assert!(table.starts.len() > 100_000);
        let countries = decode(PACKED).unwrap();
        for city in &table.cities {
            assert!(
                !city.name.is_empty() && !city.name.contains('('),
                "{city:?}"
            );
            assert!(continent(&city.country).is_some(), "{city:?}");
            assert!(countries.codes.contains(&city.country), "{city:?}");
        }
        let named = |name: &str, country: &str| {
            table
                .cities
                .iter()
                .filter(|city| city.name == name && city.country == country)
                .count()
        };
        assert_eq!(named("Frankfurt am Main", "DE"), 0);
        assert_eq!(named("Frankfurt", "DE"), 1);
        assert_eq!(named("Frankfurt an der Oder", "DE"), 1);
        assert_eq!(named("Tokyo", "JP"), 1);
        assert_eq!(named("Hong Kong", "HK"), 1);
        assert_eq!(named("Singapore", "SG"), 1);
        assert_eq!(city("10.0.0.1".parse().unwrap()), None);
        assert_eq!(city("2001:db8::1".parse().unwrap()), None);
    }

    #[test]
    fn reads_the_embedded_table() {
        let table = decode(PACKED).unwrap();
        assert!(table.codes.len() > 200);
        assert!(table.starts.len() > 100_000);
        assert_eq!(country("10.0.0.1".parse().unwrap()), None);
        assert!(country("8.8.8.8".parse().unwrap()).is_some());
        assert_eq!(
            country("::ffff:8.8.8.8".parse().unwrap()),
            country("8.8.8.8".parse().unwrap())
        );
        assert_eq!(country("2001:db8::1".parse().unwrap()), None);
    }
}
