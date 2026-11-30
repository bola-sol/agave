//! What an operator can set. Everything else is a constant next to the code
//! that reads it.

use {
    crate::ask::AskConfig,
    solana_pubkey::Pubkey,
    std::{net::SocketAddr, path::PathBuf},
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DashboardConfig {
    pub listen_addr: SocketAddr,
    /// What stops DNS rebinding; address literals are always accepted.
    pub allowed_hosts: Vec<String>,
    pub tip_payment_program_id: Option<Pubkey>,
    /// In basis points.
    pub commission_bps: Option<u16>,
    /// Where the feed is recorded for rewinding; nothing is written without it.
    pub history_dir: Option<PathBuf>,
    /// The owner's key for a hosted model on the Ask page; no call goes out without it.
    pub ask: Option<AskConfig>,
    /// The Ask page may take a viewer's own key and call Anthropic from their browser.
    pub ask_viewer_keys: bool,
}

impl DashboardConfig {
    pub fn new(listen_addr: SocketAddr) -> Self {
        Self {
            listen_addr,
            allowed_hosts: vec!["localhost".to_string()],
            tip_payment_program_id: None,
            commission_bps: None,
            history_dir: None,
            ask: None,
            ask_viewer_keys: false,
        }
    }
}
