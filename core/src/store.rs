//! Open the drive, resolve audiences, preview, export, opt-outs.
//! Port of `engine/audience_engine/store.py`. Results must match the Python engine and
//! the answer key in tests/golden/answers.json.

use crate::crypto::{check_new_passphrase, decrypt_blob, encrypt_blob, random_nonce, rewrap, unlock_keys, CryptoError, KeyInfo, Keys};
use crate::query::{evaluate, parse, refs, to_text, ExpressionError, Node};
use crate::search::{Match, Trait, TraitIndex};
use crate::sysinfo::total_ram_bytes;
use std::collections::VecDeque;
use duckdb::types::Value as DValue;
use duckdb::{params, Connection};
/// Stops a running query from another thread (export cancel).
pub use duckdb::InterruptHandle;
use roaring::RoaringBitmap;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

pub const PERSON_COLUMNS: &[&str] = &[
    "first_name", "last_name", "street", "city", "state", "zip5", "county", "dma", "cbsa", "birth_year", "gender",
];
pub const BUSINESS_COLUMNS: &[&str] = &[
    "name", "street", "city", "state", "zip5", "county", "dma", "cbsa", "website", "industry", "employee_range",
];

#[derive(Debug)]
pub enum StoreError {
    WrongPassphrase,
    NotFound(String),
    UnknownTrait(String),
    Expression(ExpressionError),
    Invalid(String),
    Db(duckdb::Error),
    Io(std::io::Error),
    Crypto(crate::crypto::CryptoError),
    /// An encrypted list in data/ can't be read and has no readable copy.
    Damaged(String),
    /// The export was stopped on request; no file was kept.
    Cancelled,
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StoreError::WrongPassphrase => write!(f, "Wrong passphrase"),
            StoreError::NotFound(p) => write!(f, "No database found at {p}"),
            StoreError::UnknownTrait(c) => write!(f, "Unknown trait: {c}"),
            StoreError::Expression(e) => write!(f, "{e}"),
            StoreError::Invalid(m) => write!(f, "{m}"),
            StoreError::Db(e) => write!(f, "Database error: {e}"),
            StoreError::Io(e) => write!(f, "File error: {e}"),
            StoreError::Crypto(e) => write!(f, "{e}"),
            StoreError::Cancelled => write!(f, "Export stopped. No file was kept."),
            StoreError::Damaged(n) => write!(
                f,
                "The file data/{n} on this drive is damaged and has no readable copy. Restore data/{n} from your backup of the drive."
            ),
        }
    }
}
impl std::error::Error for StoreError {}
impl From<duckdb::Error> for StoreError {
    fn from(e: duckdb::Error) -> Self {
        StoreError::Db(e)
    }
}
impl From<std::io::Error> for StoreError {
    fn from(e: std::io::Error) -> Self {
        StoreError::Io(e)
    }
}
impl From<ExpressionError> for StoreError {
    fn from(e: ExpressionError) -> Self {
        StoreError::Expression(e)
    }
}

pub type Result<T> = std::result::Result<T, StoreError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Entity {
    Person,
    Business,
}

