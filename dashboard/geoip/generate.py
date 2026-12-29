#!/usr/bin/env python3
"""Builds country-ipv4.bin.gz and city-ipv4.bin.gz from DB-IP's Lite tables (CC BY 4.0,
https://db-ip.com): IP to Country, IP to City and IP to ASN.

Usage: generate.py YYYY-MM [dir]
With a dir, the dbip-{country,city,asn}-lite-YYYY-MM.csv.gz files are read from it instead of
being downloaded.

country-ipv4.bin.gz, gzipped: b"GEO4", a u8 country count and two ASCII bytes per country, a u32
LE row count, each row's first address as a LEB128 delta from the previous row's, then each row's
country index (255 where DB-IP has none). A row runs until the next row's first address.

city-ipv4.bin.gz covers only the networks listed in staked-asns.txt, gzipped: b"GEC1", a u16 LE
city count and per city a u8 name length, the UTF-8 name, two ASCII country bytes and latitude
and longitude as i16 LE hundredths of a degree; then a u32 LE row count, LEB128 start deltas as
above and each row's u16 LE city index (65535 where none). Districts in brackets are dropped,
"Frankfurt am Main" is Frankfurt,
Tokyo, Hong Kong and Singapore are each one city, a city's point is the one covering the most of
its addresses, and ranges whose first address is in another country in the country table are left out.
"""

import bisect
import csv
import gzip
import io
import ipaddress
import re
import struct
import sys
import urllib.request
from array import array
from collections import defaultdict
from pathlib import Path

HERE = Path(__file__).parent
COUNTRY_OUT = HERE / "country-ipv4.bin.gz"
CITY_OUT = HERE / "city-ipv4.bin.gz"
ASNS = HERE / "staked-asns.txt"
NO_COUNTRY = 255
NO_CITY = 0xFFFF
RENAMES = {("DE", "Frankfurt am Main"): "Frankfurt"}
# Official names holding brackets, spelled out before districts are dropped.
SPELLED = {"Frankfurt (Oder)": "Frankfurt an der Oder"}


def leb128(value):
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        out.append(byte | 0x80 if value else byte)
        if not value:
            return bytes(out)


def rows(kind, month, folder):
    name = f"dbip-{kind}-lite-{month}.csv.gz"
    if folder:
        data = (Path(folder) / name).read_bytes()
    else:
        with urllib.request.urlopen(f"https://download.db-ip.com/free/{name}") as reply:
            data = reply.read()
    with gzip.open(io.BytesIO(data), "rt", newline="", encoding="utf-8") as text:
        for row in csv.reader(text):
            if ":" not in row[0]:
                yield [int(ipaddress.IPv4Address(row[0])), int(ipaddress.IPv4Address(row[1]))] + row[2:]


def columns(pieces, none):
    """Sorted (first, last, value) pieces as packed row starts and values; gaps take `none`."""
    starts, values, end = [], [], 0
    for first, last, value in pieces:
        if first != end:
            starts.append(end)
            values.append(none)
        if not values or values[-1] != value:
            starts.append(first)
            values.append(value)
        end = last + 1
    if end != 2**32:
        starts.append(end)
        values.append(none)
    packed = bytearray(struct.pack("<I", len(starts)))
    previous = 0
    for start in starts:
        packed += leb128(start - previous)
        previous = start
    return packed, values


def write(path, packed):
    path.write_bytes(gzip.compress(bytes(packed), compresslevel=9, mtime=0))
    return path.stat().st_size


def countries(month, folder):
    table = sorted((first, last, code) for first, last, code in rows("country", month, folder))
    codes = sorted({code for _, _, code in table if code != "ZZ"})
    assert len(codes) < NO_COUNTRY, f"{len(codes)} countries do not fit a byte"
    index = {code: at for at, code in enumerate(codes)}
    packed, values = columns(((f, l, index.get(c, NO_COUNTRY)) for f, l, c in table), NO_COUNTRY)
    head = b"GEO4" + bytes([len(codes)]) + "".join(codes).encode("ascii")
    size = write(COUNTRY_OUT, head + packed + bytes(values))
    print(f"{len(values)} ranges, {len(codes)} countries, {size} bytes -> {COUNTRY_OUT}")
    return table


def city_key(country, state, city):
    """The agreed names: districts dropped, Tokyo, Hong Kong and Singapore as one city each."""
    for bracketed, spelled in SPELLED.items():
        city = city.replace(bracketed, spelled)
    city = re.sub(r"\s*\(.*?\)", "", city).strip()
    if country == "HK":
        return country, "", "Hong Kong"
    if country == "SG":
        return country, "", "Singapore"
    if country == "JP" and state.startswith("Tokyo"):
        return country, "", "Tokyo"
    return country, state, RENAMES.get((country, city), city)


def cities(month, folder, country_table):
    listed = {int(line) for line in ASNS.read_text().split()}
    spans = sorted(
        (first, last) for first, last, number, _ in rows("asn", month, folder) if int(number) in listed
    )
    country_starts = array("I", (first for first, _, _ in country_table))

    def country_at(ip):
        at = bisect.bisect_right(country_starts, ip) - 1
        return country_table[at][2] if at >= 0 and ip <= country_table[at][1] else None

    pieces, weights, at = [], defaultdict(lambda: defaultdict(int)), 0
    for first, last, _, country, state, city, lat, lon in rows("city", month, folder):
        while at < len(spans) and spans[at][1] < first:
            at += 1
        i = at
        while i < len(spans) and spans[i][0] <= last:
            lo, hi = max(first, spans[i][0]), min(last, spans[i][1])
            i += 1
            if not city or country_at(lo) != country:
                continue
            key = city_key(country, state, city)
            pieces.append((lo, hi, key))
            weights[key][(round(float(lat) * 100), round(float(lon) * 100))] += hi - lo + 1

    keys = sorted(weights)
    assert len(keys) < NO_CITY, f"{len(keys)} cities do not fit a u16"
    index = {key: at for at, key in enumerate(keys)}
    table = bytearray(struct.pack("<H", len(keys)))
    for key in keys:
        # The most addresses wins; ties go to the lowest point.
        point = max(weights[key].items(), key=lambda item: (item[1], -item[0][0], -item[0][1]))[0]
        name = key[2].encode("utf-8")
        assert len(name) < 256, key
        table += bytes([len(name)]) + name + key[0].encode("ascii") + struct.pack("<hh", *point)
    pieces.sort()
    packed, values = columns(((f, l, index[k]) for f, l, k in pieces), NO_CITY)
    size = write(CITY_OUT, b"GEC1" + table + packed + array("H", values).tobytes())
    print(f"{len(values)} ranges, {len(keys)} cities in {len(listed)} networks, {size} bytes -> {CITY_OUT}")


def main(month, folder=None):
    assert re.fullmatch(r"\d{4}-\d{2}", month), __doc__
    assert sys.byteorder == "little"
    cities(month, folder, countries(month, folder))


if __name__ == "__main__":
    if len(sys.argv) not in (2, 3):
        sys.exit(__doc__)
    main(*sys.argv[1:])
