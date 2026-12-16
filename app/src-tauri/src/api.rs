//! The app's commands as plain functions over `Mutex<Session>`, so they can be tested
//! without a window. `lib.rs` wraps each one as a Tauri command. Contract: docs/app-api.md.

use audience_core::drives::{self, FoundDrive};
use audience_core::search::Match;
use audience_core::session::{LockReason, Session, SessionError};
use audience_core::store::{Audience, Entity, ExportPreset, SavedAudience, Store, StoreError};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Instant;

/// Error body sent to the UI: `{ code, message }` (app-api.md, "Types").
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct ApiError {
    pub code: &'static str,
    pub message: String,
}

impl From<StoreError> for ApiError {
    fn from(e: StoreError) -> Self {
        let code = match &e {
            StoreError::WrongPassphrase => "WRONG_PASSPHRASE",
            StoreError::NotFound(_) => "DRIVE_NOT_FOUND",
            StoreError::UnknownTrait(_) => "UNKNOWN_TRAIT",
            StoreError::Expression(_) => "BAD_EXPRESSION",
            StoreError::Invalid(_) => "INVALID",
            StoreError::Damaged(_) => "DAMAGED",
            StoreError::Cancelled => "CANCELLED",
            StoreError::Io(io) if io.kind() == std::io::ErrorKind::StorageFull => "DISK_FULL",
            _ => "INTERNAL",
        };
        ApiError { code, message: e.to_string() }
    }
}

impl From<SessionError> for ApiError {
    fn from(e: SessionError) -> Self {
        match e {
            SessionError::Locked(_) => ApiError { code: "LOCKED", message: e.to_string() },
            SessionError::Store(s) => s.into(),
        }
    }
}

pub type ApiResult<T> = Result<T, ApiError>;

pub struct AppState {
    pub session: Mutex<Session>,
    /// --drive from the command line (the Linux launcher passes it), checked first.
    pub drive_arg: Option<PathBuf>,
    /// Folder of the running executable, for finding the drive the app lives on.
    pub app_dir: Option<PathBuf>,
    /// Set by `cancel_export`; read by the running export between batches. Outside the
    /// session lock, which the export holds while it runs.
    pub export_cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
    /// Stops the export's running query when cancelled; present only while one runs.
    pub export_interrupt: Mutex<Option<std::sync::Arc<audience_core::store::InterruptHandle>>>,
}

impl AppState {
    pub fn new(session: Session, drive_arg: Option<PathBuf>, app_dir: Option<PathBuf>) -> Self {
        AppState { session: Mutex::new(session), drive_arg, app_dir,
                   export_cancel: Default::default(), export_interrupt: Mutex::new(None) }
    }
    fn session(&self) -> std::sync::MutexGuard<'_, Session> {
        self.session.lock().unwrap_or_else(|p| p.into_inner())
    }
}

/// `--drive <path>` or `--drive=<path>` from the process arguments.
/// Where the web view may keep its files: `tmp/webview/` on the drive, when the drive is
/// known at startup (the `--drive` argument, or the app running from the drive). SPEC.md:
/// nothing is left on the host. Locking empties only the files directly in `tmp/`, so this
/// folder stays while the window is open. None: let the web view use its default place.
/// The window may only ever show the app's own pages: `tauri://localhost` (macOS, Linux),
/// `http(s)://tauri.localhost` (Windows), and in a debug build the Vite dev server on
/// localhost:1420. Any other navigation (a link, a dropped file, a redirect) is refused.
pub fn navigation_allowed(scheme: &str, host: Option<&str>, port: Option<u16>, debug: bool) -> bool {
    match (scheme, host) {
        ("tauri", Some("localhost")) => true,
        ("http" | "https", Some("tauri.localhost")) => true,
        ("http", Some("localhost")) => debug && port == Some(1420),
        _ => false,
    }
}

pub fn webview_data_dir(drive_arg: Option<&Path>, app_dir: Option<&Path>) -> Option<PathBuf> {
    let drive = match drive_arg {
        Some(d) if d.join("data").join("audience.duckdb").is_file() => Some(d.to_path_buf()),
        _ => app_dir.and_then(audience_core::drives::from_app_location),
    }?;
    Some(drive.join("tmp").join("webview"))
}

