//! Our vote's reward certificates walked from block footers, the epoch's tally of them, and the
//! miss and written lists read from that tally.

use {
    super::{Collector, WANTED_FOR_MILLIS, is_delinquent, json_or_null},
    crate::{
        certs, geoip,
        history::HAS_CLOCK,
        produced::{BlockCertificate, CertificateValidator},
        validator_info::ValidatorInfoCache,
    },
    serde::Serialize,
    solana_clock::{Epoch, Slot},
    solana_gossip::contact_info::ContactInfo,
    solana_pubkey::Pubkey,
    solana_runtime::bank::Bank,
    std::{
        collections::HashMap,
        sync::{Arc, atomic::Ordering},
    },
};

const CERT_SLOTS_PER_TICK: u64 = 64;

/// How often the lists are rebuilt while nobody is asking.
const UNASKED_EVERY_MILLIS: u64 = 60_000;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct MissList {
    pub epoch: Epoch,
    pub rewarded: u64,
    pub ranks: u32,
    pub writers: Vec<MissWriter>,
    pub validators: Vec<MissValidator>,
    /// Oldest first.
    pub rows: Vec<MissRow>,
}

/// A peer's contact and when this node last took something new from it over gossip, in unix
/// milliseconds.
pub(super) struct GossipEntry<'a> {
    pub(super) contact: &'a ContactInfo,
    pub(super) at_millis: u64,
}

pub(super) type Contacts<'a> = HashMap<Pubkey, GossipEntry<'a>>;

/// A running validator re-signs its contact every 7.5 seconds.
const NO_GOSSIP_AFTER_MILLIS: u64 = 5 * 60 * 1000;

/// Unheard for five minutes, or absent from the table, as a staked node is two days after it stops.
fn is_quiet(heard_millis: Option<u64>, now_millis: u64) -> bool {
    heard_millis.is_none_or(|at| now_millis.saturating_sub(at) > NO_GOSSIP_AFTER_MILLIS)
}

/// Each staked validator's stalest vote, `None` where one of its accounts never voted.
pub(super) type LastVotes = HashMap<Pubkey, Option<Slot>>;

/// A validator's stalest vote and whether it is delinquent by it. One missing from the vote
/// accounts, as when its stake is gone, is neither.
fn standing(key: &Pubkey, votes: &LastVotes, tip: Slot) -> (Option<Slot>, bool) {
    match votes.get(key) {
        Some(last_vote) => (*last_vote, is_delinquent(*last_vote, tip)),
        None => (None, false),
    }
}

struct Described {
    name: Option<String>,
    client: Option<String>,
    version: Option<String>,
    ip: Option<String>,
    country: Option<&'static str>,
    heard_millis: Option<u64>,
}

fn describe(key: &Pubkey, info: &ValidatorInfoCache, heard: &Contacts) -> Described {
    let entry = heard.get(key);
    let contact = entry.map(|entry| entry.contact);
    let gossip = contact.and_then(|contact| contact.gossip());
    Described {
        name: info.get(key).and_then(|info| info.name.clone()),
        client: contact.map(|contact| contact.version().client().to_string()),
        version: contact.map(|contact| contact.version().to_string()),
        ip: gossip.map(|addr| addr.ip().to_string()),
        country: gossip.and_then(|addr| geoip::country(addr.ip())),
        heard_millis: entry.map(|entry| entry.at_millis),
    }
}

pub struct MissReplies {
    pub misses: Arc<str>,
    pub written: Arc<str>,
}

impl MissReplies {
    pub fn new(misses: &MissList, written: &WrittenList) -> Self {
        Self {
            misses: json_or_null(misses),
            written: json_or_null(written),
        }
    }
}

