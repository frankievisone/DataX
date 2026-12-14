//! Open the drive, resolve audiences, preview, export, opt-outs.
//! Port of `engine/audience_engine/store.py`. Results must match the Python engine and
//! the answer key in tests/golden/answers.json.

use crate::crypto::{decrypt_blob, derive_keys, encrypt_blob, random_nonce, KeyInfo};
use crate::query::{evaluate, parse, refs, to_text, ExpressionError, Node};
use duckdb::types::Value as DValue;
use duckdb::{params, Connection};
use roaring::RoaringBitmap;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashMap;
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

#[derive(Debug, Clone, Serialize)]
pub struct Trait {
    pub trait_id: i32,
    pub code: String,
    pub domain: String,
    pub label: String,
    pub description: String,
    pub availability_note: Option<String>,
    pub size: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OptOutEntry {
    pub entity: String,
    pub key: i64,
    pub kind: String,
    pub value: String,
    pub added_at: String,
}

pub struct Store {
    con: Connection,
    root: PathBuf,
    pub low_memory: bool,
    pub meta: Map<String, Value>,
    counts: HashMap<Entity, u32>,
    traits: HashMap<Entity, HashMap<String, Trait>>,
    cache: HashMap<(Entity, i32), RoaringBitmap>,
    cache_bytes: usize,
    cache_budget: usize,
    optout_key: [u8; 32],
    pub optouts: Vec<OptOutEntry>,
}

/// Total physical RAM, best effort (falls back to 16 GB).
pub fn total_ram_bytes() -> u64 {
    #[cfg(target_os = "linux")]
    {
        if let Ok(s) = fs::read_to_string("/proc/meminfo") {
            if let Some(kb) = s.lines().find(|l| l.starts_with("MemTotal")).and_then(|l| {
                l.split_whitespace().nth(1).and_then(|v| v.parse::<u64>().ok())
            }) {
                return kb * 1024;
            }
        }
    }
    // TODO(phase 5): sysctl hw.memsize on macOS, GlobalMemoryStatusEx on Windows.
    16 << 30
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
        let keys = derive_keys(passphrase, &info).map_err(StoreError::Crypto)?;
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
            cache: HashMap::new(),
            cache_bytes: 0,
            cache_budget: (ram as f64 * if low { 0.05 } else { 0.25 }) as usize,
            optout_key: keys.optout_key,
            optouts: Vec::new(),
        };
        for e in [Entity::Person, Entity::Business] {
            let t = store.load_traits(e)?;
            store.traits.insert(e, t);
        }
        let opt = store.root.join("data").join("optouts.enc");
        if opt.exists() {
            let plain = decrypt_blob(&store.optout_key, &fs::read(opt)?).map_err(StoreError::Crypto)?;
            store.optouts = serde_json::from_slice(&plain).map_err(|e| StoreError::Invalid(e.to_string()))?;
        }
        Ok(store)
    }

    fn load_traits(&self, e: Entity) -> Result<HashMap<String, Trait>> {
        let mut st = self.con.prepare(&format!(
            "SELECT trait_id, trait_code, domain, label, description, availability_note, size FROM {}",
            e.trait_table()
        ))?;
        let rows = st.query_map([], |r| {
            Ok(Trait {
                trait_id: r.get(0)?,
                code: r.get(1)?,
                domain: r.get(2)?,
                label: r.get(3)?,
                description: r.get(4)?,
                availability_note: r.get(5)?,
                size: r.get(6)?,
            })
        })?;
        let mut m = HashMap::new();
        for t in rows {
            let t = t?;
            m.insert(t.code.clone(), t);
        }
        Ok(m)
    }

    pub fn traits(&self, e: Entity) -> impl Iterator<Item = &Trait> {
        self.traits[&e].values()
    }

    pub fn trait_by_code(&self, e: Entity, code: &str) -> Result<&Trait> {
        self.traits[&e].get(code).ok_or_else(|| StoreError::UnknownTrait(code.to_string()))
    }

    pub fn bitmap(&mut self, e: Entity, code: &str) -> Result<RoaringBitmap> {
        let id = self.trait_by_code(e, code)?.trait_id;
        if let Some(b) = self.cache.get(&(e, id)) {
            return Ok(b.clone());
        }
        let blob: Option<Vec<u8>> = self
            .con
            .query_row(&format!("SELECT bitmap FROM {} WHERE trait_id = ?", e.bitmap_table()), params![id], |r| r.get(0))
            .ok();
        let bm = match &blob {
            Some(b) => RoaringBitmap::deserialize_from(&b[..])?,
            None => RoaringBitmap::new(),
        };
        let size = blob.map(|b| b.len()).unwrap_or(0);
        if self.cache_bytes + size > self.cache_budget {
            self.cache.clear();
            self.cache_bytes = 0;
        }
        self.cache_bytes += size;
        self.cache.insert((e, id), bm.clone());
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

    /// Same SQL as Python's `_rows_sql` (default columns, contacts as email_1.., phone_1..).
    fn rows_sql(&self, aud: &Audience, k: usize, sort: Option<&str>, desc: bool, limit: Option<usize>, offset: usize) -> Result<String> {
        let person = aud.entity == Entity::Person;
        let (base, key, contacts, cols) = if person {
            ("aud.people", "person_key", "aud.contacts", PERSON_COLUMNS)
        } else {
            ("aud.businesses", "business_key", "aud.business_contacts", BUSINESS_COLUMNS)
        };
        if let Some(s) = sort {
            if !cols.contains(&s) {
                return Err(StoreError::Invalid(format!("Cannot sort by {s}")));
            }
        }
        let mut select: Vec<String> = cols.iter().map(|c| format!("b.{c}")).collect();
        select.extend((1..=k).map(|i| format!("em.v[{i}] AS email_{i}")));
        select.extend((1..=k).map(|i| format!("ph.v[{i}] AS phone_{i}")));
        let mut joins = format!(
            "LEFT JOIN (SELECT c.{key}, list(c.value ORDER BY c.rank) AS v FROM {contacts} c JOIN sel USING ({key}) WHERE c.kind = 'email' GROUP BY 1) em USING ({key}) \
             LEFT JOIN (SELECT c.{key}, list(c.value ORDER BY c.rank) AS v FROM {contacts} c JOIN sel USING ({key}) WHERE c.kind = 'phone' GROUP BY 1) ph USING ({key}) "
        );
        if person && aud.employer_expr.is_some() {
            select.push("emp.employer".into());
            joins.push_str(
                "LEFT JOIN (SELECT e.person_key, min(bz.name) AS employer FROM aud.employment e JOIN sel USING (person_key) \
                 JOIN sel_emp USING (business_key) JOIN aud.businesses bz USING (business_key) GROUP BY 1) emp USING (person_key) ",
            );
        }
        let order = match sort {
            Some(s) => format!("b.{s} {} NULLS LAST, b.{key}", if desc { "DESC" } else { "ASC" }),
            None => format!("b.{key}"),
        };
        let lim = limit.map(|l| format!("LIMIT {l} OFFSET {offset}")).unwrap_or_default();
        Ok(format!("SELECT {} FROM {base} b JOIN sel USING ({key}) {joins} ORDER BY {order} {lim}", select.join(", ")))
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
        let mut keys = self.resolve(aud)?;
        let mut off = offset;
        if sort.is_none() {
            keys = keys.iter().skip(offset).take(limit).collect();
            off = 0;
        }
        self.prepare_rows(aud, &keys)?;
        let sql = self.rows_sql(aud, 3, sort, desc, Some(limit), off)?;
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
        let keys = self.resolve(aud)?;
        self.prepare_rows(aud, &keys)?;
        let sql = self.rows_sql(aud, max_identifiers, None, false, None, 0)?;
        self.con.execute_batch(&format!("COPY ({sql}) TO {} (HEADER, DELIMITER ',')", sql_str(&path.display().to_string())))?;
        let rec = serde_json::json!({
            "time": chrono_like_now(), "audience": aud.describe()?, "entity": aud.entity.as_str(),
            "expr": aud.expr, "employer_expr": aud.employer_expr, "rows": keys.len(),
            "file": path.file_name().map(|f| f.to_string_lossy().to_string()),
        });
        let logs = self.root.join("logs");
        fs::create_dir_all(&logs)?;
        use std::io::Write;
        let mut f = fs::OpenOptions::new().create(true).append(true).open(logs.join("exports.log"))?;
        writeln!(f, "{rec}")?;
        Ok(keys.len())
    }

    pub fn optout(&mut self, kind: &str, value: &str, e: Entity) -> Result<usize> {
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
            if !self.optouts.iter().any(|o| o.entity == e.as_str() && o.key == *k as i64) {
                self.optouts.push(OptOutEntry { entity: e.as_str().into(), key: *k as i64, kind: kind.into(), value: v.clone(), added_at: now.clone() });
            }
        }
        if keys.is_empty() {
            self.optouts.push(OptOutEntry { entity: e.as_str().into(), key: -1, kind: kind.into(), value: v, added_at: now });
        }
        let blob = encrypt_blob(&self.optout_key, &serde_json::to_vec(&self.optouts).unwrap(), random_nonce());
        let path = self.root.join("data").join("optouts.enc");
        let tmp = path.with_extension("enc.new");
        fs::write(&tmp, blob)?;
        fs::rename(tmp, path)?;
        Ok(keys.len())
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

/// Local timestamp without pulling in a date crate (seconds since epoch is enough for logs).
fn chrono_like_now() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    format!("unix:{secs}")
}
