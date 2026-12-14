//! Rust query core for the offline audience search app.
//!
//! The Python package `engine/audience_engine` is the reference implementation and test
//! oracle; every result here must match it. See CLAUDE.md.

pub mod crypto;
pub mod drives;
#[cfg(feature = "embed")]
pub mod embed;
pub mod query;
pub mod search;
pub mod sysinfo;
pub mod tokenizer;

#[cfg(feature = "db")]
pub mod session;
#[cfg(feature = "db")]
pub mod store;
