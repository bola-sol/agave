//! Message versions in our own blocks.

use {
    serde::{Deserialize, Serialize},
    solana_transaction::versioned::{TransactionVersion, VersionedTransaction},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct TxVersions {
    pub legacy: u64,
    pub v0: u64,
    pub v1: u64,
    /// Absent from history written before v2 transactions existed.
    #[serde(default)]
    pub v2: u64,
}

pub fn tally<'a>(transactions: impl IntoIterator<Item = &'a VersionedTransaction>) -> TxVersions {
    let mut versions = TxVersions::default();
    for transaction in transactions {
        let slot = match transaction.version() {
            TransactionVersion::Legacy(_) => &mut versions.legacy,
            TransactionVersion::Number(0) => &mut versions.v0,
            TransactionVersion::Number(1) => &mut versions.v1,
            TransactionVersion::Number(2) => &mut versions.v2,
            TransactionVersion::Number(_) => continue,
        };
        *slot = slot.saturating_add(1);
    }
    versions
}

#[cfg(test)]
mod tests {
    use {
        super::*,
        solana_message::{
            VersionedMessage, compiled_instruction::CompiledInstruction, legacy, v0, v1,
        },
        solana_pubkey::Pubkey,
        solana_signature::Signature,
    };

    fn legacy_tx() -> VersionedTransaction {
        let message = legacy::Message {
            account_keys: vec![Pubkey::new_unique(), Pubkey::new_unique()],
            instructions: vec![CompiledInstruction::new_from_raw_parts(1, vec![], vec![])],
            ..Default::default()
        };
        versioned(VersionedMessage::Legacy(message))
    }

    fn versioned(message: VersionedMessage) -> VersionedTransaction {
        VersionedTransaction {
            signatures: vec![Signature::default()].into(),
            message,
        }
    }

    #[test]
    fn test_each_version_lands_in_its_own_count() {
        let block = [
            legacy_tx(),
            legacy_tx(),
            versioned(VersionedMessage::V0(v0::Message::default())),
            versioned(VersionedMessage::V1(v1::Message::default())),
            versioned(VersionedMessage::V2(v1::Message::default())),
            versioned(VersionedMessage::V2(v1::Message::default())),
        ];
        assert_eq!(
            tally(&block),
            TxVersions {
                legacy: 2,
                v0: 1,
                v1: 1,
                v2: 2,
            }
        );
    }

    #[test]
    fn test_history_without_v2_reads_as_none() {
        let versions: TxVersions = serde_json::from_str(r#"{"legacy":1,"v0":2,"v1":3}"#).unwrap();
        assert_eq!(versions.v2, 0);
    }

    #[test]
    fn test_an_empty_block_tallies_to_nought() {
        let block: [VersionedTransaction; 0] = [];
        assert_eq!(tally(&block), TxVersions::default());
    }
}
