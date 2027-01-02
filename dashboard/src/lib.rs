#![cfg(feature = "agave-unstable-api")]
//! A web dashboard for the Agave validator: a single-page app and a websocket
//! feed of its state on one port, read through handles the validator already
//! holds.

pub mod certs;
pub mod collect;
pub mod config;
pub mod context;
#[cfg(test)]
pub(crate) mod fixture;
pub mod geoip;
pub mod history;
pub mod host_history;
pub mod host_stats;
pub mod leader_activity;
pub mod meters;
pub mod metrics_tap;
pub mod net_ifaces;
pub mod net_stats;
pub mod produced;
pub mod proto;
pub mod refill;
pub mod rewind_log;
pub mod search;
pub mod server;
pub mod service;
pub mod skips;
pub mod slot_chart;
pub mod slots;
pub mod snapshot;
pub mod startup;
pub mod thread_stats;
pub mod tips;
pub mod turns;
pub mod udp_drops;
pub mod validator_info;
pub mod versions;

pub use {config::DashboardConfig, context::DashboardContext, service::DashboardService};