impl Entity {
    pub fn parse(s: &str) -> Result<Entity> {
        match s {
            "person" => Ok(Entity::Person),
            "business" => Ok(Entity::Business),
            _ => Err(StoreError::Invalid("entity must be 'person' or 'business'".into())),
        }
    }
    fn bitmap_table(self) -> &'static str {
        match self {
            Entity::Person => "aud.trait_bitmaps",
            Entity::Business => "aud.business_bitmaps",
        }
    }
    fn trait_table(self) -> &'static str {
        match self {
            Entity::Person => "aud.traits",
            Entity::Business => "aud.business_traits",
        }
    }
    fn key(self) -> &'static str {
        match self {
            Entity::Person => "person_key",
            Entity::Business => "business_key",
        }
    }
    fn as_str(self) -> &'static str {
        match self {
            Entity::Person => "person",
            Entity::Business => "business",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Audience {
    pub entity: Entity,
    pub expr: Option<String>,
    pub employer_expr: Option<String>,
}

impl Audience {
    pub fn describe(&self) -> Result<String> {
        fn txt(e: &str) -> Result<String> {
            let n = parse(e)?;
            Ok(if matches!(n, Node::Or(_)) { format!("({})", to_text(&n)) } else { to_text(&n) })
        }
        let mut parts = Vec::new();
        if let Some(e) = &self.expr {
            parts.push(txt(e)?);
        }
        if let Some(e) = &self.employer_expr {
            parts.push(format!("works at a business where {}", txt(e)?));
        }
        let what = if self.entity == Entity::Person { "People" } else { "Businesses" };
        Ok(format!("{what}: {}", if parts.is_empty() { "everyone".to_string() } else { parts.join(" AND ") }))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OptOutEntry {
    pub entity: String,
    pub key: i64,
    pub kind: String,
    pub value: String,
    pub added_at: String,
    /// Name opt-outs only: [first, last, zip5], so a data refresh can apply them again
    /// exactly (the value text is ambiguous when a name has a space). Absent in older files.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_parts: Option<Vec<String>>,
}

/// Least-recently-used cache of trait bitmaps, bounded by serialized size in bytes.
struct BitmapCache {
    budget: usize,
    used: usize,
    items: HashMap<(Entity, i32), (RoaringBitmap, usize)>,
    order: VecDeque<(Entity, i32)>,
}

impl BitmapCache {
    fn new(budget: usize) -> Self {
        BitmapCache { budget, used: 0, items: HashMap::new(), order: VecDeque::new() }
    }
    fn touch(&mut self, key: (Entity, i32)) {
        if let Some(pos) = self.order.iter().position(|k| *k == key) {
            self.order.remove(pos);
        }
        self.order.push_back(key);
    }
    fn get(&mut self, key: &(Entity, i32)) -> Option<RoaringBitmap> {
        let bm = self.items.get(key)?.0.clone();
        self.touch(*key);
        Some(bm)
    }
    fn put(&mut self, key: (Entity, i32), bm: RoaringBitmap, size: usize) {
        if let Some((_, old)) = self.items.insert(key, (bm, size)) {
            self.used -= old;
        }
        self.used += size;
        self.touch(key);
        while self.used > self.budget && self.order.len() > 1 {
            if let Some(k) = self.order.pop_front() {
                if let Some((_, s)) = self.items.remove(&k) {
                    self.used -= s;
                }
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SavedAudience {
    pub name: String,
    pub entity: Entity,
    pub expr: Option<String>,
    pub employer_expr: Option<String>,
    pub saved_at: String,
    /// A short note, a folder name and the results table's column layout (see
    /// `check_layout`). All optional and absent in older files; saving a view again keeps them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layout: Option<Value>,
}

/// The export dialog's choices kept under a name (`data/presets.enc`). Only the dialog's
/// settings, never people; every export is still checked in full by the core.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ExportPreset {
    pub name: String,
    pub entity: Entity,
    pub settings: Value,
    pub saved_at: String,
}

/// A saved view's column layout: `{"columns": [names], "pinned": [names], "widths": {name:
/// pixels}}`, every key optional. Returns None for an empty layout. Same rules as Python
/// `check_layout`.
pub fn check_layout(layout: Option<&Value>) -> Result<Option<Value>> {
    let Some(layout) = layout else { return Ok(None) };
    let bad = |m: &str| StoreError::Invalid(m.into());
    let obj = layout.as_object().ok_or_else(|| bad("A column layout has only columns, pinned and widths"))?;
    if obj.keys().any(|k| !matches!(k.as_str(), "columns" | "pinned" | "widths")) {
        return Err(bad("A column layout has only columns, pinned and widths"));
    }
    let name_ok = |c: &str| { let n = c.chars().count(); n > 0 && n <= 64 };
    let mut out = Map::new();
    for k in ["columns", "pinned"] {
        let Some(v) = obj.get(k).filter(|v| !v.is_null()) else { continue };
        let ok = v.as_array().is_some_and(|a| a.len() <= 200 && a.iter().all(|c| c.as_str().is_some_and(name_ok)));
        if !ok {
            return Err(bad(&format!("Layout {k} must be a list of column names")));
        }
        out.insert(k.into(), v.clone());
    }
    if let Some(w) = obj.get("widths").filter(|v| !v.is_null()) {
        let ok = w.as_object().is_some_and(|m| m.len() <= 200 && m.iter().all(|(c, px)| {
            name_ok(c) && px.as_u64().is_some_and(|px| (40..=800).contains(&px))
        }));
        if !ok {
            return Err(bad("Layout widths must be column names with 40 to 800 pixels"));
        }
        out.insert("widths".into(), w.clone());
    }
    Ok(if out.is_empty() { None } else { Some(Value::Object(out)) })
}

pub const PLACE_LEVELS: &[&str] = &["state", "county", "zip5", "dma", "cbsa"];
pub const EXPORT_BATCH: usize = 100_000;

pub struct Store {
    con: Connection,
    root: PathBuf,
    pub low_memory: bool,
    pub meta: Map<String, Value>,
    counts: HashMap<Entity, u32>,
    traits: HashMap<Entity, TraitIndex>,
    cache: BitmapCache,
    optout_key: [u8; 32],
    /// The drive's keys, kept to check the current passphrase when it is changed.
    keys: Keys,
    pub optouts: Vec<OptOutEntry>,
    pub saved: Vec<SavedAudience>,
    pub presets: Vec<ExportPreset>,
    /// Problems found when opening (a list restored from its copy), shown once unlocked.
    pub warnings: Vec<String>,
    /// The drive's embedding model (data/models/), loaded on the first search that needs it.
    /// None inside: no model, no trait vectors, or the model failed to load (keyword search).
    embedder: std::sync::OnceLock<Option<crate::embed::Embedder>>,
    /// "With email" / "with phone" bitmaps per entity (aud.reach_bitmaps), loaded on first use.
    /// Empty on drives built before they existed.
    reach: Option<HashMap<(Entity, String), RoaringBitmap>>,
    /// Insight: breakdown bitmaps (aud.breakdown_bitmaps) and profile samples (aud.sample_bitmaps).
    breakdowns: Option<HashMap<(Entity, String), Vec<(String, RoaringBitmap)>>>,
    samples: HashMap<Entity, HashMap<i32, RoaringBitmap>>,
}

fn restored_warning(what: &str, copy: &str) -> String {
    format!(
        "The {what} file was damaged and has been restored from its copy ({copy}). Check that the most recent changes are there and redo any that are missing."
    )
}

/// How many of an audience have at least one email, and at least one phone.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reach {
    pub email: u64,
    pub phone: u64,
}


/// Audience insight dimensions per entity: (dimension, label, order); see Python INSIGHT_DIMENSIONS.
pub fn insight_dimensions(e: Entity) -> &'static [(&'static str, &'static str, &'static str)] {
    match e {
        Entity::Person => &[("state", "State", "count"), ("age", "Age", "fixed"), ("gender", "Gender", "fixed")],
        Entity::Business => &[("state", "State", "count"), ("industry", "Industry", "count"), ("employee_range", "Company size", "number")],
    }
}
pub const PROFILE_MIN_AUDIENCE: u64 = 100;
pub const PROFILE_MIN_COUNT: u64 = 10;
const FIXED_ORDER: [&str; 10] = ["18-24", "25-34", "35-44", "45-54", "55-64", "65-74", "75+", "Female", "Male", "Other"];

fn order_values(vals: Vec<(String, u64, u64)>, order: &str) -> Vec<(String, u64, u64)> {
    let (mut known, mut unknown): (Vec<_>, Vec<_>) = vals.into_iter().partition(|v| v.0 != "Unknown");
    match order {
        "count" => {
            known.retain(|v| v.1 > 0);
            known.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
            unknown.retain(|v| v.1 > 0);
        }
        "fixed" => {
            let pos = |s: &str| FIXED_ORDER.iter().position(|x| *x == s).unwrap_or(FIXED_ORDER.len());
            known.sort_by(|a, b| pos(&a.0).cmp(&pos(&b.0)).then(a.0.cmp(&b.0)));
        }
        _ => {
            let first_number = |s: &str| -> u64 {
                let start = s.find(|c: char| c.is_ascii_digit());
                match start {
                    Some(i) => {
                        let digits: String = s[i..].chars().take_while(|c| c.is_ascii_digit() || *c == ',').filter(|c| *c != ',').collect();
                        digits.parse().unwrap_or(1 << 62)
                    }
                    None => 1 << 62,
                }
            };
            known.sort_by(|a, b| first_number(&a.0).cmp(&first_number(&b.0)).then(a.0.cmp(&b.0)));
        }
    }
    known.extend(unknown);
    known
}

/// c / t as a percentage with one decimal, rounded half up, in integers (Python `pct`).
pub fn pct(c: u64, t: u64) -> String {
    if t == 0 {
        return String::new();
    }
    let q = (2000 * c as u128 + t as u128) / (2 * t as u128);
    format!("{}.{}", q / 10, q % 10)
}

/// (c / a) / (b / t) x 100, rounded half up (Python `index_of`).
pub fn index_of(c: u64, a: u64, b: u64, t: u64) -> String {
    if a == 0 || b == 0 {
        return String::new();
    }
    let (c, a, b, t) = (c as u128, a as u128, b as u128, t as u128);
    ((200 * c * t + a * b) / (2 * a * b)).to_string()
}

fn csv_field(x: &str) -> String {
    if x.contains([',', '"', '\r', '\n']) { format!("\"{}\"", x.replace('"', "\"\"")) } else { x.to_string() }
}

/// Export layouts shared with the Python engine (engine/audience_engine/export_layouts.json).
pub const LAYOUTS_JSON: &str = include_str!("../../engine/audience_engine/export_layouts.json");

pub fn layouts() -> &'static Value {
    static L: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    L.get_or_init(|| serde_json::from_str(LAYOUTS_JSON).expect("export_layouts.json is valid JSON"))
}

/// The layouts in display order: (name, label, summary).
pub fn layout_list() -> Vec<(String, String, String)> {
    layout_details().into_iter().map(|d| (d.name, d.label, d.summary)).collect()
}

/// One export layout as the app lists it.
#[derive(Debug, Clone)]
pub struct LayoutDetail {
    pub name: String,
    pub label: String,
    pub summary: String,
    /// "person" and/or "business".
    pub entities: Vec<String>,
    /// A contact kind the drive must have (e.g. "maid"), if any.
    pub needs: Option<String>,
}

pub fn layout_details() -> Vec<LayoutDetail> {
    let l = layouts();
    let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
    l["order"].as_array().unwrap().iter().filter_map(|n| n.as_str()).map(|n| {
        let s = &l["layouts"][n];
        LayoutDetail {
            name: n.to_string(), label: text(&s["label"]), summary: text(&s["summary"]),
            entities: s["entities"].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                .unwrap_or_else(|| vec!["person".into(), "business".into()]),
            needs: s["needs"].as_str().map(String::from),
        }
    }).collect()
}

/// How to export (Python `export(...)` keyword arguments).
#[derive(Debug, Clone)]
pub struct ExportOptions {
    pub columns: Option<Vec<String>>,
    pub max_identifiers: usize,
    pub layout: String,
    pub split_rows: Option<u64>,
    pub data_sheet: bool,
    pub batch: usize,
    /// Set from another thread to stop the export at the next batch (with
    /// `Store::interrupt_handle` to also stop a query that is running).
    pub cancel: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
}

impl Default for ExportOptions {
    fn default() -> Self {
        ExportOptions { columns: None, max_identifiers: 3, layout: "standard".into(), split_rows: None, data_sheet: false, batch: EXPORT_BATCH, cancel: None }
    }
}

#[derive(Debug, Clone)]
pub struct ExportOutcome {
    pub rows: u64,
    pub records: u64,
    pub paths: Vec<PathBuf>,
    pub data_sheet: Option<PathBuf>,
}

/// Write a file whole or not at all: a sibling `.new` file, synced, then renamed over it.
fn write_whole(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".new");
    let tmp = PathBuf::from(tmp);
    let mut f = fs::File::create(&tmp)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    drop(f);
    fs::rename(&tmp, path)
}

fn partial_path(p: &Path) -> PathBuf {
    let mut s = p.as_os_str().to_owned();
    s.push(".partial");
    PathBuf::from(s)
}

fn sql_str(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

impl Store {
    pub fn open(root: impl AsRef<Path>, passphrase: &str, low_memory: Option<bool>) -> Result<Store> {
        let root = root.as_ref().to_path_buf();
        let db = root.join("data").join("audience.duckdb");
        if !db.exists() {
            return Err(StoreError::NotFound(db.display().to_string()));
        }
        let info: KeyInfo = serde_json::from_str(&fs::read_to_string(root.join("data").join("keyinfo.json"))?)
            .map_err(|e| StoreError::Invalid(format!("keyinfo.json: {e}")))?;
        let keys = unlock_keys(passphrase, &info).map_err(|e| match e {
            CryptoError::WrongPassphrase => StoreError::WrongPassphrase,
            e => StoreError::Crypto(e),
        })?;
        let ram = total_ram_bytes();
        let low = low_memory.unwrap_or(ram < 30 * (1 << 30));
        let tmp = root.join("tmp");
        fs::create_dir_all(&tmp)?;
        let con = Connection::open_in_memory()?;
        let limit_mb = (ram as f64 * if low { 0.5 } else { 0.7 }) as u64 >> 20;
        con.execute_batch(&format!(
            "SET temp_directory = {}; SET memory_limit = '{}MB';",
            sql_str(&tmp.display().to_string()),
            limit_mb
        ))?;
        let attach = format!(
            "ATTACH {} AS aud (ENCRYPTION_KEY '{}', READ_ONLY)",
            sql_str(&db.display().to_string()),
            keys.db_key_hex
        );
        if let Err(e) = con.execute_batch(&attach) {
            return Err(if e.to_string().contains("Wrong encryption key") { StoreError::WrongPassphrase } else { e.into() });
        }
        let mut meta = Map::new();
        {
            let mut st = con.prepare("SELECT key, value FROM aud.meta")?;
            let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            for row in rows {
                let (k, v) = row?;
                meta.insert(k, serde_json::from_str(&v).unwrap_or(Value::String(v)));
            }
        }
        let n = |k: &str| meta.get(k).and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        let counts = HashMap::from([(Entity::Person, n("people")), (Entity::Business, n("businesses"))]);
        let mut store = Store {
            con,
            root,
            low_memory: low,
            meta,
            counts,
            traits: HashMap::new(),
            embedder: std::sync::OnceLock::new(),
            reach: None,
            breakdowns: None,
            samples: HashMap::new(),
            cache: BitmapCache::new((ram as f64 * if low { 0.05 } else { 0.25 }) as usize),
            optout_key: keys.optout_key,
            keys: keys.clone(),
            optouts: Vec::new(),
            saved: Vec::new(),
            presets: Vec::new(),
            warnings: Vec::new(),
        };
        for e in [Entity::Person, Entity::Business] {
            let t = store.load_traits(e)?;
            store.traits.insert(e, t);
        }
        let (optouts, from) = store.load_list("optouts.enc")?;
        store.optouts = optouts;
        if let Some(c) = from {
            store.save_list("optouts.enc", &store.optouts)?;
            store.warnings.push(restored_warning("opt-out list", &c));
        }
        let (saved, from) = store.load_list("saved.enc")?;
        store.saved = saved;
        if let Some(c) = from {
            store.save_list("saved.enc", &store.saved)?;
            store.warnings.push(restored_warning("saved audiences", &c));
        }
        let (presets, from) = store.load_list("presets.enc")?;
        store.presets = presets;
        if let Some(c) = from {
            store.save_list("presets.enc", &store.presets)?;
            store.warnings.push(restored_warning("export presets", &c));
        }
        Ok(store)
    }

    fn load_traits(&self, e: Entity) -> Result<TraitIndex> {
        let mut st = self.con.prepare(&format!(
            "SELECT trait_id, trait_code, domain, name, value, label, description, availability_note, size, search_text FROM {}",
            e.trait_table()
        ))?;
        let rows = st.query_map([], |r| {
            Ok(Trait {
                trait_id: r.get(0)?,
                code: r.get(1)?,
                domain: r.get(2)?,
                name: r.get(3)?,
                value: r.get(4)?,
                label: r.get(5)?,
                description: r.get(6)?,
                availability_note: r.get(7)?,
                size: r.get(8)?,
                search_text: r.get(9)?,
            })
        })?;
        let traits = rows.collect::<std::result::Result<Vec<_>, _>>()?;
        // Trait vectors for plain-words search (NULL for places and on drives without a model).
        let mut st = self.con.prepare(&format!(
            "SELECT trait_id, embedding FROM {} WHERE embedding IS NOT NULL",
            e.trait_table()
        ))?;
        let mut by_id: HashMap<i32, Vec<f32>> = HashMap::new();
        let rows = st.query_map([], |r| Ok((r.get::<_, i32>(0)?, r.get::<_, duckdb::types::Value>(1)?)))?;
        for row in rows {
            let (id, v) = row?;
            if let duckdb::types::Value::List(items) = v {
                let vec: Vec<f32> = items
                    .into_iter()
                    .map(|x| match x {
                        duckdb::types::Value::Float(f) => f,
                        duckdb::types::Value::Double(f) => f as f32,
                        _ => 0.0,
                    })
                    .collect();
                by_id.insert(id, vec);
            }
        }
        let dim = by_id.values().map(Vec::len).max().unwrap_or(0);
        Ok(TraitIndex::new(traits).with_embeddings(dim, &by_id))
    }

    /// The drive's embedding model, if it has one and any trait vectors; loaded once.
    pub fn embedder(&self) -> Option<&crate::embed::Embedder> {
        self.embedder
            .get_or_init(|| {
                if !self.traits.values().any(TraitIndex::has_embeddings) {
                    return None;
                }
                let dir = crate::embed::find_model_dir(&self.root.join("data").join("models"))?;
                crate::embed::Embedder::load(&dir).ok()
            })
            .as_ref()
    }

    /// The AUDIENCE folder this store was opened from.
    /// Something another thread can use to stop the query running now (export cancel).
    pub fn interrupt_handle(&self) -> std::sync::Arc<InterruptHandle> {
        self.con.interrupt_handle()
    }

    /// Python `change_passphrase`: re-wrap the drive's keys under `new` in data/keyinfo.json
    /// (written whole or not at all) and give MANIFEST.sha256 its new fingerprint.
    pub fn change_passphrase(&mut self, current: &str, new: &str) -> Result<()> {
        let path = self.root.join("data").join("keyinfo.json");
        let info: KeyInfo = serde_json::from_str(&fs::read_to_string(&path)?)
            .map_err(|e| StoreError::Invalid(format!("keyinfo.json: {e}")))?;
        let ok = matches!(unlock_keys(current, &info), Ok(k) if k == self.keys);
        if !ok {
            return Err(StoreError::WrongPassphrase);
        }
        check_new_passphrase(current, new).map_err(StoreError::Invalid)?;
        let next = rewrap(&self.keys, new, &info, None, None).map_err(StoreError::Crypto)?;
        write_whole(&path, (serde_json::to_string_pretty(&next).unwrap_or_default()).as_bytes())?;
        self.update_manifest_line("data/keyinfo.json")?;
        Ok(())
    }

    /// Python `update_manifest_line`. False when there is no manifest or it lacks `rel`.
    fn update_manifest_line(&self, rel: &str) -> Result<bool> {
        let manifest = self.root.join("MANIFEST.sha256");
        if !manifest.exists() {
            return Ok(false);
        }
        let file = rel.split('/').fold(self.root.clone(), |p, part| p.join(part));
        let digest: String = self.con.query_row(
            "SELECT sha256(content) FROM read_blob(?)", params![file.display().to_string()], |r| r.get(0))?;
        let text = fs::read_to_string(&manifest)?;
        let mut found = false;
        let lines: Vec<String> = text.split('\n').map(|l| {
            // A manifest written on Windows has \r\n line endings: keep them as they are.
            let (body, cr) = match l.strip_suffix('\r') { Some(b) => (b, "\r"), None => (l, "") };
            if body.ends_with(&format!("  {rel}")) {
                found = true;
                format!("{digest}  {rel}{cr}")
            } else {
                l.to_string()
            }
        }).collect();
        if found {
            write_whole(&manifest, lines.join("\n").as_bytes())?;
        }
        Ok(found)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Opt-out entries matched to a record (key >= 0) count as active opt-outs.
    pub fn active_optouts(&self) -> usize {
        // Records opted out (each once), however many requests name them.
        self.optouts.iter().filter(|o| o.key >= 0).map(|o| (o.entity.as_str(), o.key)).collect::<std::collections::HashSet<_>>().len()
    }

    pub fn traits(&self, e: Entity) -> &[Trait] {
        &self.traits[&e].traits
    }

    pub fn trait_by_code(&self, e: Entity, code: &str) -> Result<&Trait> {
        self.traits[&e].get(code).ok_or_else(|| StoreError::UnknownTrait(code.to_string()))
    }

    /// Plain-words trait suggestions (see search.rs). Nothing is added to an audience.
    /// Uses the drive's embedding model when there is one (like Python `search_traits`).
    pub fn search_traits(&self, e: Entity, query: &str, limit: usize, include_geo: bool) -> Vec<Match> {
        self.search_traits_with(e, query, limit, include_geo, true)
    }

    pub fn search_traits_with(&self, e: Entity, query: &str, limit: usize, include_geo: bool, use_model: bool) -> Vec<Match> {
        let qvec = if use_model {
            self.embedder().and_then(|m| m.embed_one(query, crate::embed::Kind::Query).ok())
        } else {
            None
        };
        self.traits[&e].search_with(query, limit, include_geo, qvec.as_deref())
    }

    pub fn bitmap(&mut self, e: Entity, code: &str) -> Result<RoaringBitmap> {
        let id = self.trait_by_code(e, code)?.trait_id;
        if let Some(b) = self.cache.get(&(e, id)) {
            return Ok(b);
        }
        let _t = Prof::new(format!("bitmap {code}"));
        let blob: Option<Vec<u8>> = self
            .con
            .query_row(&format!("SELECT bitmap FROM {} WHERE trait_id = ?", e.bitmap_table()), params![id], |r| r.get(0))
            .ok();
        let bm = match &blob {
            Some(b) => RoaringBitmap::deserialize_from(&b[..])?,
            None => RoaringBitmap::new(),
        };
        let size = blob.map(|b| b.len()).unwrap_or(0);
        self.cache.put((e, id), bm.clone(), size);
        Ok(bm)
    }

    pub fn universe(&self, e: Entity) -> RoaringBitmap {
        let mut u = RoaringBitmap::new();
        u.insert_range(0..self.counts[&e]);
        u
    }

    fn eval(&mut self, e: Entity, expr: Option<&str>) -> Result<RoaringBitmap> {
        let Some(expr) = expr else { return Ok(self.universe(e)) };
        let node = parse(expr)?;
        for code in refs(&node) {
            self.trait_by_code(e, &code)?;
        }
        let uni = self.universe(e);
        let mut get = |c: &str| self.bitmap(e, c);
        evaluate(&node, &mut get, &|| uni.clone())
    }

    fn optout_bitmap(&self, e: Entity) -> RoaringBitmap {
        self.optouts.iter().filter(|o| o.entity == e.as_str() && o.key >= 0).map(|o| o.key as u32).collect()
    }

    fn load_keys(&self, table: &str, col: &str, keys: &RoaringBitmap) -> Result<()> {
        let _t = Prof::new(format!("load_keys {table} n={}", keys.len()));
        self.con.execute_batch(&format!("CREATE OR REPLACE TEMP TABLE {table} ({col} UINTEGER)"))?;
        let mut app = self.con.appender(table)?;
        for k in keys.iter() {
            app.append_row(params![k])?;
        }
        app.flush()?;
        Ok(())
    }

    pub fn employees_of(&mut self, businesses: &RoaringBitmap) -> Result<RoaringBitmap> {
        if businesses.is_empty() {
            return Ok(RoaringBitmap::new());
        }
        self.load_keys("sel_biz", "business_key", businesses)?;
        let mut st = self.con.prepare("SELECT e.person_key FROM aud.employment e JOIN sel_biz USING (business_key)")?;
        let out: RoaringBitmap = st.query_map([], |r| r.get::<_, u32>(0))?.filter_map(|r| r.ok()).collect();
        Ok(out)
    }

    pub fn resolve(&mut self, aud: &Audience) -> Result<RoaringBitmap> {
        if aud.employer_expr.is_some() && aud.entity != Entity::Person {
            return Err(StoreError::Invalid("An employer filter only applies to people".into()));
        }
        let mut out = self.eval(aud.entity, aud.expr.as_deref())?;
        if let Some(emp) = aud.employer_expr.as_deref() {
            let biz = self.eval(Entity::Business, Some(emp))? - self.optout_bitmap(Entity::Business);
            out &= self.employees_of(&biz)?;
        }
        out -= self.optout_bitmap(aud.entity);
        Ok(out)
    }

    pub fn count(&mut self, aud: &Audience) -> Result<u64> {
        Ok(self.resolve(aud)?.len())
    }

    fn reach_bitmaps(&mut self) -> Result<&HashMap<(Entity, String), RoaringBitmap>> {
        if self.reach.is_none() {
            let has: i64 = self.con.query_row(
                "SELECT count(*) FROM duckdb_tables() WHERE database_name = 'aud' AND table_name = 'reach_bitmaps'",
                [],
                |r| r.get(0),
            )?;
            let mut map = HashMap::new();
            if has > 0 {
                let mut stmt = self.con.prepare("SELECT entity, kind, bitmap FROM aud.reach_bitmaps")?;
                let rows: Vec<(String, String, Vec<u8>)> = stmt
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                    .collect::<std::result::Result<_, _>>()?;
                for (e, kind, blob) in rows {
                    map.insert((Entity::parse(&e)?, kind), RoaringBitmap::deserialize_from(&blob[..])?);
                }
            }
            self.reach = Some(map);
        }
        Ok(self.reach.as_ref().unwrap())
    }

    /// How many of `keys` (an audience already resolved, so opt-outs are removed) have an
    /// email and a phone. None on drives built before the reach bitmaps existed.
    pub fn reach_of(&mut self, e: Entity, keys: &RoaringBitmap) -> Result<Option<Reach>> {
        let map = self.reach_bitmaps()?;
        Ok(match (map.get(&(e, "email".to_string())), map.get(&(e, "phone".to_string()))) {
            (Some(em), Some(ph)) => Some(Reach { email: keys.intersection_len(em), phone: keys.intersection_len(ph) }),
            _ => None,
        })
    }

    /// Count plus reach in one resolve, for the live count in the app.
    pub fn count_with_reach(&mut self, aud: &Audience) -> Result<(u64, Option<Reach>)> {
        let keys = self.resolve(aud)?;
        let reach = self.reach_of(aud.entity, &keys)?;
        Ok((keys.len(), reach))
    }

    /// Same SQL as Python's `_rows_sql` (default columns, contacts as email_1.., phone_1..).
    /// `range` = (first, last) key of the batch. Tables are stored in key order, so the
    /// BETWEEN filters let DuckDB skip every row group outside the batch instead of
    /// rescanning whole tables per batch. Results are unchanged.
    #[allow(clippy::too_many_arguments)]
    fn rows_sql_range(&self, aud: &Audience, columns: Option<&[String]>, k: usize, sort: Option<&str>, desc: bool, limit: Option<usize>, offset: usize, range: Option<(u32, u32)>) -> Result<String> {
        let person = aud.entity == Entity::Person;
        let (base, key, contacts, allowed) = if person {
            ("aud.people", "person_key", "aud.contacts", PERSON_COLUMNS)
        } else {
            ("aud.businesses", "business_key", "aud.business_contacts", BUSINESS_COLUMNS)
        };
        // Chosen columns (Python `_rows_sql`): repeats dropped, order kept; base columns in
        // the order chosen, then emails, phones and employer.
        let chosen: Option<Vec<&str>> = match columns {
            None => None,
            Some(c) => {
                let mut v: Vec<&str> = Vec::new();
                for x in c {
                    if !v.contains(&x.as_str()) {
                        v.push(x.as_str());
                    }
                }
                if v.is_empty() {
                    return Err(StoreError::Invalid("Choose at least one column".into()));
                }
                let extra: &[&str] = if person { &["emails", "phones", "employer"] } else { &["emails", "phones"] };
                let bad: Vec<&str> = v.iter().copied().filter(|c| !allowed.contains(c) && !extra.contains(c)).collect();
                if !bad.is_empty() {
                    return Err(StoreError::Invalid(format!("Unknown columns: {bad:?}")));
                }
                Some(v)
            }
        };
        let wants = |c: &str| chosen.as_ref().is_none_or(|v| v.contains(&c));
        if let Some(s) = sort {
            if !allowed.contains(&s) {
                return Err(StoreError::Invalid(format!("Cannot sort by {s}")));
            }
        }
        let within = |alias: &str, col: &str| match range {
            Some((lo, hi)) => format!(" AND {alias}.{col} BETWEEN {lo} AND {hi}"),
            None => String::new(),
        };
        let cw = within("c", key);
        let ew = within("e", "person_key");
        let bw = match range {
            Some((lo, hi)) => format!("WHERE b.{key} BETWEEN {lo} AND {hi}"),
            None => String::new(),
        };
        let base_cols: Vec<&str> = match &chosen {
            None => allowed.to_vec(),
            Some(v) => v.iter().copied().filter(|c| allowed.contains(c)).collect(),
        };
        let mut select: Vec<String> = base_cols.iter().map(|c| format!("b.{c}")).collect();
        let mut joins = String::new();
        if wants("emails") {
            select.extend((1..=k).map(|i| format!("em.v[{i}] AS email_{i}")));
            joins.push_str(&format!(
                "LEFT JOIN (SELECT c.{key}, list(c.value ORDER BY c.rank) AS v FROM {contacts} c JOIN sel USING ({key}) WHERE c.kind = 'email'{cw} GROUP BY 1) em USING ({key}) "
            ));
        }
        if wants("phones") {
            select.extend((1..=k).map(|i| format!("ph.v[{i}] AS phone_{i}")));
            joins.push_str(&format!(
                "LEFT JOIN (SELECT c.{key}, list(c.value ORDER BY c.rank) AS v FROM {contacts} c JOIN sel USING ({key}) WHERE c.kind = 'phone'{cw} GROUP BY 1) ph USING ({key}) "
            ));
        }
        let employer_chosen = chosen.as_ref().is_some_and(|v| v.contains(&"employer"));
        if person && (aud.employer_expr.is_some() || employer_chosen) {
            // With an employer filter, name an employer that matched it; otherwise any employer.
            let m = if aud.employer_expr.is_some() { "JOIN sel_emp USING (business_key) " } else { "" };
            select.push("emp.employer".into());
            joins.push_str(&format!(
                "LEFT JOIN (SELECT e.person_key, min(bz.name) AS employer FROM aud.employment e JOIN sel USING (person_key) \
                 {m}JOIN aud.businesses bz USING (business_key) WHERE TRUE{ew} GROUP BY 1) emp USING (person_key) "
            ));
        }
        let order = match sort {
            Some(s) => format!("b.{s} {} NULLS LAST, b.{key}", if desc { "DESC" } else { "ASC" }),
            None => format!("b.{key}"),
        };
        let lim = limit.map(|l| format!("LIMIT {l} OFFSET {offset}")).unwrap_or_default();
        Ok(format!("SELECT {} FROM {base} b JOIN sel USING ({key}) {joins} {bw} ORDER BY {order} {lim}", select.join(", ")))
    }

    fn prepare_rows(&mut self, aud: &Audience, keys: &RoaringBitmap) -> Result<()> {
        self.load_keys("sel", aud.entity.key(), keys)?;
        if let Some(emp) = aud.employer_expr.clone() {
            let biz = self.eval(Entity::Business, Some(&emp))?;
            self.load_keys("sel_emp", "business_key", &biz)?;
        }
        Ok(())
    }

    /// Rows as JSON objects. Emails and phones are masked unless `reveal` (see app-api.md).
    pub fn preview(&mut self, aud: &Audience, limit: usize, offset: usize, sort: Option<&str>, desc: bool, reveal: bool) -> Result<Vec<Map<String, Value>>> {
        self.preview_with(aud, limit, offset, sort, desc, reveal, false)
    }

    /// As `preview`; with `matched`, each row also gets "_matched": the trait codes of the
    /// view's main expression (sorted) that the record has (Python `preview(matched=True)`).
    #[allow(clippy::too_many_arguments)]
    pub fn preview_with(&mut self, aud: &Audience, limit: usize, offset: usize, sort: Option<&str>, desc: bool, reveal: bool, matched: bool) -> Result<Vec<Map<String, Value>>> {
        let _total = Prof::new("preview total".to_string());
        let t_res = Prof::new("preview resolve".to_string());
        let mut keys = self.resolve(aud)?;
        drop(t_res);
        let mut off = offset;
        if sort.is_none() {
            keys = keys.iter().skip(offset).take(limit).collect();
            off = 0;
        }
        let t_prep = Prof::new("preview prepare".to_string());
        self.prepare_rows(aud, &keys)?;
        drop(t_prep);
        let range = if sort.is_none() { keys.min().zip(keys.max()) } else { None };
        let mut sql = self.rows_sql_range(aud, None, 3, sort, desc, Some(limit), off, range)?;
        if matched {
            sql = format!("SELECT b.{} AS _key, {}", aud.entity.key(), &sql["SELECT ".len()..]);
        }
        let marks: Vec<(String, RoaringBitmap)> = if matched {
            let codes: Vec<String> = match &aud.expr {
                Some(x) if !x.trim().is_empty() => refs(&parse(x)?).into_iter().collect(),
                _ => Vec::new(),
            };
            let mut v = Vec::new();
            for c in codes {
                let bm = self.bitmap(aud.entity, &c)?;
                v.push((c, bm));
            }
            v
        } else {
            Vec::new()
        };
        let _t = Prof::new("preview query".to_string());
        let mut st = self.con.prepare(&sql)?;
        let mut rows = st.query([])?;
        let names: Vec<String> = rows.as_ref().map(|s| s.column_names()).unwrap_or_default();
        let mut out = Vec::new();
        while let Some(r) = rows.next()? {
            let mut m = Map::new();
            for (i, name) in names.iter().enumerate() {
                let v: DValue = r.get(i)?;
                m.insert(name.clone(), match v {
                    DValue::Null => Value::Null,
                    DValue::Int(x) => Value::from(x),
                    DValue::BigInt(x) => Value::from(x),
                    DValue::UInt(x) => Value::from(x),
                    DValue::Text(s) => Value::String(s),
                    other => Value::String(format!("{other:?}")),
                });
            }
            if matched {
                let k = m.shift_remove("_key").and_then(|v| v.as_u64()).unwrap_or(u64::MAX);
                let hit: Vec<Value> = marks.iter()
                    .filter(|(_, bm)| u32::try_from(k).is_ok_and(|k| bm.contains(k)))
                    .map(|(c, _)| Value::String(c.clone())).collect();
                m.insert("_matched".into(), Value::Array(hit));
            }
            if !reveal {
                for (name, v) in m.iter_mut() {
                    if let Value::String(s) = v {
                        if name.starts_with("email_") {
                            *s = mask_email(s);
                        } else if name.starts_with("phone_") {
                            *s = mask_phone(s);
                        }
                    }
                }
            }
            out.push(m);
        }
        Ok(out)
    }

    pub fn export(&mut self, aud: &Audience, path: &Path, max_identifiers: usize) -> Result<u64> {
        self.export_with_progress(aud, path, max_identifiers, |_, _| {})
    }

    /// Export in batches of EXPORT_BATCH keys (in key order, so the file is identical to a
    /// single-pass export), calling `progress(done, total)` after each batch.
    pub fn export_with_progress<F: FnMut(u64, u64)>(&mut self, aud: &Audience, path: &Path, max_identifiers: usize, progress: F) -> Result<u64> {
        self.export_batched(aud, path, max_identifiers, EXPORT_BATCH, progress)
    }

    /// As `export_with_progress`, with an explicit batch size (tests use small batches).
    pub fn export_batched<F: FnMut(u64, u64)>(&mut self, aud: &Audience, path: &Path, max_identifiers: usize, batch: usize, progress: F) -> Result<u64> {
        self.export_columns(aud, path, None, max_identifiers, batch, progress)
    }

    /// Export with chosen columns (`None` = every column; see Python `export(columns=...)`):
    /// base columns by name plus "emails", "phones" and, for people, "employer". Full records
    /// in one file, no data sheet; returns the rows written.
    pub fn export_columns<F: FnMut(u64, u64)>(&mut self, aud: &Audience, path: &Path, columns: Option<&[String]>, max_identifiers: usize, batch: usize, progress: F) -> Result<u64> {
        let opts = ExportOptions {
            columns: columns.map(|c| c.to_vec()),
            max_identifiers,
            batch,
            ..ExportOptions::default()
        };
        Ok(self.export_full(aud, path, &opts, progress)?.rows)
    }

    /// Python `export(...)`: any layout of export_layouts.json, optionally split into files of
    /// `split_rows` rows (name-001.csv...), with a data sheet (name-datasheet.txt).
    /// `progress(done, total)` counts records for full records, rows of other layouts.
    pub fn export_full<F: FnMut(u64, u64)>(&mut self, aud: &Audience, path: &Path, opts: &ExportOptions, mut progress: F) -> Result<ExportOutcome> {
        use std::io::Write;
        let t0 = std::time::Instant::now();
        let layouts = layouts();
        let spec = layouts["layouts"].get(&opts.layout).ok_or_else(|| {
            let names: Vec<&str> = layouts["order"].as_array().unwrap().iter().filter_map(|v| v.as_str()).collect();
            StoreError::Invalid(format!("Unknown layout '{}' (layouts: {})", opts.layout, names.join(", ")))
        })?;
        let standard = opts.layout == "standard";
        if !standard && opts.columns.is_some() {
            return Err(StoreError::Invalid("Columns can only be chosen for full records".into()));
        }
        if opts.split_rows == Some(0) {
            return Err(StoreError::Invalid("Rows per file must be a whole number of at least 1".into()));
        }
        let k = opts.max_identifiers;
        let columns = opts.columns.as_deref();
        // Check the columns before touching the output file.
        if standard {
            self.rows_sql_range(aud, columns, k, None, false, None, 0, None)?;
        }
        let (layout_sql, header): (String, Option<Vec<String>>) = if standard {
            (String::new(), None)
        } else {
            let ent = aud.entity.as_str();
            if let Some(allowed) = spec["entities"].as_array() {
                if !allowed.iter().any(|e| e.as_str() == Some(ent)) {
                    let who: Vec<&str> = allowed.iter().filter_map(|e| e.as_str())
                        .map(|e| if e == "person" { "people" } else { "businesses" }).collect();
                    return Err(StoreError::Invalid(format!("The {} format is only for {}",
                        spec["label"].as_str().unwrap_or_default(), who.join(" and "))));
                }
            }
            let sql = spec[ent].as_str().unwrap_or_default().replace("{k}", &k.to_string());
            let header = spec.get(format!("{ent}_header")).and_then(|h| h.as_array())
                .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect());
            (sql, header)
        };
        let cancel = opts.cancel.clone();
        let stopped = move || cancel.as_ref().is_some_and(|c| c.load(std::sync::atomic::Ordering::SeqCst));
        let keys = self.resolve(aud)?;
        let records = keys.len();
        if let Some(emp) = aud.employer_expr.clone() {
            let biz = self.eval(Entity::Business, Some(&emp))?;
            self.load_keys("sel_emp", "business_key", &biz)?;
        }
        let path_s = path.display().to_string();
        let stem = if path_s.to_lowercase().ends_with(".csv") { path_s[..path_s.len() - 4].to_string() } else { path_s.clone() };
        let part_path = |i: usize| PathBuf::from(format!("{stem}-{:03}.csv", i + 1));
        let tmp = PathBuf::from(format!("{stem}.part.csv"));
        let mut written: Vec<(PathBuf, u64)> = Vec::new();
        let result = (|| -> Result<()> {
            // One finished file: its .partial copy is renamed only once complete (as in store.py).
            let finish = |partial: &Path, target: &Path| -> Result<()> {
                // Opened for writing: on Windows, flushing a file opened read-only is "Access is denied".
                fs::OpenOptions::new().write(true).open(partial)?.sync_all()?;
                fs::rename(partial, target)?;
                Ok(())
            };
            let partial_of = |p: &Path| { let mut s = p.as_os_str().to_owned(); s.push(".partial"); PathBuf::from(s) };
            if standard {
                // One row per record: a file is a run of keys, written in batches.
                let all: Vec<u32> = keys.iter().collect();
                let per_file = opts.split_rows.map(|n| n as usize).unwrap_or(usize::MAX).max(1);
                let mut files: Vec<&[u32]> = all.chunks(per_file.min(all.len().max(1))).collect();
                if files.is_empty() {
                    files.push(&[]);
                }
                let mut done = 0u64;
                for (fi, file_keys) in files.iter().enumerate() {
                    let target = if opts.split_rows.is_some() { part_path(fi) } else { path.to_path_buf() };
                    let partial = partial_of(&target);
                    let mut out = fs::File::create(&partial)?;
                    written.push((target.clone(), 0));
                    let mut chunks: Vec<&[u32]> = file_keys.chunks(opts.batch.max(1)).collect();
                    if chunks.is_empty() {
                        chunks.push(&[]); // still write the header
                    }
                    for (i, chunk) in chunks.iter().enumerate() {
                        if stopped() {
                            return Err(StoreError::Cancelled);
                        }
                        let bm: RoaringBitmap = chunk.iter().copied().collect();
                        self.load_keys("sel", aud.entity.key(), &bm)?;
                        let range = chunk.first().zip(chunk.last()).map(|(a, b)| (*a, *b));
                        let sql = self.rows_sql_range(aud, columns, k, None, false, None, 0, range)?;
                        let h = if i == 0 { "true" } else { "false" };
                        self.con.execute_batch(&format!("COPY ({sql}) TO {} (HEADER {h}, DELIMITER ',')", sql_str(&tmp.display().to_string())))?;
                        out.write_all(&fs::read(&tmp)?)?;
                        done += chunk.len() as u64;
                        progress(done, records);
                    }
                    out.flush()?;
                    drop(out);
                    finish(&partial, &target)?;
                    written.last_mut().unwrap().1 = file_keys.len() as u64;
                }
            } else {
                self.load_keys("sel", aud.entity.key(), &keys)?;
                let mut part = 0usize;
                let mut done = 0u64;
                loop {
                    if stopped() {
                        return Err(StoreError::Cancelled);
                    }
                    let (target, sql) = match opts.split_rows {
                        None => (path.to_path_buf(), layout_sql.clone()),
                        Some(n) => (part_path(part), format!("{layout_sql} LIMIT {n} OFFSET {}", part as u64 * n)),
                    };
                    let partial = partial_of(&target);
                    let h = if header.is_some() { "false" } else { "true" };
                    let n_rows = self.con.execute(&format!("COPY ({sql}) TO {} (HEADER {h}, DELIMITER ',')", sql_str(&partial.display().to_string())), [])? as u64;
                    if let Some(hd) = &header {
                        let body = fs::read(&partial)?;
                        let mut f = fs::File::create(&partial)?;
                        f.write_all(format!("{}\n", hd.join(",")).as_bytes())?;
                        f.write_all(&body)?;
                    }
                    if n_rows == 0 && part > 0 {
                        let _ = fs::remove_file(&partial);
                        break;
                    }
                    written.push((target.clone(), 0));
                    finish(&partial, &target)?;
                    written.last_mut().unwrap().1 = n_rows;
                    done += n_rows;
                    progress(done, done);
                    part += 1;
                    match opts.split_rows {
                        Some(n) if n_rows == n => continue,
                        _ => break,
                    }
                }
            }
            Ok(())
        })();
        let _ = fs::remove_file(&tmp);
        // A query interrupted by a cancel fails with a database error: report the cancel.
        let result = match result {
            Err(StoreError::Db(_)) if stopped() => Err(StoreError::Cancelled),
            r => r,
        };
        if let Err(e) = result {
            for (p, _) in &written {
                let _ = fs::remove_file(p);
                let _ = fs::remove_file(partial_path(p));
            }
            return Err(e);
        }
        let rows: u64 = written.iter().map(|(_, n)| n).sum();
        let time = chrono_like_now();
        let names: Vec<String> = written.iter().map(|(p, _)| p.file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or_default()).collect();
        let mut sheet_path = None;
        if opts.data_sheet {
            let sheet = PathBuf::from(format!("{stem}-datasheet.txt"));
            let first = fs::read(&written[0].0)?;
            let cols_line = String::from_utf8_lossy(first.split(|b| *b == b'\n').next().unwrap_or_default()).to_string();
            let reach = self.reach_of(aud.entity, &keys)?;
            let files: Vec<(String, u64)> = names.iter().cloned().zip(written.iter().map(|(_, n)| *n)).collect();
            let text = self.data_sheet_text(aud, &opts.layout, k, records, reach, &files, &cols_line, &time)?;
            let mut f = fs::File::create(&sheet)?;
            f.write_all(text.as_bytes())?;
            f.sync_all()?;
            sheet_path = Some(sheet);
        }
        let mut rec = serde_json::json!({
            "time": time, "audience": aud.describe()?, "entity": aud.entity.as_str(),
            "expr": aud.expr, "employer_expr": aud.employer_expr, "rows": rows,
            "file": names[0], "columns": columns,
            "seconds": (t0.elapsed().as_secs_f64() * 100.0).round() / 100.0,
            "layout": opts.layout, "records": records, "files": names,
        });
        if let Some(sp) = &sheet_path {
            rec["data_sheet"] = Value::String(sp.file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or_default());
        }
        let logs = self.root.join("logs");
        fs::create_dir_all(&logs)?;
        let mut f = fs::OpenOptions::new().create(true).append(true).open(logs.join("exports.log"))?;
        writeln!(f, "{rec}")?;
        Ok(ExportOutcome { rows, records, paths: written.into_iter().map(|(p, _)| p).collect(), data_sheet: sheet_path })
    }

    /// Python `data_sheet_text`: what an export holds and how to handle it (same text).
    #[allow(clippy::too_many_arguments)]
    pub fn data_sheet_text(&self, aud: &Audience, layout: &str, k: usize, records: u64, reach: Option<Reach>, files: &[(String, u64)], columns: &str, when: &str) -> Result<String> {
        let spec = &layouts()["layouts"][layout];
        let what = if aud.entity == Entity::Person { "people" } else { "businesses" };
        let mut lines: Vec<String> = vec![
            "AUDIENCE DATA SHEET".into(), String::new(),
            format!("Audience: {}", aud.describe()?),
            format!("Exported: {when}"),
            format!("Format: {}. {}", spec["label"].as_str().unwrap_or_default(), spec["summary"].as_str().unwrap_or_default().replace("{k}", &k.to_string())),
            format!("Records in the audience: {records} {what} (opt-outs already left out)"),
        ];
        if let Some(r) = reach {
            lines.push(format!("With an email: {}. With a phone: {}.", r.email, r.phone));
        }
        let total: u64 = files.iter().map(|(_, n)| n).sum();
        lines.push(format!("Rows written: {total} in {} file{}", files.len(), if files.len() != 1 { "s" } else { "" }));
        lines.extend(files.iter().map(|(name, n)| format!("  {name}: {n} rows")));
        lines.push(format!("Columns: {columns}"));
        let meta_str = |key: &str| self.meta.get(key).and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or("unknown").to_string();
        lines.push(format!("Data: snapshot {}, drive built {}", meta_str("snapshot_id"), meta_str("build_date")));
        let notes: Vec<&str> = spec["notes"].as_array().map(|a| a.iter().filter_map(|v| v.as_str()).collect()).unwrap_or_default();
        if !notes.is_empty() {
            lines.push(String::new());
            lines.push("About this format:".into());
            lines.extend(notes.iter().map(|n| format!("- {n}")));
        }
        let limits: Vec<&str> = self.meta.get("known_limits").and_then(|v| v.as_array()).map(|a| a.iter().filter_map(|v| v.as_str()).collect()).unwrap_or_default();
        if !limits.is_empty() {
            lines.push(String::new());
            lines.push("Known limits of the data:".into());
            lines.extend(limits.iter().map(|x| format!("- {x}")));
        }
        lines.extend([
            String::new(), "Handling:".into(),
            "- This file holds personal data. Keep it on encrypted storage, share it only with people allowed to use it, and delete it when the job is done.".into(),
            "- Anyone who asks to opt out must be added to the opt-out list in the app, so later exports leave them out.".into(),
            String::new(),
        ]);
        Ok(lines.join("\n"))
    }

    fn has_table(&self, name: &str) -> Result<bool> {
        let n: i64 = self.con.query_row(
            "SELECT count(*) FROM duckdb_tables() WHERE database_name = 'aud' AND table_name = ?",
            params![name],
            |r| r.get(0),
        )?;
        Ok(n > 0)
    }

    fn breakdown_bitmaps(&mut self) -> Result<&HashMap<(Entity, String), Vec<(String, RoaringBitmap)>>> {
        if self.breakdowns.is_none() {
            let mut map: HashMap<(Entity, String), Vec<(String, RoaringBitmap)>> = HashMap::new();
            if self.has_table("breakdown_bitmaps")? {
                let mut st = self.con.prepare("SELECT entity, dimension, value, bitmap FROM aud.breakdown_bitmaps ORDER BY entity, dimension, value")?;
                let rows: Vec<(String, String, String, Vec<u8>)> =
                    st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?.collect::<std::result::Result<_, _>>()?;
                for (e, d, v, blob) in rows {
                    map.entry((Entity::parse(&e)?, d)).or_default().push((v, RoaringBitmap::deserialize_from(&blob[..])?));
                }
            }
            self.breakdowns = Some(map);
        }
        Ok(self.breakdowns.as_ref().unwrap())
    }

    fn sample_bitmaps(&mut self, e: Entity) -> Result<&HashMap<i32, RoaringBitmap>> {
        if !self.samples.contains_key(&e) {
            let mut map = HashMap::new();
            if self.has_table("sample_bitmaps")? {
                let mut st = self.con.prepare("SELECT trait_id, bitmap FROM aud.sample_bitmaps WHERE entity = ?")?;
                let rows: Vec<(i32, Vec<u8>)> = st.query_map(params![e.as_str()], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<std::result::Result<_, _>>()?;
                for (id, blob) in rows {
                    map.insert(id, RoaringBitmap::deserialize_from(&blob[..])?);
                }
            }
            self.samples.insert(e, map);
        }
        Ok(&self.samples[&e])
    }

    /// Python `insight`: breakdowns and a trait profile of the audience against everyone.
    /// docs/app-api.md `trait_categories`: every category but geography, with counts.
    pub fn trait_categories(&self, e: Entity) -> Vec<crate::search::Category> {
        self.traits[&e].categories()
    }

    /// docs/app-api.md `browse_traits`: one category's traits, filtered, a page at a time.
    /// Same JSON as Python `AudienceStore.browse_traits`.
    pub fn browse_traits(&self, e: Entity, domain: &str, name: Option<&str>, filter: &str, sort: &str,
                         offset: usize, limit: usize) -> Result<Value> {
        let (total, items) = self.traits[&e].browse(domain, name, filter, sort, offset, limit).map_err(StoreError::Invalid)?;
        Ok(serde_json::json!({
            "total": total,
            "items": items.iter().map(|t| serde_json::json!({
                "code": t.code, "label": t.label, "domain": t.domain, "name": t.name,
                "size": t.size, "availability_note": t.availability_note,
            })).collect::<Vec<_>>(),
        }))
    }

    pub fn insight(&mut self, aud: &Audience) -> Result<Value> {
        self.insight_top(aud, 20, 10)
    }

    pub fn insight_top(&mut self, aud: &Audience, standouts: usize, common: usize) -> Result<Value> {
        let e = aud.entity;
        let keys = self.resolve(aud)?;
        let n = keys.len();
        let total = self.counts[&e] as u64;
        let mut breakdowns = Vec::new();
        for (dim, label, order) in insight_dimensions(e) {
            let mut vals: Vec<(String, u64, u64)> = Vec::new();
            if *dim == "state" {
                let states: Vec<(String, String, u64)> = self.traits[&e].traits.iter()
                    .filter(|t| t.domain == "geo" && t.name == "state")
                    .map(|t| (t.value.clone(), t.code.clone(), t.size as u64)).collect();
                for (v, code, size) in states {
                    let bm = self.bitmap(e, &code)?;
                    vals.push((v, keys.intersection_len(&bm), size));
                }
                let (sc, sb): (u64, u64) = vals.iter().fold((0, 0), |a, v| (a.0 + v.1, a.1 + v.2));
                if n > sc {
                    vals.push(("Unknown".into(), n - sc, total.saturating_sub(sb)));
                }
            } else {
                let bms = self.breakdown_bitmaps()?;
                let Some(list) = bms.get(&(e, dim.to_string())) else { continue };
                vals = list.iter().map(|(v, bm)| (v.clone(), keys.intersection_len(bm), bm.len())).collect();
            }
            let values: Vec<Value> = order_values(vals, order).into_iter()
                .map(|(v, c, b)| serde_json::json!({"value": v, "count": c, "everyone": b})).collect();
            breakdowns.push(serde_json::json!({"dimension": dim, "label": label, "values": values}));
        }
        // Trait profile, on the build's sample when there is one (meta profile_sample).
        let mut rate = self.meta.get("profile_sample").and_then(|p| p.get(e.as_str())).and_then(Value::as_u64).unwrap_or(1).max(1);
        if rate > 1 && self.sample_bitmaps(e)?.is_empty() {
            rate = 1;
        }
        let (a, base_total) = if rate > 1 {
            let mut sample = RoaringBitmap::new();
            let mut k = 0u64;
            while k < total {
                sample.insert(k as u32);
                k += rate;
            }
            let bt = sample.len();
            (&keys & &sample, bt)
        } else {
            (keys.clone(), total)
        };
        let na = a.len();
        let defined: BTreeSet<String> = match &aud.expr {
            Some(x) => refs(&parse(x)?),
            None => BTreeSet::new(),
        };
        let excluded: HashSet<String> = self.meta.get("profile_excluded_traits").and_then(|p| p.get(e.as_str()))
            .and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect()).unwrap_or_default();
        let min_count = PROFILE_MIN_COUNT.max(na / 50);
        let too_small = na < PROFILE_MIN_AUDIENCE;
        let mut st_items: Vec<Value> = Vec::new();
        let mut co_items: Vec<Value> = Vec::new();
        if !too_small {
            let candidates: Vec<(String, String, String, i32)> = self.traits[&e].traits.iter()
                .filter(|t| t.domain != "geo" && t.size > 0 && !excluded.contains(&t.code))
                .map(|t| (t.code.clone(), t.label.clone(), t.domain.clone(), t.trait_id)).collect();
            let mut cands: Vec<(String, String, String, u64, u64)> = Vec::new();
            for (code, label, domain, id) in candidates {
                let bm = if rate > 1 {
                    self.sample_bitmaps(e)?.get(&id).cloned().unwrap_or_default()
                } else {
                    self.bitmap(e, &code)?
                };
                let b = bm.len();
                if b == 0 || b >= base_total {
                    continue;
                }
                let c = a.intersection_len(&bm);
                if c >= min_count {
                    cands.push((code, label, domain, c, b));
                }
            }
            let item = |x: &(String, String, String, u64, u64)| serde_json::json!({
                "code": x.0, "label": x.1, "domain": x.2, "count": x.3, "everyone": x.4, "in_definition": defined.contains(&x.0)});
            // (traits of the audience's own definition over-index by construction)
            let mut over: Vec<&(String, String, String, u64, u64)> = cands.iter()
                .filter(|x| (x.3 as u128) * (base_total as u128) > (na as u128) * (x.4 as u128) && !defined.contains(&x.0)).collect();
            over.sort_by(|p, q| {
                // c_q / b_q vs c_p / b_p, exactly
                ((q.3 as u128) * (p.4 as u128)).cmp(&((p.3 as u128) * (q.4 as u128)))
                    .then(q.3.cmp(&p.3)).then(p.0.cmp(&q.0))
            });
            st_items = over.iter().take(standouts).map(|x| item(x)).collect();
            let mut all: Vec<&(String, String, String, u64, u64)> = cands.iter().collect();
            all.sort_by(|p, q| q.3.cmp(&p.3).then(p.0.cmp(&q.0)));
            co_items = all.iter().take(common).map(|x| item(x)).collect();
        }
        Ok(serde_json::json!({
            "entity": e.as_str(), "count": n, "everyone": total, "breakdowns": breakdowns,
            "profile": {"sample_every": rate, "audience": na, "everyone": base_total, "min_count": min_count,
                        "too_small": too_small, "standouts": st_items, "common": co_items},
        }))
    }

    /// Python `insight_csv`: the insight as a CSV sheet (aggregates only), same bytes.
    pub fn insight_csv(&mut self, aud: &Audience, path: &Path) -> Result<u64> {
        use std::io::Write;
        let r = self.insight(aud)?;
        let mut lines: Vec<Vec<String>> = vec![["section", "value", "audience", "audience_pct", "everyone", "everyone_pct", "index"].iter().map(|s| s.to_string()).collect()];
        let u = |v: &Value| v.as_u64().unwrap_or(0);
        let (count, everyone) = (u(&r["count"]), u(&r["everyone"]));
        for b in r["breakdowns"].as_array().unwrap() {
            for v in b["values"].as_array().unwrap() {
                let (c, e) = (u(&v["count"]), u(&v["everyone"]));
                lines.push(vec![b["label"].as_str().unwrap().into(), v["value"].as_str().unwrap().into(), c.to_string(), pct(c, count),
                                e.to_string(), pct(e, everyone), index_of(c, count, e, everyone)]);
            }
        }
        let p = &r["profile"];
        let (pa, pe) = (u(&p["audience"]), u(&p["everyone"]));
        for (name, key) in [("Stands out", "standouts"), ("Most common", "common")] {
            for t in p[key].as_array().unwrap() {
                let (c, e) = (u(&t["count"]), u(&t["everyone"]));
                lines.push(vec![name.into(), t["label"].as_str().unwrap().into(), c.to_string(), pct(c, pa),
                                e.to_string(), pct(e, pe), index_of(c, pa, e, pe)]);
            }
        }
        let text: String = lines.iter().map(|row| row.iter().map(|x| csv_field(x)).collect::<Vec<_>>().join(",") + "\n").collect();
        let partial = partial_path(path);
        let mut f = fs::File::create(&partial)?;
        f.write_all(text.as_bytes())?;
        f.sync_all()?;
        drop(f);
        fs::rename(&partial, path)?;
        Ok(lines.len() as u64 - 1)
    }

    /// Places for the location picker, largest first; `parent` = state code (see Python).
    pub fn list_places(&self, e: Entity, level: &str, parent: Option<&str>) -> Result<Vec<Trait>> {
        if !PLACE_LEVELS.contains(&level) {
            return Err(StoreError::Invalid(format!("level must be one of {PLACE_LEVELS:?}")));
        }
        let idx = &self.traits[&e];
        let mut out: Vec<Trait> = match parent {
            None => idx.traits.iter().filter(|t| t.domain == "geo" && t.name == level).cloned().collect(),
            Some(st) => {
                let table = if e == Entity::Person { "aud.people" } else { "aud.businesses" };
                let mut q = self.con.prepare(&format!("SELECT DISTINCT {level} FROM {table} WHERE state = ? AND {level} IS NOT NULL"))?;
                let vals: Vec<String> = q.query_map(params![st], |r| r.get(0))?.filter_map(|r| r.ok()).collect();
                vals.iter().filter_map(|v| idx.get(&format!("geo.{level}={v}")).cloned()).collect()
            }
        };
        out.sort_by(|a, b| b.size.cmp(&a.size).then(a.code.cmp(&b.code)));
        Ok(out)
    }

    /// Same scheme as EncryptedList in store.py: write X.new and force it to disk, keep the
    /// previous file as X.bak, then put X.new in place. A drive pulled at any moment leaves
    /// a readable copy.
    fn save_list<T: Serialize>(&self, file: &str, items: &T) -> Result<()> {
        use std::io::Write;
        let blob = encrypt_blob(&self.optout_key, &serde_json::to_vec(items).unwrap(), random_nonce());
        let data = self.root.join("data");
        let (path, tmp, bak) = (data.join(file), data.join(format!("{file}.new")), data.join(format!("{file}.bak")));
        let mut f = fs::File::create(&tmp)?;
        f.write_all(&blob)?;
        f.sync_all()?;
        drop(f);
        if path.exists() {
            fs::rename(&path, &bak)?;
        }
        fs::rename(tmp, path)?;
        Ok(())
    }

    /// Load X, else X.new, else X.bak (AES-GCM rejects a partial file). Returns the items and
    /// the name of the copy used, if not X. Err(Damaged) if files exist but none reads.
    fn load_list<T: serde::de::DeserializeOwned>(&self, file: &str) -> Result<(Vec<T>, Option<String>)> {
        let data = self.root.join("data");
        let names = [file.to_string(), format!("{file}.new"), format!("{file}.bak")];
        let mut present = false;
        for (i, n) in names.iter().enumerate() {
            let p = data.join(n);
            if !p.exists() {
                continue;
            }
            present = true;
            let Ok(bytes) = fs::read(&p) else { continue };
            let Ok(plain) = decrypt_blob(&self.optout_key, &bytes) else { continue };
            let Ok(items) = serde_json::from_slice::<Vec<T>>(&plain) else { continue };
            return Ok((items, if i == 0 { None } else { Some(n.clone()) }));
        }
        if present {
            return Err(StoreError::Damaged(file.to_string()));
        }
        Ok((Vec::new(), None))
    }

    pub fn saved_put(&mut self, name: &str, aud: &Audience) -> Result<()> {
        if name.trim().is_empty() {
            return Err(StoreError::Invalid("A saved audience needs a name".into()));
        }
        aud.describe()?;
        // Saving a view again keeps its note, folder and column layout.
        let old = self.saved.iter().find(|s| s.name == name).cloned();
        self.saved.retain(|s| s.name != name);
        self.saved.push(SavedAudience {
            name: name.into(), entity: aud.entity, expr: aud.expr.clone(),
            employer_expr: aud.employer_expr.clone(), saved_at: chrono_like_now(),
            note: old.as_ref().and_then(|o| o.note.clone()),
            folder: old.as_ref().and_then(|o| o.folder.clone()),
            layout: old.and_then(|o| o.layout),
        });
        self.save_list("saved.enc", &self.saved)
    }

    /// Set a saved view's note, folder and column layout (None or blank clears each).
    pub fn saved_meta(&mut self, name: &str, note: Option<&str>, folder: Option<&str>, layout: Option<&Value>) -> Result<()> {
        let note = note.unwrap_or("").trim().to_string();
        let folder = folder.unwrap_or("").split_whitespace().collect::<Vec<_>>().join(" ");
        if note.chars().count() > 1000 {
            return Err(StoreError::Invalid("Keep the note under 1,000 characters".into()));
        }
        if folder.chars().count() > 60 {
            return Err(StoreError::Invalid("Keep the folder name under 60 characters".into()));
        }
        let layout = check_layout(layout)?;
        let Some(i) = self.saved.iter().position(|s| s.name == name) else {
            return Err(StoreError::Invalid(format!("No saved view named {name}")));
        };
        let old = self.saved[i].clone();
        let e = &mut self.saved[i];
        e.note = (!note.is_empty()).then_some(note);
        e.folder = (!folder.is_empty()).then_some(folder);
        e.layout = layout;
        if let Err(err) = self.save_list("saved.enc", &self.saved) {
            self.saved[i] = old;
            return Err(err);
        }
        Ok(())
    }

    pub fn preset_list(&self) -> Vec<ExportPreset> {
        let mut v = self.presets.clone();
        v.sort_by_key(|p| p.name.to_lowercase());
        v
    }

    /// Keep the export dialog's choices under a name (port of Python `preset_put`).
    pub fn preset_put(&mut self, name: &str, entity: Entity, settings: &Value) -> Result<()> {
        let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
        if name.is_empty() {
            return Err(StoreError::Invalid("A preset needs a name".into()));
        }
        if name.chars().count() > 80 {
            return Err(StoreError::Invalid("Keep the preset name under 80 characters".into()));
        }
        if !settings.is_object() {
            return Err(StoreError::Invalid("Preset settings must be an object".into()));
        }
        if serde_json::to_string(settings).unwrap_or_default().chars().count() > 8000 {
            return Err(StoreError::Invalid("Preset settings are too large".into()));
        }
        self.presets.retain(|p| p.name != name);
        self.presets.push(ExportPreset { name, entity, settings: settings.clone(), saved_at: chrono_like_now() });
        self.save_list("presets.enc", &self.presets)
    }

    pub fn preset_delete(&mut self, name: &str) -> Result<bool> {
        let before = self.presets.len();
        self.presets.retain(|p| p.name != name);
        self.save_list("presets.enc", &self.presets)?;
        Ok(self.presets.len() < before)
    }

    /// Append one line to logs/optouts.log (identifiers masked, never in full).
    fn optout_log_write(&self, mut rec: Value) -> Result<()> {
        use std::io::Write;
        if let Some(m) = rec.as_object_mut() {
            m.insert("time".into(), Value::String(chrono_like_now()));
        }
        let logs = self.root.join("logs");
        fs::create_dir_all(&logs)?;
        let mut f = fs::OpenOptions::new().create(true).append(true).open(logs.join("optouts.log"))?;
        writeln!(f, "{rec}")?;
        Ok(())
    }

    pub fn saved_delete(&mut self, name: &str) -> Result<bool> {
        let before = self.saved.len();
        self.saved.retain(|s| s.name != name);
        self.save_list("saved.enc", &self.saved)?;
        Ok(self.saved.len() < before)
    }

    pub fn saved_list(&self) -> Vec<SavedAudience> {
        let mut v = self.saved.clone();
        v.sort_by_key(|s| s.name.to_lowercase());
        v
    }

    /// Opt out every record with this email or phone; logged to logs/optouts.log, masked.
    pub fn optout(&mut self, kind: &str, value: &str, e: Entity) -> Result<usize> {
        let (n, v) = self.optout_inner(kind, value, e)?;
        let masked = if kind == "email" { mask_email(&v) } else { mask_phone(&v) };
        self.optout_log_write(serde_json::json!({
            "action": "added", "entity": e.as_str(), "kind": kind, "value_masked": masked, "records": n,
        }))?;
        Ok(n)
    }

    /// Returns (records matched, the identifier as stored).
    fn optout_inner(&mut self, kind: &str, value: &str, e: Entity) -> Result<(usize, String)> {
        let v = match kind {
            "email" => value.trim().to_lowercase(),
            "phone" => {
                let d: String = value.chars().filter(|c| c.is_ascii_digit()).collect();
                d[d.len().saturating_sub(10)..].to_string()
            }
            _ => return Err(StoreError::Invalid("kind must be 'email' or 'phone'".into())),
        };
        let table = if e == Entity::Person { "aud.contacts" } else { "aud.business_contacts" };
        let mut st = self.con.prepare(&format!("SELECT DISTINCT {} FROM {table} WHERE kind = ? AND value = ?", e.key()))?;
        let keys: Vec<u32> = st.query_map(params![kind, v], |r| r.get(0))?.filter_map(|r| r.ok()).collect();
        let now = chrono_like_now();
        for k in &keys {
            // One entry per (request, record), as in Python: taking back one request keeps the others.
            if !self.optouts.iter().any(|o| o.entity == e.as_str() && o.key == *k as i64 && o.kind == kind && o.value == v) {
                self.optouts.push(OptOutEntry { entity: e.as_str().into(), key: *k as i64, kind: kind.into(), value: v.clone(), added_at: now.clone(), name_parts: None });
            }
        }
        if keys.is_empty() {
            self.optouts.push(OptOutEntry { entity: e.as_str().into(), key: -1, kind: kind.into(), value: v.clone(), added_at: now, name_parts: None });
        }
        self.save_list("optouts.enc", &self.optouts)?;
        Ok((keys.len(), v))
    }

    /// Opt out every person with this first name, last name and ZIP (case-insensitive).
    /// A request with no match today is kept on file. Port of `optout_person_by_name`.
    pub fn optout_person_by_name(&mut self, first_name: &str, last_name: &str, zip5: &str) -> Result<usize> {
        let (first, last) = (first_name.trim(), last_name.trim());
        let z = zip5.trim();
        let zip = format!("{z:0>5}");
        if first.is_empty() || last.is_empty() || zip.len() != 5 || !zip.chars().all(|c| c.is_ascii_digit()) {
            return Err(StoreError::Invalid("A name opt-out needs a first name, a last name and a 5-digit ZIP".into()));
        }
        let mut st = self.con.prepare(
            "SELECT person_key FROM aud.people WHERE lower(first_name) = lower(?) AND lower(last_name) = lower(?) AND zip5 = ? ORDER BY person_key",
        )?;
        let keys: Vec<u32> = st.query_map(params![first, last, zip], |r| r.get(0))?.filter_map(|r| r.ok()).collect();
        let now = chrono_like_now();
        let value = format!("{first} {last} {zip}");
        let parts = Some(vec![first.to_string(), last.to_string(), zip.clone()]);
        for k in &keys {
            if !self.optouts.iter().any(|o| o.entity == "person" && o.key == *k as i64 && o.kind == "name" && o.value == value) {
                self.optouts.push(OptOutEntry { entity: "person".into(), key: *k as i64, kind: "name".into(), value: value.clone(), added_at: now.clone(), name_parts: parts.clone() });
            }
        }
        if keys.is_empty() {
            self.optouts.push(OptOutEntry { entity: "person".into(), key: -1, kind: "name".into(), value, added_at: now, name_parts: parts });
        }
        self.save_list("optouts.enc", &self.optouts)?;
        self.optout_log_write(serde_json::json!({
            "action": "added", "entity": "person", "kind": "name", "value_masked": "(name)", "records": keys.len(),
        }))?;
        Ok(keys.len())
    }

    /// Take back an opt-out request added by mistake (port of Python `optout_remove`).
    /// `index` and `added_at` name the entry as the list shows it, so a list that changed
    /// meanwhile is refused. Every entry of the same request goes; the removal is logged to
    /// logs/optouts.log with the identifier masked. Returns the records back in counts.
    pub fn optout_remove(&mut self, index: usize, added_at: &str, reason: &str) -> Result<usize> {
        let reason = reason.trim();
        if reason.is_empty() {
            return Err(StoreError::Invalid("Say why the opt-out is being removed".into()));
        }
        if reason.chars().count() > 500 {
            return Err(StoreError::Invalid("Keep the reason under 500 characters".into()));
        }
        let Some(e) = self.optouts.get(index).filter(|e| e.added_at == added_at).cloned() else {
            return Err(StoreError::Invalid("The opt-out list has changed: reload it and try again".into()));
        };
        let same = |x: &OptOutEntry| x.entity == e.entity && x.kind == e.kind && x.value == e.value;
        let records = self.optouts.iter().filter(|x| same(x) && x.key >= 0).count();
        let kept: Vec<OptOutEntry> = self.optouts.iter().filter(|x| !same(x)).cloned().collect();
        let old = std::mem::replace(&mut self.optouts, kept);
        if let Err(err) = self.save_list("optouts.enc", &self.optouts) {
            self.optouts = old;
            return Err(err);
        }
        let masked = match e.kind.as_str() { "email" => mask_email(&e.value), "phone" => mask_phone(&e.value), _ => "(name)".into() };
        self.optout_log_write(serde_json::json!({
            "action": "removed", "entity": e.entity, "kind": e.kind,
            "value_masked": masked, "added_at": e.added_at, "records": records, "reason": reason,
        }))?;
        Ok(records)
    }

    /// Import a CSV with a header row and columns `kind,value` (kind = email or phone).
    /// Returns (records matched, rows read). Every row is checked before any is applied.
    pub fn optout_import_csv(&mut self, path: &Path, e: Entity) -> Result<(usize, usize)> {
        if !path.is_file() {
            return Err(StoreError::Invalid(format!("No file at {}", path.display())));
        }
        let mut st = self.con.prepare(&format!(
            "SELECT * FROM read_csv({}, header=true, all_varchar=true)",
            sql_str(&path.display().to_string())
        ))?;
        let mut rows_q = st.query([])?;
        let names: Vec<String> = rows_q.as_ref().map(|s| s.column_names()).unwrap_or_default()
            .into_iter().map(|n| n.trim().to_lowercase()).collect();
        let (Some(ki), Some(vi)) = (names.iter().position(|n| n == "kind"), names.iter().position(|n| n == "value")) else {
            return Err(StoreError::Invalid("The CSV needs a header row with the columns kind,value".into()));
        };
        let mut rows: Vec<(String, String)> = Vec::new();
        while let Some(r) = rows_q.next()? {
            let k: Option<String> = r.get(ki)?;
            let v: Option<String> = r.get(vi)?;
            rows.push((k.unwrap_or_default().trim().to_lowercase(), v.unwrap_or_default()));
        }
        drop(rows_q);
        drop(st);
        let bad: Vec<usize> = rows.iter().enumerate()
            .filter(|(_, (k, v))| !(k == "email" || k == "phone") || v.trim().is_empty())
            .map(|(i, _)| i + 2).take(10).collect();
        if !bad.is_empty() {
            return Err(StoreError::Invalid(format!("Rows with a kind other than email or phone, or no value: line(s) {bad:?}")));
        }
        let mut matched = 0;
        for (k, v) in &rows {
            matched += self.optout_inner(k, v, e)?.0;
        }
        let file = path.file_name().map(|f| f.to_string_lossy().into_owned()).unwrap_or_default();
        self.optout_log_write(serde_json::json!({
            "action": "imported", "entity": e.as_str(), "kind": "csv", "value_masked": file,
            "records": matched, "rows": rows.len(),
        }))?;
        Ok((matched, rows.len()))
    }

    /// Entries of logs/exports.log, newest first.
    pub fn export_log(&self, limit: usize) -> Result<Vec<Value>> {
        self.read_log("exports.log", limit)
    }

    /// Entries of logs/optouts.log (opt-outs added, imported and removed), newest first.
    pub fn optout_log(&self, limit: usize) -> Result<Vec<Value>> {
        self.read_log("optouts.log", limit)
    }

    fn read_log(&self, name: &str, limit: usize) -> Result<Vec<Value>> {
        let path = self.root.join("logs").join(name);
        if !path.exists() {
            return Ok(Vec::new());
        }
        let text = fs::read_to_string(path)?;
        Ok(text.lines().rev().filter_map(|l| serde_json::from_str::<Value>(l.trim()).ok()).take(limit).collect())
    }
}

/// `jane.doe@example.com` -> `ja****e@e****.com` (same as Python `mask_email`).
pub fn mask_email(v: &str) -> String {
    let Some((user, dom)) = v.split_once('@') else { return v.to_string() };
    let (host, tld) = dom.rsplit_once('.').unwrap_or(("", dom));
    let first2: String = user.chars().take(2).collect();
    let last1: String = user.chars().last().map(String::from).unwrap_or_default();
    let h1: String = host.chars().take(1).collect();
    format!("{first2}****{last1}@{h1}****.{tld}")
}

/// `2165551234` -> `(***) ***-1234`.
pub fn mask_phone(v: &str) -> String {
    if v.chars().count() < 4 {
        return v.to_string();
    }
    let last4: String = v.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect();
    format!("(***) ***-{last4}")
}

/// UTC timestamp like `2026-12-14T03:15:02Z`, without pulling in a date crate.
fn chrono_like_now() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    iso_utc(secs)
}

/// Seconds since 1970 -> `YYYY-MM-DDTHH:MM:SSZ` (Howard Hinnant's civil-from-days).
pub fn iso_utc(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

/// Prints elapsed time on drop when AUD_PROFILE is set (development aid).
struct Prof(String, std::time::Instant);
impl Prof {
    fn new(label: String) -> Self {
        Prof(label, std::time::Instant::now())
    }
}
impl Drop for Prof {
    fn drop(&mut self) {
        if std::env::var_os("AUD_PROFILE").is_some() {
            eprintln!("[prof] {:>8.3}s  {}", self.1.elapsed().as_secs_f64(), self.0);
        }
    }
}