/// Linux: WebKitGTK starts GStreamer, which caches its plugin list in
/// ~/.cache/gstreamer-1.0 unless `GST_REGISTRY` says otherwise. Keep it on the drive
/// next to the web view's files, or, with no drive, nowhere (/dev/null: GStreamer
/// can't save it and works from memory). Found by scripts/linux-session-audit.sh.
pub fn gst_registry_path(webview_dir: Option<&Path>) -> PathBuf {
    match webview_dir.and_then(|d| d.parent()) {
        Some(tmp) => tmp.join("gstreamer").join("registry.bin"),
        None => PathBuf::from("/dev/null"),
    }
}

pub fn parse_drive_arg(args: &[String]) -> Option<PathBuf> {
    let mut it = args.iter();
    while let Some(a) = it.next() {
        if a == "--drive" {
            return it.next().map(PathBuf::from);
        }
        if let Some(v) = a.strip_prefix("--drive=") {
            return Some(PathBuf::from(v));
        }
    }
    None
}

#[derive(Debug, Serialize)]
pub struct Info {
    pub people: u64,
    pub businesses: u64,
    pub build_date: String,
    pub snapshot_id: String,
    pub schema_version: u64,
    pub low_memory_mode: bool,
    pub opt_outs: usize,
    pub synthetic: bool,
    /// Problems found when the drive was opened (e.g. a list restored from its copy).
    pub warnings: Vec<String>,
    /// "Known limits of the data" written by the build (compliance.yaml known_limits).
    pub known_limits: Vec<String>,
    /// Export layouts, in display order (export_layouts.json).
    pub export_layouts: Vec<LayoutInfo>,
    /// Person-to-employer links on the drive; `None` for drives built before it was recorded.
    /// 0 means "People at businesses" can't find anyone, so the UI hides it.
    pub employment_links: Option<u64>,
    /// Contact kinds on the drive ("email", "phone", "maid"); `None` on older drives.
    pub contact_kinds: Option<Vec<String>>,
    /// The AUDIENCE folder this session opened.
    pub drive: String,
    /// This app's version (Cargo package version).
    pub app_version: String,
}

fn info_of(s: &Store) -> Info {
    let m = &s.meta;
    let str_of = |k: &str| m.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let num = |k: &str| m.get(k).and_then(Value::as_u64).unwrap_or(0);
    Info {
        people: num("people"),
        businesses: num("businesses"),
        build_date: str_of("build_date"),
        snapshot_id: str_of("snapshot_id"),
        schema_version: num("schema_version"),
        low_memory_mode: s.low_memory,
        opt_outs: s.active_optouts(),
        synthetic: m.get("synthetic").and_then(Value::as_bool).unwrap_or(false),
        warnings: s.warnings.clone(),
        known_limits: m
            .get("known_limits")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
            .unwrap_or_default(),
        export_layouts: audience_core::store::layout_details().into_iter()
            .map(|d| LayoutInfo { name: d.name, label: d.label, summary: d.summary, entities: d.entities, needs: d.needs })
            .collect(),
        contact_kinds: m.get("contact_kinds").and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect()),
        employment_links: m.get("employment_links").and_then(Value::as_u64),
        drive: s.root().display().to_string(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
    }
}

pub fn find_drives(st: &AppState) -> Vec<FoundDrive> {
    let mut out = Vec::new();
    if let Some(d) = &st.drive_arg {
        if d.join("data").join("audience.duckdb").is_file() {
            let label = d.parent().and_then(|p| p.file_name()).map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "Drive".into());
            out.push(FoundDrive { path: d.clone(), label });
        }
    }
    for d in drives::find_drives(st.app_dir.as_deref()) {
        if !out.iter().any(|x| x.path == d.path) {
            out.push(d);
        }
    }
    out
}

pub fn unlock(st: &AppState, drive: &str, passphrase: &str) -> ApiResult<Info> {
    let mut sess = st.session();
    sess.unlock(drive, passphrase)?;
    Ok(sess.with_store(|s| Ok(info_of(s)))?)
}

