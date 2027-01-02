# agave-dashboard

A web dashboard for `agave-validator`, run as its own process on the validator's
box and fed by the validator's event streams.

```bash
agave-validator --ledger <LEDGER> ...
cargo build --release -p agave-dashboard --features agave-unstable-api --bin agave-dashboard
agave-dashboard --ledger <LEDGER>
```

Then open <http://127.0.0.1:10999>. The validator publishes only the streams its
filter turns on, and starts with them all off unless `AGAVE_EVENTS` is exported.
Once the validator is running, `agave-dashboard` replaces the filter through
`<LEDGER>/admin.rpc` with one that turns on the streams it reads, so it needs
write access to that socket. This replaces any filter set before, including one
another subscriber relies on; `--no-event-filter` leaves the filter alone. The
validator refuses the call until its start completes, so the supermajority wait
is published only when `AGAVE_EVENTS` turns `node.supermajority_wait` on at
start. `agave-dashboard` reads the queues under `<LEDGER>/events` and, until the
validator's start progress events arrive, the start phase from its admin socket.
When the validator restarts, the dashboard starts itself again and sets the
filter again. If the validator runs with file capabilities, its queues need root
to open. The SPA is embedded in the `agave-dashboard` binary.

## Exposing it

The dashboard has no authentication and no TLS. It binds to `127.0.0.1` unless
`--bind-address` says otherwise, and everything below assumes you have decided to
serve it to somebody else.

```bash
agave-dashboard --ledger <LEDGER> \
  --port 10999 \
  --allowed-host dashboard.example.com
```

`--allowed-host` lists the names the dashboard will answer to; repeat
the flag for each one. `localhost` and any IP literal are accepted without it, so
`http://<your-ip>:10999` works out of the box. A **domain** has to be listed.

A request whose `Host` is not on the list gets a **421** and the page does not
load at all. That is the failure to expect when a proxy forwards a name the
dashboard has not been told about, and the refused name is in its log.

Behind Caddy:

```caddy
dashboard.example.com {
	reverse_proxy 127.0.0.1:10999
}
```

Caddy passes the original `Host` through and upgrades websockets on its own, so
the domain in the site block is the name to allow, and nothing else is needed.

### A hosted model for the Ask page

```bash
agave-dashboard --ledger <LEDGER> --ask-key-file /etc/agave-dashboard/anthropic.key
```

With `--ask-key-file`, the Ask page sends each question through the dashboard
to Anthropic's API, and the tab shows in every browser. The key stays on the
server, but the page is public: anyone who can open the dashboard can spend it
by asking. Give the dashboard a key of its own, with a spend limit set in the
Anthropic Console; that limit is the real stop. The file should be readable
only by the dashboard's user, and the dashboard warns at start when it is not.

The server writes the model's request itself: a fixed prompt, seven read tools,
two final tools and at most 2,048 output tokens a reply, with the viewer's
question, up to three earlier ones and the newest slot as the only text from
the page. The model ends every question with the series, scope, window and
operation it asks for, or a decline, and the page works the figure out as it
does for Chrome's model. Nothing the model writes is shown.

For a question about a cause or a past event ("why was our block slow?") the
model may first read the records, in up to four rounds: slots of the history,
slot figures over a span, our blocks with their turns and costs, our leader
slots, the machine's readings, peers in gossip, and our unrewarded votes. What
it reads only steers what it asks the page to draw, such as a window laid
around one slot, which the charts mark. The server runs each read itself, keeps
the conversation for 90 seconds, and hands the page what was read, which the
answer's source line names. Every read returns numbers, flags, identity keys,
country codes and client and version labels only; names, addresses, hashes,
configuration and logs are never among them. These numbers go to Anthropic, and
any viewer can fetch the same reads through `ask.tool`.

The page names the model in a pill whose hover says the questions go to
Anthropic, and each answer's source line says so too.

Each viewer gets five questions at once, then one every two minutes, up to 60
a day; a question counts once however many rounds of reads it takes. The whole
dashboard stops at `--ask-daily-requests` (500) or `--ask-daily-tokens`
(2,000,000) a UTC day, with tokens read from Anthropic's prompt cache counted at
a twentieth, and the page then falls back to
Chrome's model where the browser has one. The counts start again when the
dashboard restarts. `--ask-model` picks the model (`claude-opus-5-5`). A key
the API refuses turns the hosted model off until the next start.

