"""Open the drive, resolve audiences, preview, export, and manage opt-outs.

    store = AudienceStore.open("/Volumes/DATAX/AUDIENCE", passphrase)
    aud = Audience("person", 'geo.state=OH AND household.is_home_owner=true')
    store.count(aud); store.preview(aud); store.export(aud, label="Ohio homeowners")

The database is opened READ-ONLY. DuckDB can read an encrypted file without its httpfs
extension, so the app needs no network and no extension downloads. The only file the app
writes is the small opt-out file, which it encrypts itself (AES-256-GCM, crypto.py).
"""
from __future__ import annotations

import datetime as dt
import json
import os
import re
import sys
import time
from collections import OrderedDict
from fractions import Fraction
from dataclasses import dataclass, field
from typing import Optional

import duckdb
import numpy as np
import pyarrow as pa
from pyroaring import BitMap

from .compat import arrow_table, one, scalar
from .crypto import (WrongPassphrase, check_new_passphrase, decrypt_blob, encrypt_blob, load_keyinfo,
                     rewrap, save_keyinfo, unlock_keys)
from .query import Or, evaluate, parse, refs, to_text
from .search import Trait, TraitIndex

PERSON_COLUMNS = ["first_name", "last_name", "street", "city", "state", "zip5", "county", "dma",
                  "cbsa", "birth_year", "gender"]
BUSINESS_COLUMNS = ["name", "street", "city", "state", "zip5", "county", "dma", "cbsa", "website",
                    "industry", "employee_range"]
SAFE_FILE = re.compile(r"[^A-Za-z0-9 ._-]+")
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "export_layouts.json"), encoding="utf-8") as _f:
    LAYOUTS = json.load(_f)

# Audience insight: dimensions per entity (dimension, label, order). "count": largest first,
# zero rows left out; "fixed": the order below, every value; "number": by the first number in
# the value (1-10, 11-50...). "Unknown" always last. core/src/store.rs uses the same.
INSIGHT_DIMENSIONS = {
    "person": [("state", "State", "count"), ("age", "Age", "fixed"), ("gender", "Gender", "fixed")],
    "business": [("state", "State", "count"), ("industry", "Industry", "count"),
                 ("employee_range", "Company size", "number")],
}
# A trait profile needs this many of the audience (in the sample, if any), and lists a
# trait only if at least max(PROFILE_MIN_COUNT, audience / 50) of them have it.
PROFILE_MIN_AUDIENCE = 100
PROFILE_MIN_COUNT = 10
FIXED_ORDER = ["18-24", "25-34", "35-44", "45-54", "55-64", "65-74", "75+", "Female", "Male", "Other"]


def _order_values(vals, order):
    known = [v for v in vals if v[0] != "Unknown"]
    unknown = [v for v in vals if v[0] == "Unknown"]
    if order == "count":
        known = sorted((v for v in known if v[1] > 0), key=lambda v: (-v[1], v[0]))
        unknown = [v for v in unknown if v[1] > 0]
    elif order == "fixed":
        known = sorted(known, key=lambda v: (FIXED_ORDER.index(v[0]) if v[0] in FIXED_ORDER else len(FIXED_ORDER), v[0]))
    else:
        def first_number(s):
            m = re.search(r"[0-9][0-9,]*", s)
            return int(m.group(0).replace(",", "")) if m else 1 << 62
        known = sorted(known, key=lambda v: (first_number(v[0]), v[0]))
    return known + unknown


def pct(c: int, t: int) -> str:
    """c / t as a percentage with one decimal, rounded half up, in integers (no float drift)."""
    if t <= 0:
        return ""
    q = (2000 * c + t) // (2 * t)
    return f"{q // 10}.{q % 10}"


def index_of(c: int, a: int, b: int, t: int) -> str:
    """(c / a) / (b / t) x 100, rounded half up: 100 = same share as everyone."""
    if a <= 0 or b <= 0:
        return ""
    return str((200 * c * t + a * b) // (2 * a * b))


def csv_field(x: str) -> str:
    return '"' + x.replace('"', '""') + '"' if any(ch in x for ch in ',"\r\n') else x



class UnlockError(Exception):
    pass


@dataclass
class Audience:
    entity: str = "person"                 # "person" or "business"
    expr: Optional[str] = None             # traits of the entity itself; None = everyone
    employer_expr: Optional[str] = None    # person only: traits of their employer

    def describe(self) -> str:
        def txt(e):
            node = parse(e)
            return f"({to_text(node)})" if isinstance(node, Or) else to_text(node)
        parts = []
        if self.expr:
            parts.append(txt(self.expr))
        if self.employer_expr:
            parts.append(f"works at a business where {txt(self.employer_expr)}")
        what = "People" if self.entity == "person" else "Businesses"
        return f"{what}: " + (" AND ".join(parts) if parts else "everyone")


def total_ram_bytes() -> int:
    try:
        if sys.platform == "win32":
            import ctypes

            class MS(ctypes.Structure):
                _fields_ = [("l", ctypes.c_ulong), ("m", ctypes.c_ulong), ("t", ctypes.c_ulonglong),
                            ("a", ctypes.c_ulonglong), ("tp", ctypes.c_ulonglong),
                            ("ap", ctypes.c_ulonglong), ("tv", ctypes.c_ulonglong),
                            ("av", ctypes.c_ulonglong), ("e", ctypes.c_ulonglong)]
            s = MS(); s.l = ctypes.sizeof(MS)
            ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(s))
            return int(s.t)
        return os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")
    except Exception:
        return 16 << 30


def mask_email(v: Optional[str]) -> Optional[str]:
    if not v or "@" not in v:
        return v
    user, dom = v.split("@", 1)
    host, _, tld = dom.rpartition(".")
    return f"{user[:2]}****{user[-1:]}@{host[:1]}****.{tld}"


def mask_phone(v: Optional[str]) -> Optional[str]:
    return f"(***) ***-{v[-4:]}" if v and len(v) >= 4 else v


class BitmapCache:
    """Keeps recently used trait bitmaps in RAM, up to a byte budget."""

    def __init__(self, budget_bytes: int):
        self.budget, self.used, self.items = budget_bytes, 0, OrderedDict()

    def get(self, key):
        bm = self.items.get(key)
        if bm is not None:
            self.items.move_to_end(key)
        return bm

    def put(self, key, bm: BitMap, size: int):
        self.items[key] = (bm, size)
        self.used += size
        while self.used > self.budget and len(self.items) > 1:
            _, (_, s) = self.items.popitem(last=False)
            self.used -= s