pub fn lock(st: &AppState) {
    st.session().lock(LockReason::User);
}

pub fn info(st: &AppState) -> ApiResult<Info> {
    Ok(st.session().with_store(|s| Ok(info_of(s)))?)
}

#[derive(Debug, Serialize)]
pub struct TraitHit {
    pub code: String,
    pub label: String,
    pub domain: String,
    pub size: i64,
    pub availability_note: Option<String>,
    pub score: f64,
}

impl From<Match> for TraitHit {
    fn from(m: Match) -> Self {
        TraitHit { code: m.trait_.code, label: m.trait_.label, domain: m.trait_.domain, size: m.trait_.size,
                   availability_note: m.trait_.availability_note, score: m.score }
    }
}

pub fn search_traits(st: &AppState, entity: &str, query: &str, limit: Option<usize>, include_geo: Option<bool>) -> ApiResult<Vec<TraitHit>> {
    let e = Entity::parse(entity)?;
    Ok(st.session().with_store(|s| {
        Ok(s.search_traits(e, query, limit.unwrap_or(15), include_geo.unwrap_or(true)).into_iter().map(TraitHit::from).collect())
    })?)
}

pub fn list_places(st: &AppState, entity: &str, level: &str, parent: Option<&str>) -> ApiResult<Vec<TraitHit>> {
    let e = Entity::parse(entity)?;
    Ok(st.session().with_store(|s| {
        Ok(s.list_places(e, level, parent)?
            .into_iter()
            .map(|t| TraitHit { code: t.code, label: t.label, domain: t.domain, size: t.size, availability_note: t.availability_note, score: 0.0 })
            .collect())
    })?)
}

pub fn trait_categories(st: &AppState, entity: &str) -> ApiResult<Value> {
    let e = Entity::parse(entity)?;
    Ok(st.session().with_store(|s| Ok(serde_json::to_value(s.trait_categories(e)).unwrap_or_default()))?)
}

/// Arguments of `browse_traits` beyond the entity and category; all optional.
#[derive(Debug, Default, Deserialize)]
pub struct BrowseArgs {
    pub name: Option<String>,
    pub filter: Option<String>,
    pub sort: Option<String>,
    pub offset: Option<usize>,
    pub limit: Option<usize>,
}

pub fn browse_traits(st: &AppState, entity: &str, domain: &str, a: &BrowseArgs) -> ApiResult<Value> {
    let e = Entity::parse(entity)?;
    Ok(st.session().with_store(|s| {
        s.browse_traits(e, domain, a.name.as_deref(), a.filter.as_deref().unwrap_or(""), a.sort.as_deref().unwrap_or("size"),
                        a.offset.unwrap_or(0), a.limit.unwrap_or(100))
    })?)
}

#[derive(Debug, Serialize)]
pub struct CountResult {
    pub count: u64,
    pub ms: u64,
    pub description: String,
    /// How many have an email / a phone; null on drives built before this existed.
    pub reach: Option<audience_core::store::Reach>,
}

pub fn count(st: &AppState, audience: &Audience) -> ApiResult<CountResult> {
    let t0 = Instant::now();
    Ok(st.session().with_store(|s| {
        let (n, reach) = s.count_with_reach(audience)?;
        Ok(CountResult { count: n, ms: t0.elapsed().as_millis() as u64, description: audience.describe()?, reach })
    })?)
}

#[derive(Debug, Serialize)]
pub struct PreviewResult {
    pub columns: Vec<String>,
    pub rows: Vec<Map<String, Value>>,
    pub total: u64,
    pub ms: u64,
}

#[derive(Debug, Default, Deserialize)]
pub struct PreviewOpts {
    pub limit: Option<usize>,
    pub offset: Option<usize>,
    pub sort: Option<String>,
    pub desc: Option<bool>,
    pub reveal: Option<bool>,
    /// Add "_matched" to each row: the view's traits the record has.
    pub matched: Option<bool>,
}