Behind a proxy every viewer arrives from `127.0.0.1`, so they share one
viewer's limit unless the proxy names them. With Caddy:

```caddy
dashboard.example.com {
	reverse_proxy 127.0.0.1:10999 {
		header_up X-Dashboard-Client {client_ip}
	}
}
```

and `--ask-client-header X-Dashboard-Client`. The proxy must set the header,
not add to one the viewer sent: the dashboard reads it only from a loopback
peer, takes its last line and the last address in a list, and counts IPv6
viewers by their /64.

### Viewers' own keys

```bash
agave-dashboard --ledger <LEDGER> --ask-viewer-keys
```

With `--ask-viewer-keys`, the Ask card offers a viewer a place to give their own
Anthropic key. Their browser then sends questions straight to Anthropic with it,
billed to them; the dashboard's server never sees the key or the questions, and
the owner's daily allowance does not apply. For a question about a cause the
browser runs the model's reads through `ask.tool` and sends the results to
Anthropic itself. A viewer's key comes before the
owner's, which comes before Chrome's model. The key is kept for the browser
session, or on the device when the viewer asks, and the card can forget it. The
flag needs no `--ask-key-file`, and it adds `https://api.anthropic.com` to the
page's `connect-src`, which stays `'self'` without it. A viewer who gives a key
trusts whoever serves the page with it, which the card's note says. A key kept
on a device is not used where the flag is off, and the card offers to forget it.

### What the server does on its own

- **Checks `Host`** against the list above before serving anything, so a name
  that resolves to your validator but that you did not list cannot reach the
  page. This is what stops DNS rebinding, which loopback binding does not.
- **Checks `Origin`** on the websocket. Websockets are exempt from the
  same-origin policy, so without this any page open in a viewer's browser could
  connect to a dashboard that viewer can reach.
- **Caps connections** at 256 being served at once, and websockets at 64 of
  those. A connection over the cap is closed without being read; a websocket
  over its own cap gets a 503.
- **Sends a content security policy** that permits no external code, styles,
  fonts or connections. Images are the one exception, because validator icons
  come from URLs operators publish on chain, and those are limited to `https`;
  `--ask-viewer-keys` adds Anthropic's API to the connections allowed.
- **Bounds the work a caller can cause**: 8 KB request heads, 4 KB client
  messages, a 10s header timeout and a 15s write timeout.
- **Takes Ask questions only from its own page**: `POST /ask` needs a
  same-origin `Origin` and a JSON body of at most 8 KB, runs four at a time,
  and answers 404 without `--ask-key-file`. A later post of a question names
  its conversation by a token, and only the viewer who started it can go on
  with it; the page never sends the model's turns or the reads' results.

### What it does not do

- No authentication, no TLS, no rate limiting beyond the Ask page's own, no
  access log. Those belong in the proxy.
- Validator icons are fetched by the viewer's browser from third-party hosts, so
  a viewer's IP address reaches whoever publishes those icons. That is inherent
  to displaying them.
- The identity and vote pubkeys, stake, version and skip rate of your validator
  are all on screen. All of it is already public on chain; none of it is secret,
  but it does identify which validator this is.
- The schedule page shows the stake, client version and gossip address of the
  other validators leading the slots on screen. All of that is already public,
  since every node in the cluster holds it, but serving the page publishes it to
  anyone who can reach it.
- The Gossip page lists every node this validator hears in gossip, with its
  stake, client, gossip address, RPC port, start time and advertised snapshot
  slots. Every node holds the same table, so none of it is private,
  but the page gathers it in one place.
- The Cluster page totals the cluster's stake by client and by country, and
  names the leaders that skipped most this epoch. All of it is public on chain
  or in gossip.
- The Ask page hands what a viewer types to the language model built into
  their own browser, and shows only where the browser has one, unless the
  dashboard was given a key for a hosted model (above). Without that key
  neither the text nor the model's answer is sent to the dashboard or anywhere
  else; the page then asks the dashboard for slot history, as the schedule does, and for
  the host's readings, six hours at a time: CPU, load, memory, network, disk
  and UDP drops. Where a figure is asked for, such as a total or when a series
  was over a value, the page works it out from those readings beside the chart.
  A request about our own blocks, or what we earned, is answered from the
  Slots page's block list instead, this epoch, the last or a span of time, with
  the Slots page's leader slot counts and the This epoch card's earnings line.
  The charts a viewer asked for stay in their own browser until closed, held
  as the request and how it was read and never the readings, which the page
  asks the dashboard for again when it loads.
  The request behind it answers anyone who can reach the page, two days back,
  with transactions a second, how far behind the cluster the node ran and how
  long blocks took to finalize here among the readings.