class DamagedFile(Exception):
    """An encrypted list on the drive can't be read and has no readable copy."""


def _fsync_write(path: str, data: bytes):
    with open(path, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())


class EncryptedList:
    """A small JSON list kept encrypted on the drive (AES-256-GCM, crypto.py format).

    Saving writes X.new and forces it to disk, keeps the previous file as X.bak, then puts
    X.new in place, so a drive pulled at any moment leaves a readable copy. Loading tries
    X, then X.new, then X.bak (AES-GCM rejects a partial file); if it had to use a copy it
    sets `restored_from` and repairs X. Same scheme as core/src/store.rs."""

    def __init__(self, path: str, key: bytes):
        self.path, self.key = path, key
        self.entries: list[dict] = []
        self.restored_from: Optional[str] = None
        candidates = [path, path + ".new", path + ".bak"]
        present = [c for c in candidates if os.path.exists(c)]
        for c in present:
            try:
                with open(c, "rb") as f:
                    entries = json.loads(decrypt_blob(key, f.read()))
                if not isinstance(entries, list):
                    raise ValueError("not a list")
            except Exception:
                continue
            self.entries = entries
            if c != path:
                self.restored_from = os.path.basename(c)
                self.save()
            return
        if present:
            raise DamagedFile(os.path.basename(path))

    def save(self):
        tmp, bak = self.path + ".new", self.path + ".bak"
        _fsync_write(tmp, encrypt_blob(self.key, json.dumps(self.entries).encode()))
        if os.path.exists(self.path):
            os.replace(self.path, bak)
        os.replace(tmp, self.path)



class OptOuts(EncryptedList):
    """Opt-out entries, kept in data/optouts.enc."""

    def bitmap(self, entity: str) -> BitMap:
        return BitMap(e["key"] for e in self.entries if e["entity"] == entity and e["key"] >= 0)


def _now() -> str:
    """UTC timestamp like 2026-12-14T03:06:55Z (same format as the Rust core)."""
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def normalize(kind: str, value: str) -> str:
    if kind == "email":
        return value.strip().lower()
    return re.sub(r"\D", "", value)[-10:]


def update_manifest_line(root: str, rel: str) -> bool:
    """Give `rel` its current SHA-256 in MANIFEST.sha256 (atomic rewrite). False when the
    drive has no manifest or the manifest does not list `rel`."""
    import hashlib
    manifest = os.path.join(root, "MANIFEST.sha256")
    if not os.path.exists(manifest):
        return False
    with open(os.path.join(root, *rel.split("/")), "rb") as f:
        digest = hashlib.sha256(f.read()).hexdigest()
    with open(manifest, newline="") as f:
        lines = f.read().split("\n")
    found = False
    for i, line in enumerate(lines):
        # A manifest written on Windows has \r\n line endings: keep them as they are.
        cr = "\r" if line.endswith("\r") else ""
        if line[:len(line) - len(cr)].endswith("  " + rel):
            lines[i], found = f"{digest}  {rel}{cr}", True
    if found:
        tmp = manifest + ".new"
        with open(tmp, "w", newline="") as f:
            f.write("\n".join(lines))
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, manifest)
    return found


def check_layout(layout) -> Optional[dict]:
    """A saved view's column layout: {"columns": [names], "pinned": [names], "widths":
    {name: pixels}}, every key optional. Returns None for an empty layout. Same rules as
    core/src/store.rs check_layout."""
    if layout is None:
        return None
    if not isinstance(layout, dict) or set(layout) - {"columns", "pinned", "widths"}:
        raise ValueError("A column layout has only columns, pinned and widths")
    out = {}
    for k in ("columns", "pinned"):
        v = layout.get(k)
        if v is None:
            continue
        if (not isinstance(v, list) or len(v) > 200
                or not all(isinstance(c, str) and 0 < len(c) <= 64 for c in v)):
            raise ValueError(f"Layout {k} must be a list of column names")
        out[k] = v
    w = layout.get("widths")
    if w is not None:
        if (not isinstance(w, dict) or len(w) > 200
                or not all(isinstance(c, str) and 0 < len(c) <= 64 for c in w)
                or not all(isinstance(px, int) and not isinstance(px, bool) and 40 <= px <= 800
                           for px in w.values())):
            raise ValueError("Layout widths must be column names with 40 to 800 pixels")
        out["widths"] = w
    return out or None