pub fn preview(st: &AppState, audience: &Audience, o: &PreviewOpts) -> ApiResult<PreviewResult> {
    let t0 = Instant::now();
    Ok(st.session().with_store(|s| {
        let total = s.count(audience)?;
        let rows = s.preview_with(audience, o.limit.unwrap_or(100).min(1000), o.offset.unwrap_or(0), o.sort.as_deref(),
                                  o.desc.unwrap_or(false), o.reveal.unwrap_or(false), o.matched.unwrap_or(false))?;
        let columns = rows.first().map(|r| r.keys().filter(|k| !k.starts_with('_')).cloned().collect()).unwrap_or_default();
        Ok(PreviewResult { columns, rows, total, ms: t0.elapsed().as_millis() as u64 })
    })?)
}

#[derive(Debug, Serialize)]
pub struct ExportResult {
    /// Rows written over all files (for full records, one per record).
    pub rows: u64,
    /// Records in the audience.
    pub records: u64,
    /// The first file; `paths` has every file when the export was split.
    pub path: String,
    pub paths: Vec<String>,
    pub data_sheet: Option<String>,
    pub seconds: f64,
}

/// Export options beyond the audience and where to write it (docs/app-api.md `export`).
#[derive(Debug, Default, Clone, Deserialize)]
pub struct ExportArgs {
    pub columns: Option<Vec<String>>,
    pub max_identifiers: Option<usize>,
    /// A layout of export_layouts.json; default "standard" (full records).
    pub layout: Option<String>,
    /// Split into files of this many rows (at least 1,000 from the UI).
    pub split_rows: Option<u64>,
    /// Write name-datasheet.txt next to the export; default true.
    pub data_sheet: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct LayoutInfo {
    pub name: String,
    pub label: String,
    pub summary: String,
    /// "person" and/or "business".
    pub entities: Vec<String>,
    /// A contact kind the drive must have for this layout (see `Info::contact_kinds`).
    pub needs: Option<String>,
}

/// "Ohio homeowners!" -> "Ohio-homeowners" (same rule as the Python engine).
pub fn safe_label(label: &str) -> String {
    let kept: String = label.chars().filter(|c| c.is_ascii_alphanumeric() || " ._-".contains(*c)).collect();
    let t = kept.trim().replace(' ', "-");
    if t.is_empty() { "audience".into() } else { t }
}

/// Today's date as YYYY-MM-DD in UTC, without a date crate.
pub fn today() -> String {
    let days = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() / 86_400).unwrap_or(0) as i64;
    // Howard Hinnant's civil-from-days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}")
}

#[allow(clippy::too_many_arguments)]
pub fn export<F: FnMut(u64, u64)>(st: &AppState, audience: &Audience, label: &str, path: Option<&str>,
                                   columns: Option<&[String]>, max_identifiers: Option<usize>, progress: F) -> ApiResult<ExportResult> {
    let args = ExportArgs { columns: columns.map(|c| c.to_vec()), max_identifiers, ..Default::default() };
    export_with(st, audience, label, path, &args, progress)
}