- The machine card shows what is not on chain: the host's memory and the
  validator's share of it, its core count, load, CPU use, governor and swap,
  each disk's device name and fill, the absolute paths of the ledger, accounts
  and snapshot directories (cut short on the card, in full on hover) and the
  names of leftover directories beside them, the XDP interface's driver and
  model and the kernel version where XDP is on, the validator's thread names
  and the cores each is pinned to, and when a snapshot is being written.
- It lists by name every network interface but loopback that is up, routed or
  carrying traffic, with its kind, state, MTU, route count, traffic, the bond
  or bridge it belongs to and, for a tunnel, the interface carrying it. A VPN
  or private link is therefore visible by name.

### What it costs the validator

The expensive sampling only runs while at least one viewer is connected: on the
collector, the cluster-wide validator list; on the meters, the walk over every
thread behind the thread panel. With nobody watching, the collector does slot
bookkeeping, and the meters keep the clock, throughput, network counters and
the totals lifted from metrics points. They also read the host and the sockets
once a second, viewer or not: everything INPUTS.md lists under the host but the
threads, which includes a `statvfs` on each data path and a listing of the
snapshot archives. That keeps the two days of host readings `host.range`
answers from whole while the dashboard runs. A viewer connecting finds the
throughput, network, host and socket figures current; the thread panel fills
from that moment.

What runs whatever the audience, beyond that: a metrics tap that observes the
datapoints the validator already emits, a listing of the snapshot archive
directories once a second, a pass over the accounts each frozen block wrote,
picking out the config program's, which keeps validator names current, and
under alpenglow a walk of the block footers for their reward certificates and the
leader's close time, which reads the last two FEC sets of each newly rooted block
out of the blockstore, at most 64 slots a tick, with or without a seat. Each
frozen block's entries are also read back for their fee payers, with a status
cache lookup for each transaction of ours and for each of a followed payer's
elsewhere: about 1.6 ms a mainnet block on one core. For our own blocks the same
read keeps the five fee payers and the five transactions that paid the most.

