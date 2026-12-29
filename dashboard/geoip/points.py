#!/usr/bin/env python3
"""Builds country-points.txt: a point inside each country of country-ipv4.bin.gz, from the label
points of Natural Earth's 1:10m countries and map subunits (public domain).

Usage: points.py, after generate.py
"""

import gzip
import json
import urllib.request
from pathlib import Path

HERE = Path(__file__).parent
OUT = HERE / "country-points.txt"
SOURCE = "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson/ne_10m_admin_0_{}.geojson"


def label_points(layer):
    """Each code's point; the most populous feature wins where several share a code."""
    with urllib.request.urlopen(SOURCE.format(layer)) as reply:
        features = [feature["properties"] for feature in json.load(reply)["features"]]
    features.sort(key=lambda row: row["POP_EST"])
    return {row["ISO_A2_EH"]: (row["LABEL_Y"], row["LABEL_X"]) for row in features}


def main():
    packed = gzip.decompress((HERE / "country-ipv4.bin.gz").read_bytes())
    codes = [packed[at : at + 2].decode() for at in range(5, 5 + 2 * packed[4], 2)]
    points = label_points("map_subunits") | label_points("countries")
    missing = [code for code in codes if code not in points]
    assert not missing, f"no point for {missing}"
    OUT.write_text("".join(f"{code} {points[code][0]:.2f} {points[code][1]:.2f}\n" for code in codes))
    print(f"{len(codes)} countries -> {OUT}")


if __name__ == "__main__":
    main()
