//! Validator display names from on-chain `ValidatorInfo` config accounts,
//! found at startup from the config accounts the snapshot load listed and
//! kept current from each slot's writes.

use {
    serde::{Deserialize, Serialize},
    solana_account::ReadableAccount,
    solana_clock::Slot,
    solana_config_interface::state::{ConfigKeys, get_config_data},
    solana_pubkey::Pubkey,
    solana_runtime::bank::Bank,
    std::{
        collections::{HashMap, hash_map::Entry},
        sync::{Arc, OnceLock},
    },
};

pub const VALIDATOR_INFO_PROGRAM: Pubkey =
    Pubkey::from_str_const("Va1idator1nfo111111111111111111111111111111");

pub const MAX_VALIDATOR_INFO_LEN: usize = 576 + 1 + (32 + 1) * 2;

/// The longest name `solana validator-info publish` accepts, in bytes. The chain itself takes more.
const MAX_NAME_LEN: usize = 80;

/// The account also carries a website, description and keybase name, which nothing displays.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct ValidatorInfo {
    pub name: Option<String>,
    #[serde(rename = "iconUrl")]
    pub icon_url: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Displays {
    pub keys: Vec<String>,
    pub names: Vec<Option<String>>,
    pub icons: Vec<Option<String>>,
}

#[derive(Debug, Default)]
pub struct ValidatorInfoCache {
    /// Each entry with the slot it was read at.
    by_identity: HashMap<Pubkey, (Slot, ValidatorInfo)>,
    /// `displays` as JSON, made on the first request after an entry changes.
    displays_json: OnceLock<Arc<str>>,
}

impl ValidatorInfoCache {
    /// Every entry, with the newest slot any was read at.
    pub fn entries(&self) -> (Slot, Vec<(Pubkey, ValidatorInfo)>) {
        let slot = self
            .by_identity
            .values()
            .map(|(slot, _)| *slot)
            .max()
            .unwrap_or_default();
        let entries = self
            .by_identity
            .iter()
            .map(|(identity, (_, info))| (*identity, info.clone()))
            .collect();
        (slot, entries)
    }

    pub fn is_empty(&self) -> bool {
        self.by_identity.is_empty()
    }

    pub fn get(&self, identity: &Pubkey) -> Option<&ValidatorInfo> {
        self.by_identity.get(identity).map(|(_, info)| info)
    }

    pub fn displays(&self) -> Displays {
        let mut keys = Vec::with_capacity(self.by_identity.len());
        let mut names = Vec::with_capacity(self.by_identity.len());
        let mut icons = Vec::with_capacity(self.by_identity.len());
        for (identity, (_, info)) in &self.by_identity {
            if info.name.is_none() && info.icon_url.is_none() {
                continue;
            }
            keys.push(identity.to_string());
            names.push(info.name.clone());
            icons.push(info.icon_url.clone());
        }
        Displays { keys, names, icons }
    }

    /// The `summary.displays` value, encoded once and shared until an entry changes.
    pub fn displays_json(&self) -> Arc<str> {
        Arc::clone(self.displays_json.get_or_init(|| {
            match serde_json::to_string(&self.displays()) {
                Ok(json) => Arc::from(json),
                Err(err) => {
                    log::error!("node events: failed to encode the display table: {err}");
                    Arc::from("null")
                }
            }
        }))
    }

    /// A read from an older slot than the one held is ignored.
    pub fn insert(&mut self, identity: Pubkey, slot: Slot, info: ValidatorInfo) -> bool {
        match self.by_identity.entry(identity) {
            Entry::Vacant(entry) => {
                entry.insert((slot, info));
            }
            Entry::Occupied(mut entry) => {
                let (held_slot, held) = entry.get_mut();
                if slot < *held_slot {
                    return false;
                }
                *held_slot = slot;
                if *held == info {
                    return false;
                }
                *held = info;
            }
        }
        self.displays_json = OnceLock::new();
        true
    }

    /// Separate from the scan so the lock is held only for the merge. `slot` is the scanned bank's.
    pub fn merge(&mut self, slot: Slot, entries: Vec<(Pubkey, ValidatorInfo)>) -> usize {
        entries
            .into_iter()
            .map(|(identity, info)| self.insert(identity, slot, info))
            .filter(|changed| *changed)
            .count()
    }
}