The one-off read that finds every config account runs when the validator's
`bank.validator_info` stream turns on. It loads only the config accounts the
snapshot load listed and those seen changing since. See
[Validator names](#validator-names).

## Architecture

```
agave-validator: event system ──► core publishers (replay, shred fetch, bank state,
                                  start, node_events) ──► queues under <LEDGER>/events
agave-dashboard: event_input ──► mirror (the validator's state rebuilt) ──► DashboardService
                            ├── server thread     (HTTP + websocket on one port)
                            ├── boot thread       (startup progress until the collector attaches)
                            ├── collector thread  (samples state at 5Hz, diffs, publishes)
                            └── meters thread     (once-a-second readings: TPS, host, network)
```

The validator publishes the streams from `core/src/node_events` and the other
event modules in `solana-core`; nothing of the dashboard is in it. `event_input.rs`
subscribes to each stream and checks for new queues every two seconds, and
`mirror.rs` rebuilds what the collector reads, so the same collector runs here as
ran inside the validator. State a late subscriber needs is resent whole on a
timer: vote accounts, schedules, rank maps and the slot history every five
seconds, our blocks every ten, names every minute. `context.rs` and the `Direct`
source still read a validator in process, for the tests.

`collect.rs` samples five times a second but publishes only what changed, so an
idle validator produces almost no websocket traffic. `proto.rs` defines the
envelope format and the publisher, which retains the latest value of every key
so a client connecting late is caught up in one shot. `server.rs` routes a
connection by peeking at its request head, then either serves an embedded asset
or hands the untouched socket to soketto.

The SPA lives in `frontend/`. Its `dist` directory is checked in so that a plain
`cargo build` needs no Node toolchain.

The page can pause, rewind and play back from there. In the browser, `ring.ts`
keeps a copy of the store every thirty seconds and the messages since, per-slot
ones whole and the rest thinned to about one a second, for fifteen minutes.
With `--history-dir <DIR>` the dashboard also records its feed there
for two days: one file per ten minutes, each opening with the snapshot a joining
page receives and going on with every message after it, packed into zstd blocks
that `zstd -dc` reads. That is about 0.3 GB a day on mainnet, capped at 2 GiB,
and the files are deleted as they age out; nothing else in the directory is
touched. The recorder listens as a page does, so the work done only while
somebody watches runs all the time. A page reaches further back than its own
fifteen minutes by fetching the last minute or two of messages before the moment
asked for, and everything before them in that file merged, without what later
messages replace; from there it goes on a block at a time. On a link too slow
for that it fetches the file a block at a time. Restarts show as gaps.
The slider along the top of an expanded panel moves the page over the same span.
At startup the dashboard reads the recording back for our blocks, turns,
waterfalls, costs and fee tables, so the Slots page keeps them across a restart,
for the leader schedules of past epochs, for every slot's row in the slot
history, which the Schedule, its searches and
the Ask page and the charts over time read, and for the once-a-second readings
`host.range` answers from; without the flag those begin again at each start. The
notarized stake and the finalization path come from block footers and are not
recorded, so the Cluster page's Notarized Stake and Fast Finalization still begin
at the restart.
Without the flag nothing is written and a page rewinds no further back than
when it was opened. Replies to requests are not recorded, so schedule searches,
the Gossip peer table and certificate lists and the Cluster charts are not
rewound. The Slots block list is cut at the moment shown: the newest 500 blocks
as recorded then, older ones with the figures they settled on.

[INPUTS.md](INPUTS.md) lists every validator input the dashboard reads and what
each one feeds.
The events it needs from agave's event system are listed in
[bola-sol/agave-dashboard-events](https://github.com/bola-sol/agave-dashboard-events).

## Wire protocol

Every message is a JSON envelope:

```json
{ "topic": "summary", "key": "cluster", "value": "testnet" }
```

Topics currently published:

| Topic     | Keys |
|-----------|------|
| `summary` | `version`, `client`, `gossip_address`, `cluster`, `consensus`, `shred_version`, `identity_key`, `identity_name`, `identity_icon`, `vote_key`, `startup_time_nanos`, `server_time_nanos`, `uptime_nanos`, `startup_progress`, `gossip_stake`, `caught_up_time_nanos`, `root_slot`, `optimistically_confirmed_slot`, `finalized_slot`, `completed_slot`, `estimated_slot`, `behind_cluster`, `replay_rate`, `block_height`, `next_leader_slot`, `vote_slot`, `identity_balance`, `vote_balance`, `vote_cost`, `vote_commission`, `stake`, `validator_counts`, `versions`, `estimated_slot_duration_nanos`, `observed_slot_duration_nanos`, `finality_from_leader_micros`, `finalization_share`, `block_life`, `handoff`, `handoff_now`, `fee_payers`, `epoch_span`, `epoch_remaining_nanos`, `program_cache`, `accounts_cache`, `replay`, `shreds`, `slot_waterfalls`, `slot_costs`, `quic_paths`, `ingest_paths`, `verify`, `executed`, `produced_blocks`, `produced_block`, `produced_turns`, `produced_floor`, `produced_refilled`, `produced_dropped`, `produced_skip`, `block_fees`, `bundles`, `tip_rates`, `skip_rate`, `leader_slot_counts`, `health`, `host`, `snapshots`, `tps_history`, `tps_sample`, `network`, `network_sample`, `net_interfaces`, `network_egress`, `xdp`, `turbine`, `threads_history`, `threads_sample`, `bls_key`, `admission`, `vote_credits`, `vote_participation`, `gossip` |
| `epoch`   | `new` |
| `peers`   | `all` |
| `slot`    | `overview`, `update` |

`summary.produced_blocks` is sent whole only to a client that is connecting;
after that, each of our blocks that is added or filled in arrives alone as
`summary.produced_block`.
`summary.produced_refilled` counts the blocks read back from the recording
after a restart, and `summary.produced_dropped` names those the ledger showed
had not rooted, so a later read drops them too. `summary.produced_skip` carries
each four-slot window of ours with a skipped slot, again whenever a late figure
fills it in. `summary.block_fees` carries
each of our blocks' top fee tables as they are read, so the recording holds
them.

`summary.network` totals the interfaces backed by a device, so a bond and its
members, or a tunnel and the link under it, count once. A port whose master is
also backed by a device is left out, and where no interface has one, every
interface but loopback counts. In `summary.net_interfaces`, `member_of` names,
on a port, its `master`, such as a bond, bridge or team, and `inside` names, on
a tunnel, the interface holding the IPv4 default route. Each interface's rates
come from the same read of `/proc/net/dev` as `summary.network`, every second,
so the two cover the same interval; its kind, state and routes are read every
five seconds.

A client can also send a request carrying an `id`, and the reply goes back to
that `id` alone: `summary.ping`, `summary.displays` for the whole name table,
`summary.misses` for the epoch's unrewarded votes one a row, `summary.written`
for what this node's own certificates left out per validator, both rebuilt
every five seconds while either is asked for and once a minute otherwise,
`epoch.query` for a held epoch's schedule, `slot.range` for a run of slots
out of the packed history, which holds two days at 200 ms a slot, `host.range` for up to three
of the once-a-second readings over a window, out of two days kept by the
second, `slot.chart` for up to five of the packed history's figures over a window,
a mean, a highest block and its slot per step, with the blocks highest by the
first of them or the leaders who skipped most, and each slot by itself in a
window of 240 or fewer, `slot.search` for a page of
the turns in the history that match a leader's name or key, a slot number, this
validator or a condition on their slots or leaders, down or up from a given
slot or time, `slot.summary` for the same matches summed up overall and by
leader client, `slot.future` for a page of the epoch's turns to come whose
leader and slot match, all four answered off the async threads and one at a
time,
`peers.gossip` for every node in gossip, which the server gathers only while it
is being asked for, `peers.leaders` for the client, version, address, country
and stake of every staked node and scheduled leader, where `peers.all` holds
only the leaders near the tip, `handoff.bin` for the settled leaders whose median handoff
delay falls in a range, from the figures each ten-second handoff summary keeps,
`cluster.charts` for the Cluster page, gathered on the first ask and then
every fifteen seconds only while it is being asked for, `cluster.path` for
Leader Path, each scheduled leader's place and the epoch's hop figures, gathered
the same way every thirty seconds and at once on a new epoch, `rewind.range` for the
recorded segments, `rewind.read` for one recorded block and `rewind.jump` for
what a page needs to show one recorded moment, both decoded off the async
threads and two at a time, `ask.status` for whether a hosted model, or a viewer's own key,
answers the Ask page, and which, and `ask.tool` for one of the reads a hosted model may ask for
while answering, served only where Ask has a hosted model, numbers and identity keys only, and run
off the async threads two at a time.

A client that offers the `deflate` websocket subprotocol is sent every message
of 512 bytes or more as a binary frame holding the zlib-deflated JSON, which the
page inflates with the browser's `DecompressionStream`; shorter messages, and
everything to a client that did not offer it, go as text. The kernel holds at
most 16 KB unsent for each websocket, so a client on a slow link falls behind in
the server's queue, and a burst from that queue carries each retained key and
each slot once, at its newest value. With the crate's log at debug, the server
reports the bytes published per key once a minute.

## Building the frontend

`frontend/dist` is committed to the repository, so a normal `cargo build` needs
no Node toolchain and produces a validator with the UI already inside it. You
only need the steps below when you change the UI, or when `dist` is missing:

```bash
cd dashboard/frontend
npm install
npm test               # pure logic: the bar scale, formatting, the store
npm run build          # writes dist/, which build.rs embeds
```

Then build the validator again and commit the regenerated `dist`. `build.rs`
watches the directory, so cargo picks the new bundle up on its own.

Because `dist` is committed, a reviewer is otherwise asked to accept a bundle
they cannot read. This rebuilds it into a scratch directory and compares the two
file by file:

```bash
npm run verify-dist
```

A mismatch usually means the bundle predates a source change, or was built
against different dependency versions. Run `npm run build` and commit the result.

`npm test` covers the logic that can be tested without a browser: the slot bar
scale, the formatters, the windowing the charts use, and the store's handling of
the message stream. Component rendering is not covered, which would mean pulling
in a DOM implementation and a testing library for the sake of it.

If `dist` is missing, the crate still builds. Cargo prints a warning, and the
server serves a page explaining how to produce the bundle rather than returning
a 404.

`npm run dev` serves the UI on Vite's dev server and proxies `/websocket` to a
validator on `127.0.0.1:10999`. This is the fast loop for UI work, since it needs
no Rust rebuild.

## Validator names

The slot strip and the schedule show validator names where it can find them,
and truncated pubkeys where it cannot.

Names live in accounts owned by the config program. Their addresses are not
derived from the identity they describe, because the tool that publishes one
generates a fresh keypair for it, so there is no address to compute from a
validator's pubkey and the only way to find these accounts is to search by
owner.

Loading a snapshot already lists the stake and vote accounts while it builds
the accounts index; the config program is added to those owners, and the bank
keeps its list (`Bank::snapshot_config_pubkeys`). When the stream turns on, the
publisher loads each listed account the config program still owns, with any it
has seen change since, and sends the whole set every minute. Accounts written
after that go out as each block freezes. An account first written after the
snapshot's slot, in a block frozen and rooted while the stream was off or
before it first turned on, waits for the next restart; blocks still above the
root when it turns on are read then. No `--account-index` option is needed.

A validator started from genesis has no snapshot, so the publisher reads every
account instead and logs that it did: quick on a local cluster, too slow for
mainnet-sized state.

## IP geolocation

The Schedule and Gossip pages, the votes not rewarded list and a block's
left-out list show a country code beside each gossip address, the header shows
our own with the address behind it,
and Leader Handoff beside each leader's name, the Cluster page totals stake by
country and continent, and the finalization share is
compared with validators in our own country.
An address with a city in the city table below is in that city's country, since
the two tables disagree on some addresses; the rest are
looked up in `geoip/country-ipv4.bin.gz`. That table is DB-IP's
[IP to Country Lite](https://db-ip.com/db/download/ip-to-country-lite),
December 2026 release, under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/); the page footer
carries the attribution DB-IP asks for. Only its form is changed: the IPv4 rows,
repacked by `geoip/generate.py`. IPv6 addresses get no code.

Leader Path places each leader at its city from `geoip/city-ipv4.bin.gz`:
DB-IP's [IP to City Lite](https://db-ip.com/db/download/ip-to-city-lite),
same release and licence, cut down to the networks listed in
`geoip/staked-asns.txt` with DB-IP's
[IP to ASN Lite](https://db-ip.com/db/download/ip-to-asn-lite). The changes:
IPv4 rows only; districts in brackets dropped; Tokyo, Hong Kong and Singapore
each one city; "Frankfurt am Main" shortened to Frankfurt and "Frankfurt (Oder)"
written out; each city given the point covering most of its addresses, to a
hundredth of a degree; rows whose first address is in another country in the
country table left out.

A leader with a country and no city is drawn at a point inside the country from
`geoip/country-points.txt`, the label points of
[Natural Earth](https://www.naturalearthdata.com)'s 1:10m countries and map
subunits (public domain). No distance is measured from it.

To refresh them:

    python3 geoip/asns.py YYYY-MM
    python3 geoip/generate.py YYYY-MM
    python3 geoip/points.py

`asns.py` adds the networks hosting a staked mainnet or testnet validator to
the list and never removes one.

## Not yet implemented

Two things have no equivalent here, because the data behind them does not exist
in Agave.

A shred timeline. `shred_fetch_stage` distinguishes turbine from repair via
`PacketFlags::REPAIR`, but nothing records per-shred arrival timing; the
blockstore keeps only each slot's first arrival, which is what the slot timing
reads. Recording it on the packet is not open to us: `solana-packet` is a
published crate rather than a workspace member, so `Meta` cannot gain a field.
The timing would have to be kept alongside and written from `modify_packets`,
which handles tens of thousands of shreds a second, so it would want
aggregating per slot rather than per shred.

Per-slot transaction detail. The fee, compute units and status of each
transaction are written by `TransactionStatusService`, which runs only when a
validator serves RPC with transaction history enabled, or a geyser plugin
requires it. A voting validator with no RPC records none of it, and turning the
flag on grows the blockstore substantially, which is not a trade worth making
for a panel. Without it the blockstore holds the entries and nothing more, so
the panel would come to a list of signatures beside counts this dashboard
already publishes. The blocks this validator produces are the exception in
part: the banking stage's own metrics give each of them its counts, fees,
tips and execution times, and the block page shows those, but still nothing
per transaction.