pub fn export_with<F: FnMut(u64, u64)>(st: &AppState, audience: &Audience, label: &str, path: Option<&str>,
                                        args: &ExportArgs, progress: F) -> ApiResult<ExportResult> {
    let t0 = Instant::now();
    let cancel = st.export_cancel.clone();
    cancel.store(false, std::sync::atomic::Ordering::SeqCst);
    let out = st.session().with_store(|s| {
        *st.export_interrupt.lock().unwrap_or_else(|p| p.into_inner()) = Some(s.interrupt_handle());
        let target: PathBuf = match path {
            Some(p) => {
                let p = PathBuf::from(p);
                // A folder picked in the dialog gets the default file name inside it.
                if p.is_dir() { p.join(format!("{}-{}.csv", safe_label(label), today())) } else { p }
            }
            None => s.root().join("exports").join(format!("{}-{}.csv", safe_label(label), today())),
        };
        if let Some(dir) = target.parent() {
            std::fs::create_dir_all(dir)?;
        }
        if target.extension().and_then(|e| e.to_str()).map(|e| e.eq_ignore_ascii_case("csv")) != Some(true) {
            return Err(StoreError::Invalid("The export file name must end in .csv".into()));
        }
        let opts = audience_core::store::ExportOptions {
            columns: args.columns.clone(),
            max_identifiers: args.max_identifiers.unwrap_or(3).clamp(1, 10),
            layout: args.layout.clone().unwrap_or_else(|| "standard".into()),
            split_rows: args.split_rows,
            data_sheet: args.data_sheet.unwrap_or(true),
            batch: audience_core::store::EXPORT_BATCH,
            cancel: Some(cancel.clone()),
        };
        let done = s.export_full(audience, &target, &opts, progress);
        // Cleared before the session lock is let go, so a late cancel can't stop another query.
        *st.export_interrupt.lock().unwrap_or_else(|p| p.into_inner()) = None;
        let out = done?;
        Ok(ExportResult {
            rows: out.rows,
            records: out.records,
            path: out.paths[0].display().to_string(),
            paths: out.paths.iter().map(|p| p.display().to_string()).collect(),
            data_sheet: out.data_sheet.map(|p| p.display().to_string()),
            seconds: t0.elapsed().as_secs_f64(),
        })
    });
    // An export that failed before it started (bad file name...) also leaves no handle.
    *st.export_interrupt.lock().unwrap_or_else(|p| p.into_inner()) = None;
    Ok(out?)
}

/// Stop the export that is running, if any (docs/app-api.md `cancel_export`). It ends with
/// the error code CANCELLED and keeps no file. Does not wait for the session lock.
pub fn cancel_export(st: &AppState) -> bool {
    st.export_cancel.store(true, std::sync::atomic::Ordering::SeqCst);
    match st.export_interrupt.lock().unwrap_or_else(|p| p.into_inner()).as_ref() {
        Some(h) => {
            h.interrupt();
            true
        }
        None => false,
    }
}

/// Give the drive a new passphrase (docs/app-api.md `change_passphrase`). The session
/// stays unlocked. WRONG_PASSPHRASE when `current` is not right, INVALID for a weak `new`.
pub fn change_passphrase(st: &AppState, current: &str, new: &str) -> ApiResult<()> {
    Ok(st.session().with_store(|s| s.change_passphrase(current, new)).map_err(|e| match ApiError::from(e) {
        ApiError { code: "WRONG_PASSPHRASE", .. } => ApiError { code: "WRONG_PASSPHRASE", message: "The current passphrase is not right".into() },
        other => other,
    })?)
}

/// Breakdowns and trait profile of the audience (docs/app-api.md `insight`). Counts only.
pub fn insight(st: &AppState, audience: &Audience) -> ApiResult<Value> {
    Ok(st.session().with_store(|s| s.insight(audience))?)
}

#[derive(Debug, Serialize)]
pub struct InsightExport {
    pub path: String,
    pub rows: u64,
}

/// The insight as a CSV sheet: `exports/<label>-insight-<date>.csv` unless `path` is given
/// (a `.csv` file, or a folder for the default name).
pub fn insight_export(st: &AppState, audience: &Audience, label: &str, path: Option<&str>) -> ApiResult<InsightExport> {
    Ok(st.session().with_store(|s| {
        let name = format!("{}-insight-{}.csv", safe_label(label), today());
        let target: PathBuf = match path {
            Some(p) => {
                let p = PathBuf::from(p);
                if p.is_dir() { p.join(&name) } else { p }
            }
            None => s.root().join("exports").join(&name),
        };
        if target.extension().and_then(|e| e.to_str()).map(|e| e.eq_ignore_ascii_case("csv")) != Some(true) {
            return Err(StoreError::Invalid("The file name must end in .csv".into()));
        }
        if let Some(dir) = target.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let rows = s.insight_csv(audience, &target)?;
        Ok(InsightExport { path: target.display().to_string(), rows })
    })?)
}

#[derive(Debug, Serialize)]
pub struct Matched {
    pub matched: usize,
}