pub fn scan_slot(bank: &Bank) -> Vec<(Pubkey, ValidatorInfo)> {
    bank.get_program_accounts_modified_since_parent(&solana_sdk_ids::config::id())
        .into_iter()
        .filter_map(|(_pubkey, account)| parse(account.data()))
        .collect()
}

/// Every validator info account, from the snapshot load's list, else from a scan of every
/// account (a start from genesis). Run off-thread with no lock held.
pub fn scan_all(bank: &Bank) -> Vec<(Pubkey, ValidatorInfo)> {
    if let Some(keys) = bank.snapshot_config_pubkeys() {
        return load_listed(bank, keys);
    }
    log::info!(
        "dashboard: not started from a snapshot, so validator info is a scan of every account"
    );
    match bank.get_program_accounts(&solana_sdk_ids::config::id()) {
        Ok(accounts) => accounts
            .into_iter()
            .filter_map(|(_pubkey, account)| parse(account.data()))
            .collect(),
        Err(err) => {
            log::warn!("dashboard: could not read validator info accounts: {err}");
            Vec::new()
        }
    }
}

/// The listed accounts the config program still owns, parsed.
fn load_listed(bank: &Bank, keys: &[Pubkey]) -> Vec<(Pubkey, ValidatorInfo)> {
    keys.iter()
        .filter_map(|key| bank.get_account(key))
        .filter(|account| account.owner() == &solana_sdk_ids::config::id())
        .filter_map(|account| parse(account.data()))
        .collect()
}

pub fn parse(data: &[u8]) -> Option<(Pubkey, ValidatorInfo)> {
    if data.len() > MAX_VALIDATOR_INFO_LEN {
        return None;
    }
    let keys = bincode::deserialize::<ConfigKeys>(data).ok()?;
    // The first key marks the account type; the second is the identity that
    // signed for it, which is what we key the cache on.
    if keys.keys.first()?.0 != VALIDATOR_INFO_PROGRAM {
        return None;
    }
    let identity = keys.keys.get(1)?.0;

    let json = bincode::deserialize::<String>(get_config_data(data).ok()?).ok()?;
    let mut info = serde_json::from_str::<ValidatorInfo>(&json).ok()?;
    info.name = info.name.as_deref().and_then(clean_name);
    Some((identity, info))
}

/// Zero-width characters and those that reverse the text around them. Joiners are kept, as emoji
/// are built with them.
fn is_unseen(letter: char) -> bool {
    matches!(
        letter,
        '\u{200b}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}'
    )
}

/// A name on one line, or none where it is blank or too long, so the address stands in for it.
fn clean_name(name: &str) -> Option<String> {
    let name: String = name
        .chars()
        .filter(|letter| !letter.is_control() && !is_unseen(*letter))
        .collect();
    let name = name.trim();
    (!name.is_empty() && name.len() <= MAX_NAME_LEN).then(|| name.to_string())
}

#[cfg(test)]
fn encode(keys: Vec<(Pubkey, bool)>, json: &str) -> Vec<u8> {
    let mut data = bincode::serialize(&ConfigKeys { keys }).unwrap();
    data.extend(bincode::serialize(&json.to_string()).unwrap());
    data
}

/// A validator info account naming `identity`, for tests elsewhere too.
#[cfg(test)]
pub(crate) fn info_account(identity: Pubkey, json: &str) -> solana_account::AccountSharedData {
    solana_account::AccountSharedData::from(solana_account::Account {
        lamports: 1,
        data: encode(
            vec![(VALIDATOR_INFO_PROGRAM, false), (identity, true)],
            json,
        ),
        owner: solana_sdk_ids::config::id(),
        executable: false,
        rent_epoch: 0,
    })
}

#[cfg(test)]
mod tests {
    use {super::*, crate::fixture::fixture, solana_account::WritableAccount, std::sync::Arc};

    #[test]
    fn test_a_name_is_kept_to_one_line_and_to_the_length_the_tool_accepts() {
        let name_of = |name: &str| {
            let json = serde_json::json!({ "name": name, "iconUrl": "https://a.b/c.png" });
            let account = info_account(Pubkey::new_unique(), &json.to_string());
            let (_, info) = parse(account.data()).unwrap();
            assert_eq!(info.icon_url.as_deref(), Some("https://a.b/c.png"));
            info.name
        };
        assert_eq!(name_of("\n Lantern\t1 ").as_deref(), Some("Lantern1"));
        assert_eq!(name_of("👩‍💻 <3").as_deref(), Some("👩‍💻 <3"));
        assert_eq!(name_of(&"a".repeat(80)), Some("a".repeat(80)));
        assert_eq!(name_of(&"a".repeat(81)), None);
        assert_eq!(name_of(" \n"), None);
        assert_eq!(name_of("\u{200b}"), None);
        assert_eq!(name_of("\u{202e}Lantern").as_deref(), Some("Lantern"));
    }

