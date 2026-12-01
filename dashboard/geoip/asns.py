#!/usr/bin/env python3
"""Adds the networks hosting a staked mainnet or testnet validator to staked-asns.txt.

Usage: asns.py YYYY-MM | asns.py path/to/dbip-asn-lite-YYYY-MM.csv.gz

Reads each cluster's getClusterNodes and getVoteAccounts, finds every staked validator's gossip
address in DB-IP's IP to ASN Lite (CC BY 4.0, https://db-ip.com) and writes the union of those
AS numbers with the ones already listed. Numbers are never removed, so a network whose validators
leave for a while keeps its cities.
"""

import bisect
import csv
import gzip
import io
import ipaddress
import json
import sys
import urllib.request
from pathlib import Path

OUT = Path(__file__).with_name("staked-asns.txt")
CLUSTERS = ("https://api.mainnet-beta.solana.com", "https://api.testnet.solana.com")


def read(source):
    if Path(source).is_file():
        return Path(source).read_bytes()
    url = f"https://download.db-ip.com/free/dbip-asn-lite-{source}.csv.gz"
    with urllib.request.urlopen(url) as reply:
        return reply.read()


def rpc(url, method):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method}).encode()
    request = urllib.request.Request(url, body, {"Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=60) as reply:
        return json.load(reply)["result"]


def staked_ips(url):
    votes = rpc(url, "getVoteAccounts")
    staked = {
        vote["nodePubkey"]
        for vote in votes["current"] + votes["delinquent"]
        if vote["activatedStake"] > 0
    }
    ips = []
    for node in rpc(url, "getClusterNodes"):
        gossip = node.get("gossip")
        if node["pubkey"] in staked and gossip and gossip.count(":") == 1:
            ips.append(int(ipaddress.IPv4Address(gossip.split(":")[0])))
    return ips


def main(source):
    starts, ends, numbers = [], [], []
    with gzip.open(io.BytesIO(read(source)), "rt", newline="", encoding="utf-8") as text:
        for first, last, number, _ in csv.reader(text):
            if ":" in first:
                continue
            starts.append(int(ipaddress.IPv4Address(first)))
            ends.append(int(ipaddress.IPv4Address(last)))
            numbers.append(int(number))

    listed = set()
    if OUT.is_file():
        listed = {int(line) for line in OUT.read_text().split()}
    found, missing = set(), 0
    for url in CLUSTERS:
        for ip in staked_ips(url):
            at = bisect.bisect_right(starts, ip) - 1
            if at >= 0 and ip <= ends[at]:
                found.add(numbers[at])
            else:
                missing += 1

    every = sorted(listed | found)
    OUT.write_text("".join(f"{number}\n" for number in every))
    print(f"{len(found)} networks found, {len(every) - len(listed)} new, {len(every)} listed, "
          f"{missing} staked addresses outside DB-IP's networks -> {OUT}")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