impl Default for MissReplies {
    fn default() -> Self {
        Self::new(&MissList::default(), &WrittenList::default())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct WrittenList {
    /// Certificates from any writer that paid anybody, which `left_out_everywhere`
    /// is of.
    pub rewarded: u64,
    pub certificates: u64,
    /// Of those, the ones that left no regular out.
    pub carried_all: u64,
    pub rows: Vec<WrittenRow>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WrittenRow {
    pub identity: String,
    pub name: Option<String>,
    pub client: Option<String>,
    pub version: Option<String>,
    pub ip: Option<String>,
    pub country: Option<&'static str>,
    pub left_out_of_ours: u64,
    pub left_out_everywhere: u64,
    pub last_vote: Option<Slot>,
    pub delinquent: bool,
    /// When this node last heard it over gossip, in unix milliseconds.
    pub heard_millis: Option<u64>,
    pub no_gossip: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MissValidator {
    pub identity: String,
    pub name: Option<String>,
    pub ip: Option<String>,
    pub country: Option<&'static str>,
    pub delinquent: bool,
    pub no_gossip: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MissWriter {
    pub identity: String,
    pub name: Option<String>,
    pub client: Option<String>,
    pub version: Option<String>,
    pub ip: Option<String>,
    pub country: Option<&'static str>,
    pub certificates: u64,
    pub misses: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MissRow {
    pub slot: Slot,
    /// In unix milliseconds.
    pub time_millis: Option<u64>,
    pub place: certs::Place,
    pub paid_ranks: u32,
    /// Indices into `validators`: the regulars left out beside this node.
    pub others: Vec<u32>,
    pub writer: Option<u32>,
    pub vote: Option<certs::VoteSent>,
}

#[derive(Default)]
pub(super) struct CertificateWalk {
    /// The slot the certificate walk started at and the last it has read. Marks before the start
    /// are dropped, since an unwalked slot looks like one before alpenglow.
    walk: Option<(Slot, Slot)>,
    tally: Option<certs::Tally>,
    /// The identity the tally's leader slots were read for.
    identity: Option<Pubkey>,
    /// The epoch and unix milliseconds of the last miss list built.
    listed: Option<(Epoch, u64)>,
}

impl Collector {
    pub(super) fn record_readings(&mut self, readings: Vec<certs::FooterReading>) {
        if readings.is_empty() {
            return;
        }
        let mut history = self.history.write().unwrap();
        for reading in readings {
            let rewarded = reading.notarized.map(|(slot, basis_points)| {
                history.record_notarized(slot, basis_points);
                slot
            });
            let finalized = reading.fast.map(|fast| {
                history.record_final_path(reading.slot, fast);
                reading.slot
            });
            // The ring lacks a slot from before this run, so only the history can settle it.
            self.unsettled.extend(
                [rewarded, finalized]
                    .into_iter()
                    .flatten()
                    .filter(|slot| self.slots.get(*slot).is_none()),
            );
        }
    }

    pub(super) fn collect_vote_certs(&mut self, root_bank: &Bank) {
        if !root_bank.is_alpenglow() || self.last_completed_slot == 0 {
            return;
        }
        let root = root_bank.slot();
        let (floor, from) = match self.certificates.walk {
            Some((floor, read_to)) => (floor, read_to.saturating_add(1)),
            None => (root, root),
        };
        // A block above the root may yet be skipped.
        let to = root.min(from.saturating_add(CERT_SLOTS_PER_TICK).saturating_sub(1));
        if to < from {
            return;
        }
        let certs::Walked {
            read_to,
            marks,
            closed_at,
            readings,
        } = certs::walk(
            &self.ctx.blockstore,
            root_bank,
            &self.ctx.vote_account,
            from,
            to,
        );
        for (slot, nanos) in closed_at {
            self.metrics_tap.note_block_closed(slot, nanos);
            self.block_lives.note_closed(slot, nanos);
        }
        self.record_readings(readings);
        for votes in self.metrics_tap.take_block_votes() {
            self.block_lives
                .note_votes(votes.slot, votes.vote_us, votes.finalized_us);
        }
        for (slot, micros) in self.metrics_tap.take_slot_finalities() {
            if self.slots.get(slot).is_none() {
                continue;
            }
            let updated = self.slots.update(slot, |entry| {
                entry.finality_from_leader_micros = Some(micros);
            });
            if let Some(entry) = updated {
                self.publish_slot(&entry);
            }
        }
        if let Some(read_to) = read_to {
            self.certificates.walk = Some((floor, read_to));
        }
        let schedule = root_bank.epoch_schedule();
        let spans = self.snapshots.spans().collect::<Vec<_>>();
        if let Some(tally) = self.certificates.tally.as_mut() {
            for (slot, vote) in self.metrics_tap.take_vote_tracks() {
                tally.note_vote(slot, vote);
            }
        }
        self.follow_identity(root_bank);
        for mark in marks {
            if mark.slot < floor {
                continue;
            }
            self.skips.note_votes(&mark);
            let epoch = schedule.get_epoch(mark.slot);
            if self
                .certificates
                .tally
                .as_ref()
                .is_none_or(|tally| tally.epoch() != epoch)
            {
                self.certificates.tally = Some(self.new_tally(root_bank, epoch, mark.slot));
                let start = schedule.get_first_slot_in_epoch(epoch);
                self.snapshots.forget_before(start);
            }
            let detail = Some(self.miss_detail(root_bank, mark.slot));
            let left_out = self.certificates.tally.as_mut().and_then(|tally| {
                tally.add(&mark, &spans, detail);
                tally.left_out(&mark)
            });
            let updated = self.slots.update(mark.slot, |entry| {
                entry.reward = Some(mark.reward);
                entry.left_out = left_out.map(|count| u16::try_from(count).unwrap_or(u16::MAX));
            });
            if let Some(entry) = updated {
                self.publish_slot(&entry);
            }
        }
        if let Some(tally) = &self.certificates.tally {
            let info = self.info_cache.read().unwrap();
            let participation =
                tally.participation(|leader| info.get(leader).and_then(|info| info.name.clone()));
            drop(info);
            self.debounces
                .vote_participation
                .publish(&self.publisher, participation);
        }
    }

    pub(super) fn collect_miss_list(
        &mut self,
        bank: &Bank,
        heard: &Contacts,
        votes: &LastVotes,
        now_millis: u64,
    ) {
        let Some(tally) = &self.certificates.tally else {
            return;
        };
        let wanted = self.replies.misses_wanted.load(Ordering::Relaxed);
        let asked = now_millis.saturating_sub(wanted) <= WANTED_FOR_MILLIS;
        let recent = self.certificates.listed.is_some_and(|(epoch, at)| {
            epoch == tally.epoch() && now_millis.saturating_sub(at) < UNASKED_EVERY_MILLIS
        });
        if !asked && recent {
            return;
        }
        let records = tally.records();
        let epoch_start = bank.epoch_schedule().get_first_slot_in_epoch(tally.epoch());
        let rank_map = bank.get_rank_map(epoch_start);
        let mut writers: Vec<MissWriter> = Vec::new();
        let mut writer_at: HashMap<Pubkey, u32> = HashMap::new();
        let mut validators: Vec<MissValidator> = Vec::new();
        let mut validator_at: HashMap<u32, u32> = HashMap::new();
        let info = self.info_cache.read().unwrap();
        let history = self.history.read().unwrap();
        let rows = records
            .iter()
            .map(|record| {
                let others = record
                    .others
                    .iter()
                    .filter_map(|rank| {
                        if let Some(at) = validator_at.get(rank) {
                            return Some(*at);
                        }
                        let key = rank_map
                            .and_then(|map| {
                                map.get_pubkey_stake_entry(usize::try_from(*rank).ok()?)
                            })
                            .map(|entry| entry.node_pubkey)?;
                        let described = describe(&key, &info, heard);
                        let (_, delinquent) = standing(&key, votes, bank.slot());
                        validators.push(MissValidator {
                            identity: key.to_string(),
                            name: described.name,
                            ip: described.ip,
                            country: described.country,
                            delinquent,
                            no_gossip: is_quiet(described.heard_millis, now_millis),
                        });
                        let at = u32::try_from(validators.len().saturating_sub(1)).ok()?;
                        validator_at.insert(*rank, at);
                        Some(at)
                    })
                    .collect();
                let writer = record.writer.map(|key| {
                    let at = *writer_at.entry(key).or_insert_with(|| {
                        let described = describe(&key, &info, heard);
                        writers.push(MissWriter {
                            identity: key.to_string(),
                            name: described.name,
                            client: described.client,
                            version: described.version,
                            ip: described.ip,
                            country: described.country,
                            certificates: tally.writer_certificates(&key),
                            misses: 0,
                        });
                        u32::try_from(writers.len().saturating_sub(1)).unwrap_or(u32::MAX)
                    });
                    if let Some(writer) =
                        usize::try_from(at).ok().and_then(|at| writers.get_mut(at))
                    {
                        writer.misses = writer.misses.saturating_add(1);
                    }
                    at
                });
                MissRow {
                    slot: record.slot,
                    time_millis: history
                        .get(record.slot)
                        .filter(|row| (row.flags & HAS_CLOCK) != 0)
                        .map(|row| row.time_millis),
                    place: record.place,
                    paid_ranks: record.paid_ranks,
                    others,
                    writer,
                    vote: record.vote,
                }
            })
            .collect();
        drop(history);
        let summary = tally.written();
        let written_rows = (0..summary.unpaid_everywhere.len())
            .filter_map(|rank| {
                let key = rank_map
                    .and_then(|map| map.get_pubkey_stake_entry(rank))
                    .map(|entry| entry.node_pubkey)?;
                let described = describe(&key, &info, heard);
                let (last_vote, delinquent) = standing(&key, votes, bank.slot());
                Some(WrittenRow {
                    identity: key.to_string(),
                    name: described.name,
                    client: described.client,
                    version: described.version,
                    ip: described.ip,
                    country: described.country,
                    left_out_of_ours: summary.unpaid_by_rank.get(rank).copied().unwrap_or(0),
                    left_out_everywhere: summary.unpaid_everywhere.get(rank).copied().unwrap_or(0),
                    last_vote,
                    delinquent,
                    heard_millis: described.heard_millis,
                    no_gossip: is_quiet(described.heard_millis, now_millis),
                })
            })
            .collect();
        drop(info);
        let list = MissList {
            epoch: tally.epoch(),
            rewarded: tally.rewarded(),
            ranks: tally.ranks(),
            writers,
            validators,
            rows,
        };
        let written = WrittenList {
            rewarded: tally.rewarded(),
            certificates: summary.certificates,
            carried_all: summary.carried_all,
            rows: written_rows,
        };
        *self.replies.misses.write().unwrap() = MissReplies::new(&list, &written);
        self.certificates.listed = Some((list.epoch, now_millis));
    }

    pub(super) fn fill_certificates(&mut self, bank: &Bank, heard: &Contacts) -> bool {
        let Some(tally) = &self.certificates.tally else {
            return false;
        };
        let pending = self.replies.produced.read().unwrap().without_certificate();
        if pending.is_empty() {
            return false;
        }
        let info = self.info_cache.read().unwrap();
        let regulars = tally.regulars();
        let mut found = Vec::new();
        for slot in pending {
            let Some(rewards) = certs::rewarded_slot(slot) else {
                continue;
            };
            let Some(written) = tally.written_for(rewards) else {
                continue;
            };
            let map = bank.get_rank_map(rewards);
            let ranks = map.map_or(0, |map| map.len());
            let stake_of = |rank: usize| {
                map.and_then(|map| map.get_pubkey_stake_entry(rank))
                    .map_or(0, |entry| entry.stake.get().get())
            };
            let total = map.map_or(0, |map| map.total_stake().get().get());
            let unpaid = written
                .unpaid
                .iter()
                .map(|rank| usize::from(*rank))
                .fold(0u64, |sum, rank| sum.saturating_add(stake_of(rank)));
            let stake_paid = if total > 0 {
                total.saturating_sub(unpaid) as f64 / total as f64
            } else {
                0.0
            };
            let mut left_out: Vec<CertificateValidator> = written
                .unpaid
                .iter()
                .filter_map(|rank| {
                    let at = usize::from(*rank);
                    if !regulars.get(at).copied().unwrap_or(false) {
                        return None;
                    }
                    let key = map
                        .and_then(|map| map.get_pubkey_stake_entry(at))
                        .map(|entry| entry.node_pubkey)?;
                    let ip = heard
                        .get(&key)
                        .and_then(|entry| entry.contact.gossip())
                        .map(|addr| addr.ip());
                    Some(CertificateValidator {
                        identity: key,
                        name: info.get(&key).and_then(|info| info.name.clone()),
                        ip,
                        country: ip.and_then(geoip::country),
                    })
                })
                .collect();
            // Held with the block, so kept without growth slack.
            left_out.shrink_to_fit();
            let leader = self
                .ctx
                .leader_schedule_cache
                .slot_leader_at(rewards, Some(bank))
                .map(|leader| leader.id);
            found.push((
                slot,
                BlockCertificate {
                    rewards,
                    leader,
                    leader_name: leader
                        .and_then(|key| info.get(&key).and_then(|info| info.name.clone())),
                    // A tie reads as notarized.
                    notarized: written.notar >= written.skip,
                    paid: written.paid,
                    ranks: u32::try_from(ranks).unwrap_or(u32::MAX),
                    stake_paid,
                    notar: written.notar,
                    skip: written.skip,
                    ours_in: written.ours_in,
                    usual: tally.usual_paid(),
                    left_out,
                },
            ));
        }
        drop(info);
        let mut store = self.replies.produced.write().unwrap();
        let mut changed = false;
        for (slot, certificate) in found {
            changed |= store.set_certificate(slot, certificate);
        }
        changed
    }

    /// An unknown leader schedule counts as no leader slots; it is known for every slot the root
    /// has passed.
    /// A swapped identity leads other slots; certificates already tallied keep their writer.
    fn follow_identity(&mut self, bank: &Bank) {
        let me = self.ctx.identity();
        if self.certificates.identity.replace(me) == Some(me) {
            return;
        }
        if let Some(epoch) = self.certificates.tally.as_ref().map(certs::Tally::epoch) {
            let slots = self.leader_slots_in_epoch(bank, epoch).unwrap_or_default();
            if let Some(tally) = self.certificates.tally.as_mut() {
                tally.set_leader_slots(slots);
            }
        }
    }

    fn new_tally(&self, bank: &Bank, epoch: Epoch, since_slot: Slot) -> certs::Tally {
        let schedule = bank.epoch_schedule();
        certs::Tally::new(
            epoch,
            since_slot,
            schedule.get_first_slot_in_epoch(epoch),
            schedule.get_slots_in_epoch(epoch),
            self.leader_slots_in_epoch(bank, epoch).unwrap_or_default(),
        )
    }

    /// Who wrote the certificate for `slot`, and whether this node finished
    /// replaying `slot` only after that leader's own slot had begun arriving.
    fn miss_detail(&self, bank: &Bank, slot: Slot) -> certs::MissDetail {
        let writer_slot = certs::writer_slot(slot);
        let writer = self
            .ctx
            .leader_schedule_cache
            .slot_leader_at(writer_slot, Some(bank))
            .map(|leader| leader.id);
        let replayed_at = self.slots.get(slot).and_then(|voted| {
            let (arrived, replayed) = voted.time_millis.zip(voted.replayed_millis)?;
            Some(arrived.saturating_add(replayed))
        });
        let writer_arrived = self
            .slots
            .get(writer_slot)
            .and_then(|written| written.time_millis);
        let late = replayed_at
            .zip(writer_arrived)
            .is_some_and(|(ours, theirs)| ours > theirs);
        certs::MissDetail { writer, late }
    }
}

#[cfg(test)]
mod tests {
    use {super::*, crate::fixture::fixture, solana_time_utils::timestamp};

    #[test]
    fn test_standing_reads_the_stalest_vote_against_the_tip() {
        let (voting, behind, silent, gone) = (
            Pubkey::new_unique(),
            Pubkey::new_unique(),
            Pubkey::new_unique(),
            Pubkey::new_unique(),
        );
        let votes = LastVotes::from([(voting, Some(990)), (behind, Some(10)), (silent, None)]);
        assert_eq!(standing(&voting, &votes, 1_000), (Some(990), false));
        assert_eq!(standing(&behind, &votes, 1_000), (Some(10), true));
        assert_eq!(standing(&silent, &votes, 1_000), (None, true));
        assert_eq!(
            standing(&gone, &votes, 1_000),
            (None, false),
            "unknown is not delinquent"
        );
    }

    #[test]
    fn test_a_validator_unheard_for_five_minutes_has_no_gossip() {
        let now = 10 * NO_GOSSIP_AFTER_MILLIS;
        assert!(!is_quiet(Some(now), now));
        assert!(
            !is_quiet(Some(now - NO_GOSSIP_AFTER_MILLIS), now),
            "exactly at the limit is heard"
        );
        assert!(is_quiet(Some(now - NO_GOSSIP_AFTER_MILLIS - 1), now));
        assert!(is_quiet(None, now), "absent from the table");
        assert!(
            !is_quiet(Some(now + 1), now),
            "a timestamp ahead of the clock is heard"
        );
    }

    #[test]
    fn test_a_swapped_identity_rereads_the_tallys_leader_slots() {
        let harness = fixture();
        let mut collector = harness.collector();
        let bank = harness.working_bank();
        let epoch = bank.epoch();
        collector.certificates.tally = Some(collector.new_tally(&bank, epoch, bank.slot()));
        collector.follow_identity(&bank);
        let leader_slots = |collector: &Collector| {
            let tally = collector.certificates.tally.as_ref().unwrap();
            tally.leader_slots().to_vec()
        };
        assert!(!leader_slots(&collector).is_empty());

        harness
            .ctx
            .cluster_info
            .set_keypair(Arc::new(solana_keypair::Keypair::new()));
        collector.follow_identity(&bank);
        assert!(
            leader_slots(&collector).is_empty(),
            "the new identity leads none"
        );
    }

    #[test]
    fn test_the_miss_list_is_rebuilt_while_asked_for_and_once_a_minute_otherwise() {
        let harness = fixture();
        let mut collector = harness.collector();
        let bank = harness.working_bank();
        let schedule = bank.epoch_schedule();
        let epoch = bank.epoch();
        let new_tally = |epoch: Epoch| {
            let start = schedule.get_first_slot_in_epoch(epoch);
            certs::Tally::new(
                epoch,
                start,
                start,
                schedule.get_slots_in_epoch(epoch),
                Vec::new(),
            )
        };
        let miss = |slot: Slot| certs::Mark {
            slot,
            reward: certs::Reward::Unpaid,
            rank: 0,
            paid: vec![false, true],
            notar: 2,
            skip: 0,
        };
        let add = |collector: &mut Collector, slot: Slot| {
            collector
                .certificates
                .tally
                .as_mut()
                .unwrap()
                .add(&miss(slot), &[], None);
        };
        let held = |collector: &Collector| -> serde_json::Value {
            serde_json::from_str(&collector.replies.misses.read().unwrap().misses).unwrap()
        };
        let rows = |collector: &Collector| held(collector)["rows"].as_array().unwrap().len();
        let listed = |collector: &Collector| collector.certificates.listed;
        let (heard, votes) = (Contacts::new(), LastVotes::new());
        let now = timestamp();
        let at = |millis: u64| now.saturating_add(millis);
        let start = schedule.get_first_slot_in_epoch(epoch);
        let next = epoch.saturating_add(1);

        collector.certificates.tally = Some(new_tally(epoch));
        add(&mut collector, start);
        assert_eq!(listed(&collector), None);
        collector.collect_miss_list(&bank, &heard, &votes, now);
        assert_eq!(listed(&collector), Some((epoch, now)), "never built");
        let list = held(&collector);
        assert_eq!(list["epoch"], epoch);
        assert_eq!(rows(&collector), 1);
        assert!(
            list.get("written").is_none(),
            "served on its own route: {list}"
        );

        add(&mut collector, start.saturating_add(1));
        collector.collect_miss_list(&bank, &heard, &votes, at(5_000));
        assert_eq!(
            listed(&collector),
            Some((epoch, now)),
            "unasked, and built under a minute ago"
        );
        assert_eq!(rows(&collector), 1);

        collector
            .replies
            .misses_wanted
            .store(at(5_000), Ordering::Relaxed);
        collector.collect_miss_list(&bank, &heard, &votes, at(10_000));
        assert_eq!(listed(&collector), Some((epoch, at(10_000))), "asked for");
        assert_eq!(rows(&collector), 2);

        add(&mut collector, start.saturating_add(2));
        collector.collect_miss_list(&bank, &heard, &votes, at(40_000));
        assert_eq!(
            listed(&collector),
            Some((epoch, at(10_000))),
            "last asked over half a minute ago"
        );
        collector.collect_miss_list(&bank, &heard, &votes, at(65_000));
        assert_eq!(
            listed(&collector),
            Some((epoch, at(10_000))),
            "a minute from the last build, not the first"
        );
        assert_eq!(rows(&collector), 2);
        collector.collect_miss_list(&bank, &heard, &votes, at(70_000));
        assert_eq!(
            listed(&collector),
            Some((epoch, at(70_000))),
            "a minute after the last build"
        );
        assert_eq!(rows(&collector), 3);

        collector.certificates.tally = Some(new_tally(next));
        collector.collect_miss_list(&bank, &heard, &votes, at(75_000));
        assert_eq!(
            listed(&collector),
            Some((next, at(75_000))),
            "a new epoch at once"
        );
        assert_eq!(held(&collector)["epoch"], next);
        assert_eq!(rows(&collector), 0);
    }
}