pub fn optout_add(st: &AppState, entity: &str, kind: &str, value: &str) -> ApiResult<Matched> {
    let e = Entity::parse(entity)?;
    Ok(st.session().with_store(|s| Ok(Matched { matched: s.optout(kind, value, e)? }))?)
}

#[derive(Debug, Serialize)]
pub struct OptOutView {
    /// Position in the stored list, for `optout_remove` (with `added_at`).
    pub index: usize,
    pub entity: String,
    pub kind: String,
    pub value_masked: String,
    pub added_at: String,
    pub matched: bool,
}

#[derive(Debug, Serialize)]
pub struct OptOutList {
    pub entries: Vec<OptOutView>,
    pub total: usize,
}

pub fn optout_list(st: &AppState) -> ApiResult<OptOutList> {
    use audience_core::store::{mask_email, mask_phone};
    Ok(st.session().with_store(|s| {
        let entries: Vec<OptOutView> = s.optouts.iter().enumerate().rev().map(|(index, o)| OptOutView {
            index,
            entity: o.entity.clone(),
            kind: o.kind.clone(),
            value_masked: match o.kind.as_str() { "email" => mask_email(&o.value), "phone" => mask_phone(&o.value), _ => "(name)".into() },
            added_at: o.added_at.clone(),
            matched: o.key >= 0,
        }).collect();
        let total = entries.len();
        Ok(OptOutList { entries, total })
    })?)
}

#[derive(Debug, Serialize)]
pub struct Restored {
    /// Records back in counts and exports (0 when another request still covers them, or none matched).
    pub restored: usize,
}

/// Take back an opt-out request added by mistake; a reason is required and the removal is
/// logged (masked) to logs/optouts.log. `INVALID` when the list changed since it was read.
pub fn optout_remove(st: &AppState, index: usize, added_at: &str, reason: &str) -> ApiResult<Restored> {
    Ok(st.session().with_store(|s| {
        let before = s.active_optouts();
        s.optout_remove(index, added_at, reason)?;
        Ok(Restored { restored: before - s.active_optouts() })
    })?)
}

pub fn optout_add_person(st: &AppState, first_name: &str, last_name: &str, zip5: &str) -> ApiResult<Matched> {
    Ok(st.session().with_store(|s| Ok(Matched { matched: s.optout_person_by_name(first_name, last_name, zip5)? }))?)
}

#[derive(Debug, Serialize)]
pub struct Imported {
    pub matched: usize,
    pub rows: usize,
}

pub fn optout_import(st: &AppState, entity: &str, csv_path: &str) -> ApiResult<Imported> {
    let e = Entity::parse(entity)?;
    Ok(st.session().with_store(|s| {
        let (matched, rows) = s.optout_import_csv(Path::new(csv_path), e)?;
        Ok(Imported { matched, rows })
    })?)
}

/// Export log entries, newest first (`logs/exports.log`). Each gets `on_drive`: whether its
/// first file is still in the drive's exports folder (false once deleted, or saved elsewhere).
pub fn export_log(st: &AppState, limit: Option<usize>) -> ApiResult<Vec<Value>> {
    Ok(st.session().with_store(|s| {
        let dir = s.root().join("exports");
        let mut entries = s.export_log(limit.unwrap_or(100).min(10_000))?;
        for e in entries.iter_mut() {
            let here = e.get("file").and_then(Value::as_str).and_then(export_name).is_some_and(|f| dir.join(f).is_file());
            if let Some(o) = e.as_object_mut() {
                o.insert("on_drive".into(), Value::Bool(here));
            }
        }
        Ok(entries)
    })?)
}

/// A bare file name an export can have: no folders, no `..`, ending .csv or .txt.
fn export_name(f: &str) -> Option<&str> {
    let ok = !f.is_empty() && !f.contains(['/', '\\', ':']) && f != "." && f != ".." && !f.starts_with('.')
        && (f.to_ascii_lowercase().ends_with(".csv") || f.to_ascii_lowercase().ends_with(".txt"));
    ok.then_some(f)
}

#[derive(Debug, Serialize)]
pub struct Deleted {
    pub deleted: usize,
}