class AudienceStore:
    def __init__(self, con, root, keys, low_memory: bool):
        self.con, self.root, self.low_memory = con, root, low_memory
        self._keys = keys
        self.meta = {k: json.loads(v) for k, v in con.execute("SELECT key, value FROM aud.meta").fetchall()}
        self.n = {"person": int(self.meta["people"]), "business": int(self.meta["businesses"])}
        self.index = {"person": self._load_index("traits"), "business": self._load_index("business_traits")}
        ram = total_ram_bytes()
        self.cache = BitmapCache(int(ram * (0.05 if low_memory else 0.25)))
        self.optouts = OptOuts(os.path.join(root, "data", "optouts.enc"), keys.optout_key)
        self.saved = EncryptedList(os.path.join(root, "data", "saved.enc"), keys.optout_key)
        self.presets = EncryptedList(os.path.join(root, "data", "presets.enc"), keys.optout_key)
        self._universe = {}

    # ------------------------------------------------------------ opening
    @classmethod
    def open(cls, root: str, passphrase: str, memory_limit: Optional[str] = None,
             threads: Optional[int] = None, low_memory: Optional[bool] = None) -> "AudienceStore":
        root = os.path.abspath(root)
        db_path = os.path.join(root, "data", "audience.duckdb")
        if not os.path.exists(db_path):
            raise UnlockError(f"No database found at {db_path}")
        try:
            keys = unlock_keys(passphrase, load_keyinfo(os.path.join(root, "data", "keyinfo.json")))
        except WrongPassphrase:
            raise UnlockError("Wrong passphrase") from None
        ram = total_ram_bytes()
        if low_memory is None:
            low_memory = ram < 30 * (1 << 30)
        tmp = os.path.join(root, "tmp")
        os.makedirs(tmp, exist_ok=True)
        con = duckdb.connect()
        con.execute(f"SET temp_directory = '{tmp}'")
        con.execute(f"SET memory_limit = '{memory_limit or f'{int(ram * (0.5 if low_memory else 0.7)) >> 20}MB'}'")
        if threads:
            con.execute(f"SET threads = {int(threads)}")
        try:
            con.execute(f"ATTACH '{db_path}' AS aud (ENCRYPTION_KEY '{keys.db_key_hex}', READ_ONLY)")
        except duckdb.Error as e:
            con.close()
            if "Wrong encryption key" in str(e):
                raise UnlockError("Wrong passphrase") from None
            raise UnlockError(f"Could not open the database: {e}") from None
        try:
            return cls(con, root, keys, low_memory)
        except DamagedFile as e:
            con.close()
            raise UnlockError(
                f"The file data/{e} on this drive is damaged and has no readable copy. "
                f"Restore data/{e} from your backup of the drive.") from None

    def close(self):
        self.con.close()
        tmp = os.path.join(self.root, "tmp")
        for name in os.listdir(tmp) if os.path.isdir(tmp) else []:
            try:
                p = os.path.join(tmp, name)
                if os.path.isfile(p):
                    os.remove(p)
            except OSError:
                pass

    def change_passphrase(self, current: str, new: str) -> None:
        """Make `new` the passphrase of this drive. The data is not re-encrypted: the drive's
        keys are stored in data/keyinfo.json, encrypted under the new passphrase (crypto.py).
        MANIFEST.sha256 gets the new file's fingerprint, so verify_drive.py still passes."""
        path = os.path.join(self.root, "data", "keyinfo.json")
        info = load_keyinfo(path)
        try:
            ok = unlock_keys(current, info) == self._keys
        except WrongPassphrase:
            ok = False
        if not ok:
            raise UnlockError("The current passphrase is not right")
        check_new_passphrase(current, new)
        save_keyinfo(path, rewrap(self._keys, new, info))
        update_manifest_line(self.root, "data/keyinfo.json")

    def _load_index(self, table) -> TraitIndex:
        rows = self.con.execute(f"""SELECT trait_id, trait_code, domain, name, value, label,
            description, availability_note, size, search_text, embedding FROM aud.{table} ORDER BY trait_id""").fetchall()
        traits = [Trait(*r[:10]) for r in rows]
        vectors = [r[10] for r in rows]
        dim = next((len(v) for v in vectors if v is not None), 0)
        emb = None
        if dim:
            emb = np.zeros((len(rows), dim), dtype=np.float64)
            for i, v in enumerate(vectors):
                if v is not None:
                    emb[i] = v
        return TraitIndex(traits, emb)

    def embedder(self):
        """The drive's embedding model (data/models/), loaded on first use; None without one."""
        if not hasattr(self, "_embedder"):
            from .embedder import Embedder, find_model_dir
            d = find_model_dir(os.path.join(self.root, "data", "models"))
            has_vectors = any(ix.embeddings is not None for ix in self.index.values())
            try:
                self._embedder = Embedder(d) if d and has_vectors else None
            except Exception:  # unreadable model folder: keyword search, as in Rust
                self._embedder = None
        return self._embedder

    def search_traits(self, entity: str, query: str, limit: int = 15, include_geo: bool = True,
                      use_model: bool = True):
        """Plain-words trait search; blends in the embedding model when the drive has one."""
        emb = self.embedder() if use_model else None
        if emb is not None:
            try:
                vec = emb.embed_one(query, "query")
                return self.index[entity].search(query, limit=limit, include_geo=include_geo, embed=lambda _q: vec)
            except Exception:  # a broken model must not break search: keywords only (as in Rust)
                pass
        return self.index[entity].search(query, limit=limit, include_geo=include_geo)

    def trait_categories(self, entity: str) -> list[dict]:
        """docs/app-api.md `trait_categories`: every category but geography, with counts."""
        return self.index[entity].categories()

    def browse_traits(self, entity: str, domain: str, name: Optional[str] = None, filter: str = "",
                      sort: str = "size", offset: int = 0, limit: int = 100) -> dict:
        """docs/app-api.md `browse_traits`: one category's traits, filtered, a page at a time."""
        total, items = self.index[entity].browse(domain, name, filter, sort, offset, limit)
        return {"total": total, "items": [{"code": t.code, "label": t.label, "domain": t.domain, "name": t.name,
                                           "size": t.size, "availability_note": t.availability_note} for t in items]}

    # ------------------------------------------------------------ bitmaps
    def trait(self, entity: str, code: str) -> Trait:
        t = self.index[entity].by_code.get(code)
        if t is None:
            raise KeyError(f"Unknown {entity} trait: {code}")
        return t

    def bitmap(self, entity: str, code: str) -> BitMap:
        t = self.trait(entity, code)
        hit = self.cache.get((entity, t.trait_id))
        if hit is not None:
            return hit[0]
        table = "trait_bitmaps" if entity == "person" else "business_bitmaps"
        row = one(self.con, f"SELECT bitmap FROM aud.{table} WHERE trait_id = ?", [t.trait_id])
        blob = row[0] if row else None
        bm = BitMap.deserialize(blob) if blob else BitMap()
        self.cache.put((entity, t.trait_id), bm, len(blob) if blob else 0)
        return bm

    def universe(self, entity: str) -> BitMap:
        if entity not in self._universe:
            u = BitMap(); u.add_range(0, self.n[entity])
            self._universe[entity] = u
        return BitMap(self._universe[entity])

    def _eval(self, entity: str, expr: Optional[str]) -> BitMap:
        if not expr:
            return self.universe(entity)
        node = parse(expr)
        for code in refs(node):
            self.trait(entity, code)  # fail early with a clear message
        return evaluate(node, lambda c: self.bitmap(entity, c), lambda: self.universe(entity))

    def _with_keys(self, name: str, keys: BitMap, col: str):
        arr = keys.to_array() if hasattr(keys, "to_array") else np.fromiter(keys, dtype=np.uint32)
        self.con.register(name, pa.table({col: pa.array(np.asarray(arr, dtype=np.uint32))}))

    def employees_of(self, businesses: BitMap) -> BitMap:
        if not businesses:
            return BitMap()
        self._with_keys("sel_biz", businesses, "business_key")
        try:
            arr = self.con.execute("""SELECT e.person_key FROM aud.employment e
                JOIN sel_biz USING (business_key)""").fetchnumpy()["person_key"]
        finally:
            self.con.unregister("sel_biz")
        return BitMap(np.asarray(arr, dtype=np.uint32))

    def resolve(self, aud: Audience) -> BitMap:
        if aud.entity not in ("person", "business"):
            raise ValueError("entity must be 'person' or 'business'")
        if aud.employer_expr and aud.entity != "person":
            raise ValueError("An employer filter only applies to people")
        out = self._eval(aud.entity, aud.expr)
        if aud.employer_expr:
            biz = self._eval("business", aud.employer_expr) - self.optouts.bitmap("business")
            out &= self.employees_of(biz)
        out -= self.optouts.bitmap(aud.entity)
        return out

    def count(self, aud: Audience) -> int:
        return len(self.resolve(aud))

    def reach_bitmap(self, entity: str, kind: str) -> Optional[BitMap]:
        """Everyone of `entity` with at least one contact of `kind` ("email" or "phone").
        None on drives built before these bitmaps existed."""
        if not hasattr(self, "_reach"):
            has = one(self.con, """SELECT count(*) FROM duckdb_tables()
                WHERE database_name = 'aud' AND table_name = 'reach_bitmaps'""")[0]
            rows = self.con.execute("SELECT entity, kind, bitmap FROM aud.reach_bitmaps").fetchall() if has else []
            self._reach = {(e, k): BitMap.deserialize(b) for e, k, b in rows}
        return self._reach.get((entity, kind))

    def reach(self, aud: Audience, keys: Optional[BitMap] = None) -> Optional[dict]:
        """How many of the audience have an email and how many a phone (opt-outs already
        removed, as in the count). None on older drives. Pass `keys` to reuse a resolve."""
        email, phone = self.reach_bitmap(aud.entity, "email"), self.reach_bitmap(aud.entity, "phone")
        if email is None or phone is None:
            return None
        keys = self.resolve(aud) if keys is None else keys
        return {"email": keys.intersection_cardinality(email), "phone": keys.intersection_cardinality(phone)}

    # ------------------------------------------------------------ rows
    def _rows_sql(self, aud: Audience, columns, k: int, sort: Optional[str], desc: bool,
                  limit: Optional[int], offset: int) -> str:
        person = aud.entity == "person"
        base, key = ("aud.people", "person_key") if person else ("aud.businesses", "business_key")
        contacts = "aud.contacts" if person else "aud.business_contacts"
        allowed = PERSON_COLUMNS if person else BUSINESS_COLUMNS
        if columns is not None:
            columns = list(dict.fromkeys(columns))  # drop repeats, keep the order chosen
            if not columns:
                raise ValueError("Choose at least one column")
        cols = columns or allowed
        extra = ("emails", "phones", "employer") if person else ("emails", "phones")
        bad = [c for c in cols if c not in allowed and c not in extra]
        if bad:
            raise ValueError(f"Unknown columns: {bad}")
        if sort and sort not in allowed:
            raise ValueError(f"Cannot sort by {sort}")
        select = [f"b.{c}" for c in cols if c in allowed]
        joins = ""
        if "emails" in cols or columns is None:
            select += [f"em.v[{i}] AS email_{i}" for i in range(1, k + 1)]
            joins += f"""LEFT JOIN (SELECT c.{key}, list(c.value ORDER BY c.rank) AS v FROM {contacts} c
                JOIN sel USING ({key}) WHERE c.kind = 'email' GROUP BY 1) em USING ({key}) """
        if "phones" in cols or columns is None:
            select += [f"ph.v[{i}] AS phone_{i}" for i in range(1, k + 1)]
            joins += f"""LEFT JOIN (SELECT c.{key}, list(c.value ORDER BY c.rank) AS v FROM {contacts} c
                JOIN sel USING ({key}) WHERE c.kind = 'phone' GROUP BY 1) ph USING ({key}) """
        if person and (aud.employer_expr or "employer" in cols):
            match = "JOIN sel_emp USING (business_key)" if aud.employer_expr else ""
            select.append("emp.employer")
            joins += f"""LEFT JOIN (SELECT e.person_key, min(bz.name) AS employer FROM aud.employment e
                JOIN sel USING (person_key) {match}
                JOIN aud.businesses bz USING (business_key) GROUP BY 1) emp USING (person_key) """
        order = f"b.{sort} {'DESC' if desc else 'ASC'} NULLS LAST, b.{key}" if sort else f"b.{key}"
        lim = f"LIMIT {int(limit)} OFFSET {int(offset)}" if limit is not None else ""
        return f"""SELECT {', '.join(select)} FROM {base} b JOIN sel USING ({key}) {joins}
                   ORDER BY {order} {lim}"""

    def _prepare(self, aud: Audience, keys: BitMap):
        key = "person_key" if aud.entity == "person" else "business_key"
        self._with_keys("sel", keys, key)
        if aud.employer_expr:
            self._with_keys("sel_emp", self._eval("business", aud.employer_expr), "business_key")

    def _cleanup(self):
        for name in ("sel", "sel_emp"):
            try:
                self.con.unregister(name)
            except Exception:
                pass

    def preview(self, aud: Audience, limit: int = 100, offset: int = 0, sort: Optional[str] = None,
                desc: bool = False, columns=None, max_identifiers: int = 3, reveal: bool = False,
                matched: bool = False):
        """Rows of the view. With `matched`, each row also gets "_matched": the trait codes
        of the view's main expression (sorted) that this record has."""
        keys = self.resolve(aud)
        if not sort:  # no sort: take the page straight from the bitmap
            page = BitMap(keys[offset:offset + limit]) if len(keys) > offset else BitMap()
            keys, offset = page, 0
        self._prepare(aud, keys)
        try:
            sql = self._rows_sql(aud, columns, max_identifiers, sort, desc, limit, offset)
            if matched:
                key = "person_key" if aud.entity == "person" else "business_key"
                sql = f"SELECT b.{key} AS _key, " + sql[len("SELECT "):]
            tbl = arrow_table(self.con, sql)
        finally:
            self._cleanup()
        rows = tbl.to_pylist()
        if matched:
            codes = sorted(refs(parse(aud.expr))) if aud.expr else []
            bms = [(c, self.bitmap(aud.entity, c)) for c in codes]
            for r in rows:
                k = r.pop("_key")
                r["_matched"] = [c for c, bm in bms if k in bm]
        if not reveal:
            for r in rows:
                for c in r:
                    if c.startswith("email_"):
                        r[c] = mask_email(r[c])
                    elif c.startswith("phone_"):
                        r[c] = mask_phone(r[c])
        return rows

    def export(self, aud: Audience, label: str = "audience", path: Optional[str] = None,
               columns=None, max_identifiers: int = 3, layout: str = "standard",
               split_rows: Optional[int] = None, data_sheet: bool = True) -> dict:
        """Write the audience to CSV in one of the layouts of export_layouts.json, optionally
        split into files of `split_rows` rows (name-001.csv, name-002.csv...), plus a data
        sheet (name-datasheet.txt) describing what was exported. Logged in logs/exports.log."""
        t0 = time.time()
        if layout not in LAYOUTS["layouts"]:
            raise ValueError(f"Unknown layout {layout!r} (layouts: {', '.join(LAYOUTS['order'])})")
        if layout != "standard" and columns is not None:
            raise ValueError("Columns can only be chosen for full records")
        if split_rows is not None and (not isinstance(split_rows, int) or split_rows < 1):
            raise ValueError("Rows per file must be a whole number of at least 1")
        k = int(max_identifiers)
        if layout == "standard":
            self._rows_sql(aud, columns, k, None, False, None, 0)  # check the columns first
            header = None
            sql_for = lambda lim, off: self._rows_sql(aud, columns, k, None, False, lim, off)
        else:
            spec = LAYOUTS["layouts"][layout]
            if aud.entity not in spec.get("entities", ("person", "business")):
                raise ValueError(f"The {spec['label']} format is only for "
                                 + " and ".join("people" if e == "person" else "businesses" for e in spec["entities"]))
            base_sql = spec[aud.entity].replace("{k}", str(k))
            header = spec.get(f"{aud.entity}_header")
            sql_for = lambda lim, off: base_sql + (f" LIMIT {int(lim)} OFFSET {int(off)}" if lim is not None else "")
        keys = self.resolve(aud)
        if path is None:
            name = SAFE_FILE.sub("", label).strip().replace(" ", "-") or "audience"
            path = os.path.join(self.root, "exports", f"{name}-{dt.date.today().isoformat()}.csv")
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        stem = path[:-4] if path.lower().endswith(".csv") else path
        written = []   # (path, rows)
        self._prepare(aud, keys)
        try:
            if split_rows is None:
                written.append((path, self._write_csv(sql_for(None, 0), header, path)))
            else:
                part = 0
                while True:
                    p = f"{stem}-{part + 1:03d}.csv"
                    n = self._write_csv(sql_for(split_rows, part * split_rows), header, p)
                    if n == 0 and part > 0:
                        os.remove(p)
                        break
                    written.append((p, n))
                    part += 1
                    if n < split_rows:
                        break
        except BaseException:
            for p, _ in written:
                if os.path.exists(p):
                    os.remove(p)
            raise
        finally:
            self._cleanup()
        rows = sum(n for _, n in written)
        rec = {"time": _now(), "audience": aud.describe(),
               "entity": aud.entity, "expr": aud.expr, "employer_expr": aud.employer_expr,
               "rows": rows, "file": os.path.basename(written[0][0]), "columns": columns,
               "seconds": round(time.time() - t0, 2), "layout": layout, "records": len(keys),
               "files": [os.path.basename(p) for p, _ in written]}
        sheet = None
        if data_sheet:
            sheet = stem + "-datasheet.txt"
            with open(written[0][0], encoding="utf-8") as f:
                cols = f.readline().rstrip("\n")
            text = self.data_sheet_text(aud, layout, k, len(keys), self.reach(aud, keys),
                                        [(os.path.basename(p), n) for p, n in written], cols, rec["time"])
            _fsync_write(sheet, text.encode("utf-8"))
            rec["data_sheet"] = os.path.basename(sheet)
        os.makedirs(os.path.join(self.root, "logs"), exist_ok=True)
        with open(os.path.join(self.root, "logs", "exports.log"), "a") as f:
            f.write(json.dumps(rec) + "\n")
        return {**rec, "path": written[0][0], "paths": [p for p, _ in written], "data_sheet_path": sheet}

    def _write_csv(self, sql: str, header, path: str) -> int:
        """COPY `sql` to `path` (via path.partial, renamed when complete, so a drive pulled
        mid-export never leaves a file that looks finished). `header` replaces the column
        names (it may repeat a name). Returns the rows written."""
        partial = path + ".partial"
        safe_path = partial.replace("'", "''")
        try:
            n = self.con.execute(f"COPY ({sql}) TO '{safe_path}' (HEADER {'false' if header else 'true'}, "
                                 "DELIMITER ',')").fetchone()[0]
            if header:
                with open(partial, "rb") as f:
                    body = f.read()
                with open(partial, "wb") as f:
                    f.write((",".join(header) + "\n").encode() + body)
            with open(partial, "rb+") as f:
                os.fsync(f.fileno())
            os.replace(partial, path)
        finally:
            if os.path.exists(partial):
                os.remove(partial)
        return int(n)

    def data_sheet_text(self, aud: Audience, layout: str, k: int, records: int, reach, files,
                        columns: str, when: str) -> str:
        """The data sheet written next to an export: what it holds and how to handle it.
        core/src/store.rs data_sheet_text writes the same text."""
        spec = LAYOUTS["layouts"][layout]
        what = "people" if aud.entity == "person" else "businesses"
        lines = ["AUDIENCE DATA SHEET", "",
                 f"Audience: {aud.describe()}",
                 f"Exported: {when}",
                 f"Format: {spec['label']}. {spec['summary'].replace('{k}', str(k))}",
                 f"Records in the audience: {records} {what} (opt-outs already left out)"]
        if reach is not None:
            lines.append(f"With an email: {reach['email']}. With a phone: {reach['phone']}.")
        total = sum(n for _, n in files)
        lines.append(f"Rows written: {total} in {len(files)} file{'s' if len(files) != 1 else ''}")
        lines += [f"  {name}: {n} rows" for name, n in files]
        lines.append(f"Columns: {columns}")
        lines.append(f"Data: snapshot {self.meta.get('snapshot_id') or 'unknown'}, "
                     f"drive built {self.meta.get('build_date') or 'unknown'}")
        if spec["notes"]:
            lines += ["", "About this format:"] + [f"- {n}" for n in spec["notes"]]
        limits = self.meta.get("known_limits") or []
        if limits:
            lines += ["", "Known limits of the data:"] + [f"- {x}" for x in limits]
        lines += ["", "Handling:",
                  "- This file holds personal data. Keep it on encrypted storage, share it only with "
                  "people allowed to use it, and delete it when the job is done.",
                  "- Anyone who asks to opt out must be added to the opt-out list in the app, so later "
                  "exports leave them out.", ""]
        return "\n".join(lines)

    # ------------------------------------------------------------ opt-outs
    def _optout_log(self, rec: dict) -> None:
        """Append one line to logs/optouts.log (identifiers masked, never in full)."""
        logs = os.path.join(self.root, "logs")
        os.makedirs(logs, exist_ok=True)
        with open(os.path.join(logs, "optouts.log"), "a") as f:
            f.write(json.dumps({"time": _now(), **rec}) + "\n")

    def optout(self, kind: str, value: str, entity: str = "person", _log: bool = True) -> int:
        """Opt out every record of `entity` with this email or phone. Returns records matched.
        The request is written to logs/optouts.log with the identifier masked."""
        if kind not in ("email", "phone"):
            raise ValueError("kind must be 'email' or 'phone'")
        v = normalize(kind, value)
        table, key = ("aud.contacts", "person_key") if entity == "person" else ("aud.business_contacts", "business_key")
        keys = [r[0] for r in self.con.execute(f"SELECT DISTINCT {key} FROM {table} WHERE kind = ? AND value = ?", [kind, v]).fetchall()]
        now = _now()
        # One entry per (request, record): a record already out through another request still
        # gets this one, so taking back either request (optout_remove) keeps the other.
        have = {(e["entity"], e["key"], e["kind"], e["value"]) for e in self.optouts.entries}
        for k in keys:
            if (entity, k, kind, v) not in have:
                self.optouts.entries.append({"entity": entity, "key": int(k), "kind": kind, "value": v, "added_at": now})
        # Keep the identifier even with no match today, as a record of the request.
        if not keys:
            self.optouts.entries.append({"entity": entity, "key": -1, "kind": kind, "value": v, "added_at": now})
        self.optouts.save()
        if _log:
            self._optout_log({"action": "added", "entity": entity, "kind": kind,
                              "value_masked": mask_email(v) if kind == "email" else mask_phone(v),
                              "records": len(keys)})
        return len(keys)

    def optout_person_by_name(self, first_name: str, last_name: str, zip5: str) -> int:
        """Opt out every person with this first name, last name and ZIP (case-insensitive).
        As with emails and phones, a request with no match today is kept on file."""
        first, last, zip5 = first_name.strip(), last_name.strip(), zip5.strip().zfill(5)
        if not first or not last or not zip5.isdigit() or len(zip5) != 5:
            raise ValueError("A name opt-out needs a first name, a last name and a 5-digit ZIP")
        keys = [r[0] for r in self.con.execute("""SELECT person_key FROM aud.people
            WHERE lower(first_name) = lower(?) AND lower(last_name) = lower(?) AND zip5 = ?
            ORDER BY person_key""", [first, last, zip5]).fetchall()]
        now = _now()
        value = f"{first} {last} {zip5}"
        have = {(e["entity"], e["key"], e["kind"], e["value"]) for e in self.optouts.entries}
        parts = [first, last, zip5]  # exact parts, so a data refresh can apply it again
        for k in keys:
            if ("person", k, "name", value) not in have:
                self.optouts.entries.append({"entity": "person", "key": int(k), "kind": "name",
                                             "value": value, "added_at": now, "name_parts": parts})
        if not keys:
            self.optouts.entries.append({"entity": "person", "key": -1, "kind": "name",
                                         "value": value, "added_at": now, "name_parts": parts})
        self.optouts.save()
        self._optout_log({"action": "added", "entity": "person", "kind": "name",
                          "value_masked": "(name)", "records": len(keys)})
        return len(keys)

    def optout_remove(self, index: int, added_at: str, reason: str) -> int:
        """Take back an opt-out request added by mistake. `index` is the entry's position in
        the stored list and `added_at` its time, both as `optout_list` shows them, so a list
        that changed meanwhile is refused. Every entry of the same request (entity, kind and
        identifier) goes, so its records count again. The removal is written to
        logs/optouts.log with the identifier masked and the reason given. Returns how many
        records are back in counts and exports."""
        reason = (reason or "").strip()
        if not reason:
            raise ValueError("Say why the opt-out is being removed")
        if len(reason) > 500:
            raise ValueError("Keep the reason under 500 characters")
        entries = self.optouts.entries
        if not 0 <= index < len(entries) or entries[index]["added_at"] != added_at:
            raise ValueError("The opt-out list has changed: reload it and try again")
        e = entries[index]
        same = lambda x: x["entity"] == e["entity"] and x["kind"] == e["kind"] and x["value"] == e["value"]
        records = sum(1 for x in entries if same(x) and x["key"] >= 0)
        self.optouts.entries = [x for x in entries if not same(x)]
        self.optouts.save()
        masked = mask_email(e["value"]) if e["kind"] == "email" else mask_phone(e["value"]) if e["kind"] == "phone" else "(name)"
        self._optout_log({"action": "removed", "entity": e["entity"], "kind": e["kind"],
                          "value_masked": masked, "added_at": e["added_at"], "records": records,
                          "reason": reason})
        return records

    def optout_import_csv(self, path: str, entity: str = "person") -> dict:
        """Import a CSV with a header row and columns `kind,value` (kind = email or phone).
        Every value is read as text, so phone numbers keep their digits. Returns
        {"matched": records opted out, "rows": CSV rows read}."""
        safe = path.replace("'", "''")
        tbl = arrow_table(self.con, f"SELECT * FROM read_csv('{safe}', header=true, all_varchar=true)")
        cols = [c.strip().lower() for c in tbl.column_names]
        if "kind" not in cols or "value" not in cols:
            raise ValueError("The CSV needs a header row with the columns kind,value")
        kinds = tbl.column(cols.index("kind")).to_pylist()
        values = tbl.column(cols.index("value")).to_pylist()
        rows = [((k or "").strip().lower(), v or "") for k, v in zip(kinds, values)]
        bad = [i + 2 for i, (k, v) in enumerate(rows) if k not in ("email", "phone") or not v.strip()]
        if bad:
            raise ValueError(f"Rows with a kind other than email or phone, or no value: line(s) {bad[:10]}")
        matched = sum(self.optout(k, v, entity, _log=False) for k, v in rows)
        self._optout_log({"action": "imported", "entity": entity, "kind": "csv",
                          "value_masked": os.path.basename(path), "records": matched, "rows": len(rows)})
        return {"matched": matched, "rows": len(rows)}

    # ------------------------------------------------------------ export log
    def export_log(self, limit: int = 100) -> list[dict]:
        """Entries of logs/exports.log, newest first."""
        return self._read_log("exports.log", limit)

    def optout_log(self, limit: int = 100) -> list[dict]:
        """Entries of logs/optouts.log (opt-outs added, imported and removed), newest first."""
        return self._read_log("optouts.log", limit)

    def _read_log(self, name: str, limit: int) -> list[dict]:
        path = os.path.join(self.root, "logs", name)
        if not os.path.exists(path):
            return []
        out = []
        with open(path) as f:
            for line in f:
                line = line.strip()
                if line:
                    try:
                        out.append(json.loads(line))
                    except ValueError:
                        continue
        return out[::-1][:limit]

    # ------------------------------------------------------------ insight
    def _breakdown_bitmaps(self) -> dict:
        """{(entity, dimension): [(value, BitMap)]} from the build (empty on older drives)."""
        if not hasattr(self, "_breakdowns"):
            has = one(self.con, """SELECT count(*) FROM duckdb_tables()
                WHERE database_name = 'aud' AND table_name = 'breakdown_bitmaps'""")[0]
            out = {}
            if has:
                for e, d, v, blob in self.con.execute(
                        "SELECT entity, dimension, value, bitmap FROM aud.breakdown_bitmaps ORDER BY entity, dimension, value").fetchall():
                    out.setdefault((e, d), []).append((v, BitMap.deserialize(blob)))
            self._breakdowns = out
        return self._breakdowns

    def _sample_bitmaps(self, entity: str) -> dict:
        """{trait_id: BitMap} of the trait profile sample (only when the drive has one)."""
        cache = self.__dict__.setdefault("_samples", {})
        if entity not in cache:
            has = one(self.con, """SELECT count(*) FROM duckdb_tables()
                WHERE database_name = 'aud' AND table_name = 'sample_bitmaps'""")[0]
            rows = self.con.execute("SELECT trait_id, bitmap FROM aud.sample_bitmaps WHERE entity = ?",
                                    [entity]).fetchall() if has else []
            cache[entity] = {tid: BitMap.deserialize(b) for tid, b in rows}
        return cache[entity]

    def insight(self, aud: Audience, standouts: int = 20, common: int = 10) -> dict:
        """Who is in the audience compared with everyone: breakdowns (state, age, gender;
        state, industry, size for businesses) and a trait profile (traits over-represented,
        and the most common). Counts only. core/src/store.rs insight returns the same."""
        e = aud.entity
        keys = self.resolve(aud)
        n, total = len(keys), self.n[e]
        out = {"entity": e, "count": n, "everyone": total, "breakdowns": []}
        idx = self.index[e]
        for dim, label, order in INSIGHT_DIMENSIONS[e]:
            if dim == "state":
                vals = [(t.value, keys.intersection_cardinality(self.bitmap(e, t.code)), t.size)
                        for t in idx.traits if t.domain == "geo" and t.name == "state"]
                rest = (n - sum(v[1] for v in vals), total - sum(v[2] for v in vals))
                if rest[0] > 0:
                    vals.append(("Unknown", rest[0], rest[1]))
            else:
                bms = self._breakdown_bitmaps().get((e, dim))
                if bms is None:
                    continue
                vals = [(v, keys.intersection_cardinality(bm), len(bm)) for v, bm in bms]
            out["breakdowns"].append({"dimension": dim, "label": label,
                                      "values": [{"value": v, "count": c, "everyone": b}
                                                 for v, c, b in _order_values(vals, order)]})
        # Trait profile, on the build's sample when there is one (profile_sample in meta).
        rate = int((self.meta.get("profile_sample") or {}).get(e, 1))
        samples = self._sample_bitmaps(e) if rate > 1 else None
        if rate > 1 and not samples:
            rate = 1  # (a drive whose sample table is missing: use the full bitmaps)
        if rate > 1:
            a = keys & BitMap(range(0, total, rate))
            base_total = len(range(0, total, rate))
        else:
            a, base_total = keys, total
        na = len(a)
        defined = set(refs(parse(aud.expr))) if aud.expr else set()
        excluded = set((self.meta.get("profile_excluded_traits") or {}).get(e, []))
        prof = {"sample_every": rate, "audience": na, "everyone": base_total,
                "min_count": max(PROFILE_MIN_COUNT, na // 50), "too_small": na < PROFILE_MIN_AUDIENCE,
                "standouts": [], "common": []}
        if not prof["too_small"]:
            cands = []
            for t in idx.traits:
                if t.domain == "geo" or t.size == 0 or t.code in excluded:
                    continue
                bm = samples.get(t.trait_id, BitMap()) if rate > 1 else self.bitmap(e, t.code)
                b = len(bm)
                if b == 0 or b >= base_total:
                    continue
                c = a.intersection_cardinality(bm)
                if c >= prof["min_count"]:
                    cands.append((t, c, b))
            item = lambda t, c, b: {"code": t.code, "label": t.label, "domain": t.domain, "count": c,
                                    "everyone": b, "in_definition": t.code in defined}
            # (traits of the audience's own definition over-index by construction)
            over = [x for x in cands if x[1] * base_total > na * x[2] and x[0].code not in defined]
            over.sort(key=lambda x: (-Fraction(x[1], x[2]), -x[1], x[0].code))
            prof["standouts"] = [item(*x) for x in over[:standouts]]
            cands.sort(key=lambda x: (-x[1], x[0].code))
            prof["common"] = [item(*x) for x in cands[:common]]
        out["profile"] = prof
        return out

    def insight_csv(self, aud: Audience, path: str) -> dict:
        """The insight as a CSV sheet: section, value, audience and everyone counts and
        shares, index. Aggregates only. Same bytes as core/src/store.rs insight_csv."""
        r = self.insight(aud)
        lines = [["section", "value", "audience", "audience_pct", "everyone", "everyone_pct", "index"]]
        for b in r["breakdowns"]:
            for v in b["values"]:
                lines.append([b["label"], v["value"], str(v["count"]), pct(v["count"], r["count"]),
                              str(v["everyone"]), pct(v["everyone"], r["everyone"]),
                              index_of(v["count"], r["count"], v["everyone"], r["everyone"])])
        p = r["profile"]
        for name, items in (("Stands out", p["standouts"]), ("Most common", p["common"])):
            for t in items:
                lines.append([name, t["label"], str(t["count"]), pct(t["count"], p["audience"]),
                              str(t["everyone"]), pct(t["everyone"], p["everyone"]),
                              index_of(t["count"], p["audience"], t["everyone"], p["everyone"])])
        text = "".join(",".join(csv_field(x) for x in row) + "\n" for row in lines)
        partial = path + ".partial"
        _fsync_write(partial, text.encode("utf-8"))
        os.replace(partial, path)
        return {"path": path, "rows": len(lines) - 1}

    # ------------------------------------------------------------ places
    PLACE_LEVELS = ("state", "county", "zip5", "dma", "cbsa")

    def list_places(self, entity: str = "person", level: str = "state", parent: Optional[str] = None):
        """Places for the location picker, largest first. `parent` = a state code, to list
        that state's counties, ZIPs, DMAs or CBSAs. Sizes are each place's full trait size."""
        if level not in self.PLACE_LEVELS:
            raise ValueError(f"level must be one of {self.PLACE_LEVELS}")
        idx = self.index[entity]
        if parent is None:
            out = [t for t in idx.traits if t.domain == "geo" and t.name == level]
        else:
            table = "aud.people" if entity == "person" else "aud.businesses"
            vals = [r[0] for r in self.con.execute(
                f"SELECT DISTINCT {level} FROM {table} WHERE state = ? AND {level} IS NOT NULL",
                [parent]).fetchall()]
            out = [idx.by_code[c] for c in (f"geo.{level}={v}" for v in vals) if c in idx.by_code]
        return sorted(out, key=lambda t: (-t.size, t.code))

    # ------------------------------------------------------------ saved audiences
    def saved_list(self) -> list[dict]:
        return sorted(self.saved.entries, key=lambda e: e["name"].lower())

    def saved_put(self, name: str, aud: Audience) -> None:
        if not name.strip():
            raise ValueError("A saved audience needs a name")
        aud.describe()  # validates the expressions
        old = next((e for e in self.saved.entries if e["name"] == name), {})
        self.saved.entries = [e for e in self.saved.entries if e["name"] != name]
        entry = {"name": name, "entity": aud.entity, "expr": aud.expr,
                 "employer_expr": aud.employer_expr, "saved_at": _now()}
        # Saving a view again keeps its note, folder and column layout.
        entry.update({k: old[k] for k in ("note", "folder", "layout") if old.get(k) is not None})
        self.saved.entries.append(entry)
        self.saved.save()

    def saved_meta(self, name: str, note: Optional[str], folder: Optional[str],
                   layout: Optional[dict]) -> None:
        """Set a saved view's note, folder and column layout (None or blank clears each)."""
        entry = next((e for e in self.saved.entries if e["name"] == name), None)
        if entry is None:
            raise ValueError(f"No saved view named {name}")
        note, folder = (note or "").strip(), " ".join((folder or "").split())
        if len(note) > 1000:
            raise ValueError("Keep the note under 1,000 characters")
        if len(folder) > 60:
            raise ValueError("Keep the folder name under 60 characters")
        layout = check_layout(layout)
        for k, v in (("note", note or None), ("folder", folder or None), ("layout", layout)):
            if v is None:
                entry.pop(k, None)
            else:
                entry[k] = v
        self.saved.save()

    # ------------------------------------------------------------ export presets
    def preset_list(self) -> list[dict]:
        return sorted(self.presets.entries, key=lambda e: e["name"].lower())

    def preset_put(self, name: str, entity: str, settings: dict) -> None:
        """Keep the export dialog's choices under a name. Only the dialog's own settings are
        kept (format, columns, options), never people; every export is still checked in full."""
        name = " ".join((name or "").split())
        if not name:
            raise ValueError("A preset needs a name")
        if len(name) > 80:
            raise ValueError("Keep the preset name under 80 characters")
        if entity not in ("person", "business"):
            raise ValueError("entity must be person or business")
        if not isinstance(settings, dict):
            raise ValueError("Preset settings must be an object")
        if len(json.dumps(settings, separators=(",", ":"), ensure_ascii=False)) > 8000:
            raise ValueError("Preset settings are too large")
        self.presets.entries = [e for e in self.presets.entries if e["name"] != name]
        self.presets.entries.append({"name": name, "entity": entity, "settings": settings,
                                     "saved_at": _now()})
        self.presets.save()

    def preset_delete(self, name: str) -> bool:
        before = len(self.presets.entries)
        self.presets.entries = [e for e in self.presets.entries if e["name"] != name]
        self.presets.save()
        return len(self.presets.entries) < before

    def saved_delete(self, name: str) -> bool:
        before = len(self.saved.entries)
        self.saved.entries = [e for e in self.saved.entries if e["name"] != name]
        self.saved.save()
        return len(self.saved.entries) < before

    def info(self) -> dict:
        return {**self.meta, "low_memory_mode": self.low_memory,
                "opt_outs": len({(e["entity"], e["key"]) for e in self.optouts.entries if e["key"] >= 0}),
                "person_traits": len(self.index["person"].traits),
                "business_traits": len(self.index["business"].traits),
                "warnings": self.warnings()}

    def warnings(self) -> list[str]:
        """Problems found when opening the drive, for the app to show once unlocked."""
        out = []
        for lst, what in ((self.optouts, "opt-out list"), (self.saved, "saved audiences"),
                          (self.presets, "export presets")):
            if lst.restored_from:
                out.append(f"The {what} file was damaged and has been restored from its "
                           f"copy ({lst.restored_from}). Check that the most recent changes "
                           "are there and redo any that are missing.")
        return out
