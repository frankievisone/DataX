//! One unlocked session at a time, with auto-lock (docs/app-api.md, "Session rules").
//!
//! The Tauri app holds a `Mutex<Session>` and runs every command through `with_store`.
//! The session locks itself when idle longer than `idle_limit`, or when the drive's
//! database file disappears (drive unplugged). Locking drops the `Store`, which closes
//! DuckDB and frees every cached bitmap, then empties the drive's `tmp/` folder.

use crate::store::{Store, StoreError};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub const DEFAULT_IDLE: Duration = Duration::from_secs(15 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockReason {
    Idle,
    DriveRemoved,
    User,
}

#[derive(Debug)]
pub enum SessionError {
    Locked(Option<LockReason>),
    Store(StoreError),
}

impl std::fmt::Display for SessionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SessionError::Locked(Some(LockReason::Idle)) => write!(f, "Locked after 15 minutes without use"),
            SessionError::Locked(Some(LockReason::DriveRemoved)) => write!(f, "Locked because the drive was removed"),
            SessionError::Locked(_) => write!(f, "Locked"),
            SessionError::Store(e) => write!(f, "{e}"),
        }
    }
}
impl std::error::Error for SessionError {}
impl From<StoreError> for SessionError {
    fn from(e: StoreError) -> Self {
        SessionError::Store(e)
    }
}

pub struct Session {
    store: Option<Store>,
    drive: Option<PathBuf>,
    last_used: Instant,
    idle_limit: Duration,
    last_lock: Option<LockReason>,
}

impl Default for Session {
    fn default() -> Self {
        Session::new(DEFAULT_IDLE)
    }
}

impl Session {
    pub fn new(idle_limit: Duration) -> Self {
        Session { store: None, drive: None, last_used: Instant::now(), idle_limit, last_lock: None }
    }

    pub fn unlock(&mut self, drive: impl AsRef<Path>, passphrase: &str) -> Result<(), SessionError> {
        self.lock(LockReason::User);
        let store = Store::open(drive.as_ref(), passphrase, None)?;
        self.store = Some(store);
        self.drive = Some(drive.as_ref().to_path_buf());
        self.last_used = Instant::now();
        self.last_lock = None;
        Ok(())
    }

    pub fn is_unlocked(&self) -> bool {
        self.store.is_some()
    }

    /// Why the last lock happened (for the `locked` event), if any.
    pub fn last_lock(&self) -> Option<LockReason> {
        self.last_lock
    }

    pub fn lock(&mut self, reason: LockReason) {
        if self.store.take().is_some() {
            self.last_lock = Some(reason);
            if let Some(d) = &self.drive {
                if let Ok(entries) = std::fs::read_dir(d.join("tmp")) {
                    for e in entries.flatten() {
                        let _ = std::fs::remove_file(e.path());
                    }
                }
            }
        }
    }

    /// Lock if idle too long or the drive is gone. Call from a timer (e.g. every 30 s) so
    /// the UI is told even when the user does nothing. Returns the reason if it locked.
    pub fn check(&mut self) -> Option<LockReason> {
        self.store.as_ref()?;
        let reason = if self.last_used.elapsed() >= self.idle_limit {
            Some(LockReason::Idle)
        } else if !self.drive.as_ref().is_some_and(|d| d.join("data").join("audience.duckdb").exists()) {
            Some(LockReason::DriveRemoved)
        } else {
            None
        };
        if let Some(r) = reason {
            self.lock(r);
        }
        reason
    }

    /// Time left before the idle lock, without counting as use (so asking does not keep the
    /// session open). `None` when locked.
    pub fn idle_left(&self) -> Option<Duration> {
        self.store.as_ref()?;
        Some(self.idle_limit.saturating_sub(self.last_used.elapsed()))
    }

    /// Run `f` with the open store, refreshing the idle timer.
    pub fn with_store<T>(&mut self, f: impl FnOnce(&mut Store) -> Result<T, StoreError>) -> Result<T, SessionError> {
        if let Some(r) = self.check() {
            return Err(SessionError::Locked(Some(r)));
        }
        let store = self.store.as_mut().ok_or(SessionError::Locked(self.last_lock))?;
        self.last_used = Instant::now();
        Ok(f(store)?)
    }
}