/// Delete exported files from the drive's exports folder: bare file names only (.csv or
/// .txt), never anything outside that folder. Names already gone are skipped. This is an
/// ordinary delete, not a secure wipe.
pub fn delete_exports(st: &AppState, files: &[String]) -> ApiResult<Deleted> {
    Ok(st.session().with_store(|s| {
        let dir = s.root().join("exports");
        let names: Vec<&str> = files.iter().map(|f| export_name(f)).collect::<Option<_>>()
            .ok_or_else(|| audience_core::store::StoreError::Invalid("Only exported files in the drive's exports folder can be deleted".into()))?;
        let mut deleted = 0;
        for n in names {
            let p = dir.join(n);
            if p.is_file() {
                std::fs::remove_file(&p)?;
                deleted += 1;
            }
        }
        Ok(Deleted { deleted })
    })?)
}

/// Seconds before the idle lock (null when locked). Asking does not count as use.
pub fn idle_left(st: &AppState) -> Option<u64> {
    st.session().idle_left().map(|d| d.as_secs())
}

/// Count as use, so the idle lock starts over ("Stay unlocked").
pub fn keep_alive(st: &AppState) -> ApiResult<()> {
    Ok(st.session().with_store(|_| Ok(()))?)
}

/// Check a path before showing it in Finder/Explorer: only an existing CSV file, and only
/// while unlocked. The reveal itself is done by the opener plugin from Rust (lib.rs); the
/// UI gets no opener permission, so it can never open URLs or run programs.
pub fn check_reveal(st: &AppState, path: &str) -> ApiResult<PathBuf> {
    st.session().with_store(|_| Ok(()))?;
    let p = PathBuf::from(path);
    let is_csv = p.extension().and_then(|e| e.to_str()).map(|e| e.eq_ignore_ascii_case("csv")) == Some(true);
    if !is_csv || !p.is_file() {
        return Err(ApiError { code: "INVALID", message: "Only an exported CSV file can be shown".into() });
    }
    Ok(p)
}

pub fn saved_list(st: &AppState) -> ApiResult<Vec<SavedAudience>> {
    Ok(st.session().with_store(|s| Ok(s.saved_list()))?)
}

pub fn saved_put(st: &AppState, name: &str, audience: &Audience) -> ApiResult<()> {
    Ok(st.session().with_store(|s| s.saved_put(name, audience))?)
}

pub fn saved_delete(st: &AppState, name: &str) -> ApiResult<bool> {
    Ok(st.session().with_store(|s| s.saved_delete(name))?)
}

/// A saved view's note, folder and column layout; None or blank clears each.
pub fn saved_meta(st: &AppState, name: &str, note: Option<&str>, folder: Option<&str>, layout: Option<&Value>) -> ApiResult<()> {
    Ok(st.session().with_store(|s| s.saved_meta(name, note, folder, layout))?)
}

pub fn preset_list(st: &AppState) -> ApiResult<Vec<ExportPreset>> {
    Ok(st.session().with_store(|s| Ok(s.preset_list()))?)
}

pub fn preset_put(st: &AppState, name: &str, entity: &str, settings: &Value) -> ApiResult<()> {
    let e = Entity::parse(entity)?;
    Ok(st.session().with_store(|s| s.preset_put(name, e, settings))?)
}

pub fn preset_delete(st: &AppState, name: &str) -> ApiResult<bool> {
    Ok(st.session().with_store(|s| s.preset_delete(name))?)
}

/// Opt-out activity, newest first (`logs/optouts.log`): added, imported and removed, masked.
pub fn optout_log(st: &AppState, limit: Option<usize>) -> ApiResult<Vec<Value>> {
    Ok(st.session().with_store(|s| s.optout_log(limit.unwrap_or(100).min(10_000)))?)
}

/// Called by the background timer; returns the reason if the session just locked.
pub fn check_lock(st: &AppState) -> Option<LockReason> {
    st.session().check()
}

pub fn reason_str(r: LockReason) -> &'static str {
    match r {
        LockReason::Idle => "idle",
        LockReason::DriveRemoved => "drive_removed",
        LockReason::User => "user",
    }
}