    #[test]
    fn test_the_slot_sweep_finds_info_written_in_that_slot() {
        let harness = fixture();
        let identity = Pubkey::new_unique();
        let bank = harness.advance_with(
            1,
            &[(
                Pubkey::new_unique(),
                info_account(identity, r#"{"name":"Lantern"}"#),
            )],
        );

        let found = scan_slot(&bank);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].0, identity);
        assert_eq!(found[0].1.name.as_deref(), Some("Lantern"));
    }

    #[test]
    fn test_the_slot_sweep_ignores_slots_that_wrote_nothing() {
        let harness = fixture();
        harness.advance_with(
            1,
            &[(
                Pubkey::new_unique(),
                info_account(Pubkey::new_unique(), r#"{"name":"Lantern"}"#),
            )],
        );
        let later = harness.advance_to(2);

        assert!(
            scan_slot(&later).is_empty(),
            "a slot's sweep must cover its own writes only"
        );
    }

    #[test]
    fn test_the_full_scan_finds_info_from_an_earlier_slot() {
        let harness = fixture();
        let identity = Pubkey::new_unique();
        harness.advance_with(
            1,
            &[(
                Pubkey::new_unique(),
                info_account(identity, r#"{"name":"Lantern"}"#),
            )],
        );
        let later = harness.advance_to(2);

        assert!(
            later.snapshot_config_pubkeys().is_none(),
            "a genesis start has no list"
        );
        let found = scan_all(&later);
        assert_eq!(found.len(), 1, "the scan should reach back past this slot");
        assert_eq!(found[0].0, identity);
    }

    #[test]
    fn test_listed_accounts_are_read_only_while_the_config_program_owns_them() {
        let harness = fixture();
        let identity = Pubkey::new_unique();
        let kept = Pubkey::new_unique();
        let moved = Pubkey::new_unique();
        let mut moved_account = info_account(Pubkey::new_unique(), r#"{"name":"Moved"}"#);
        moved_account.set_owner(Pubkey::new_unique());
        harness.advance_with(
            1,
            &[
                (kept, info_account(identity, r#"{"name":"Lantern"}"#)),
                (moved, moved_account),
            ],
        );
        let later = harness.advance_to(2);

        let found = load_listed(&later, &[kept, moved, Pubkey::new_unique()]);
        assert_eq!(
            found.len(),
            1,
            "a re-owned or missing listed key is skipped"
        );
        assert_eq!(found[0].0, identity);
        assert_eq!(found[0].1.name.as_deref(), Some("Lantern"));
    }

    #[test]
    fn test_merging_reports_only_what_changed() {
        let mut cache = ValidatorInfoCache::default();

        let identity = Pubkey::new_unique();
        let info = ValidatorInfo {
            name: Some("Lantern".into()),
            icon_url: None,
        };
        assert_eq!(cache.merge(1, vec![(identity, info.clone())]), 1);
        assert_eq!(cache.merge(1, vec![(identity, info)]), 0, "nothing changed");
        assert_eq!(
            cache.get(&identity).and_then(|info| info.name.as_deref()),
            Some("Lantern")
        );
    }

    #[test]
    fn test_entries_hand_back_every_name_at_the_newest_slot() {
        let mut cache = ValidatorInfoCache::default();
        assert_eq!(cache.entries(), (0, Vec::new()));
        let (first, second) = (Pubkey::new_unique(), Pubkey::new_unique());
        let named = |name: &str| ValidatorInfo {
            name: Some(name.into()),
            icon_url: None,
        };
        cache.merge(4, vec![(first, named("Lantern"))]);
        cache.merge(9, vec![(second, named("Other"))]);
        let (slot, mut entries) = cache.entries();
        entries.sort_by_key(|(identity, _)| *identity);
        let mut expected = vec![(first, named("Lantern")), (second, named("Other"))];
        expected.sort_by_key(|(identity, _)| *identity);
        assert_eq!(slot, 9);
        assert_eq!(entries, expected);
    }

    #[test]
    fn test_parses_a_validator_info_account() {
        let identity = Pubkey::new_unique();
        let data = encode(
            vec![(VALIDATOR_INFO_PROGRAM, false), (identity, true)],
            r#"{"name":"Lantern","iconUrl":"https://example.com/i.png"}"#,
        );
        let (parsed_identity, info) = parse(&data).unwrap();
        assert_eq!(parsed_identity, identity);
        assert_eq!(info.name.as_deref(), Some("Lantern"));
        assert_eq!(info.icon_url.as_deref(), Some("https://example.com/i.png"));
    }

    #[test]
    fn test_fields_the_dashboard_does_not_render_are_ignored() {
        // An unknown field must be skipped, or a validator publishing a website would
        // lose its name too.
        let identity = Pubkey::new_unique();
        let data = encode(
            vec![(VALIDATOR_INFO_PROGRAM, false), (identity, true)],
            r#"{"name":"Lantern","website":"https://example.com","details":"hi",
                "keybaseUsername":"lantern"}"#,
        );
        let (_, info) = parse(&data).unwrap();
        assert_eq!(info.name.as_deref(), Some("Lantern"));
    }

    #[test]
    fn test_ignores_other_config_accounts() {
        let data = encode(
            vec![(Pubkey::new_unique(), false), (Pubkey::new_unique(), true)],
            r#"{"name":"nope"}"#,
        );
        assert!(parse(&data).is_none());
    }

    #[test]
    fn test_ignores_malformed_data() {
        assert!(parse(&[]).is_none());
        assert!(parse(&[0xff; 32]).is_none());
        assert!(parse(&vec![0u8; MAX_VALIDATOR_INFO_LEN.saturating_add(1)]).is_none());
    }

    #[test]
    fn test_an_older_read_does_not_replace_a_newer_one() {
        let mut cache = ValidatorInfoCache::default();
        let identity = Pubkey::new_unique();
        let named = |name: &str| ValidatorInfo {
            name: Some(name.into()),
            icon_url: None,
        };
        let held =
            |cache: &ValidatorInfoCache| cache.get(&identity).and_then(|info| info.name.clone());

        assert_eq!(cache.merge(10, vec![(identity, named("New"))]), 1);
        assert_eq!(
            cache.merge(5, vec![(identity, named("Old"))]),
            0,
            "a scan of an older bank finishing late must not revert the name"
        );
        assert_eq!(held(&cache).as_deref(), Some("New"));

        assert_eq!(cache.merge(12, vec![(identity, named("Newer"))]), 1);
        assert_eq!(held(&cache).as_deref(), Some("Newer"));

        // An unchanged read still moves the entry's slot forward.
        assert_eq!(cache.merge(20, vec![(identity, named("Newer"))]), 0);
        assert_eq!(cache.merge(15, vec![(identity, named("Older"))]), 0);
        assert_eq!(held(&cache).as_deref(), Some("Newer"));
    }

    #[test]
    fn test_the_encoded_table_is_kept_until_an_entry_changes() {
        let mut cache = ValidatorInfoCache::default();
        let identity = Pubkey::new_unique();
        let named = |name: &str| ValidatorInfo {
            name: Some(name.into()),
            icon_url: None,
        };
        let fresh = |cache: &ValidatorInfoCache| serde_json::to_string(&cache.displays()).unwrap();

        assert_eq!(&*cache.displays_json(), fresh(&cache).as_str());
        cache.insert(identity, 10, named("Lantern"));
        let held = cache.displays_json();
        assert_eq!(&*held, fresh(&cache).as_str());

        // Reads that change nothing shown keep the encoding.
        cache.insert(identity, 12, named("Lantern"));
        cache.insert(identity, 5, named("Old"));
        assert!(Arc::ptr_eq(&held, &cache.displays_json()));

        cache.insert(identity, 14, named("Beacon"));
        assert_eq!(&*cache.displays_json(), fresh(&cache).as_str());
        assert!(cache.displays_json().contains("Beacon"));

        cache.insert(Pubkey::new_unique(), 14, named("Harbour"));
        assert_eq!(&*cache.displays_json(), fresh(&cache).as_str());
        assert!(cache.displays_json().contains("Harbour"));
    }
}
