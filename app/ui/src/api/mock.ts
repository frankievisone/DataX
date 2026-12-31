// Mock backend for browser development (`npm run dev`): a few thousand fake people and
// businesses generated in memory from a fixed seed. It follows the same API contract and
// rules as the core (masking unless reveal, opt-outs excluded, sensitive-trait notes), so
// screens can be built and reviewed without the drive. Never used inside the Tauri app.
import { compact } from "../lib/format";
import { maskEmail, maskPhone } from "../lib/format";
import { evaluate, parse, refs } from "../lib/expr";
import {
  ApiError,
  type Api,
  type Audience,
  type Entity,
  type BrowseItem,
  type ExportLogEntry,
  type Insight,
  type InsightTrait,
  type LockReason,
  type OptOutEntry,
  type OptOutLogEntry,
  type ColumnLayout,
  type ExportPreset,
  type PlaceLevel,
  type Row,
  type SavedAudience,
  type TraitCategory,
  type TraitHit,
} from "./types";

function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STATES = ["CA", "TX", "FL", "NY", "PA", "IL", "OH", "GA", "NC", "MI", "CO", "VA"];
const FIRST = ["James", "Mary", "Robert", "Patricia", "John", "Jennifer", "Maria", "Wei", "Aisha", "Raj"];
const LAST = ["Smith", "Johnson", "Garcia", "Miller", "Davis", "Lopez", "Lee", "Nguyen", "Patel", "Kim"];
const NOTE = "Withheld for residents of CO, TX, VA and other states under state privacy laws, so counts are lower than the trait's national size.";

type T = { code: string; label: string; domain: string; p: number; note?: string };
const PERSON_TRAITS: T[] = [
  { code: "household.is_home_owner=true", label: "Homeowner", domain: "household", p: 0.62 },
  { code: "household.is_home_owner=false", label: "Renter", domain: "household", p: 0.38 },
  { code: "household.has_children_in_household=true", label: "Children in household", domain: "household", p: 0.35 },
  { code: "employment.job_level=Director", label: "Job level: Director", domain: "employment", p: 0.08 },
  { code: "employment.job_level=VP", label: "Job level: VP", domain: "employment", p: 0.04 },
  { code: "employment.job_level=C-Team", label: "Job level: C-Team", domain: "employment", p: 0.03 },
  { code: "intent.Home>Solar Energy", label: "Researching solar panels", domain: "intent", p: 0.04 },
  { code: "intent.Auto>Electric Vehicles", label: "Researching electric vehicles", domain: "intent", p: 0.05 },
  { code: "intent.Finance>Mortgages", label: "Shopping for a mortgage", domain: "intent", p: 0.03 },
  { code: "affinity.Pets>Dog Owners", label: "Dog owner", domain: "affinity", p: 0.3 },
  { code: "affinity.Outdoors>Fishing", label: "Fishing enthusiast", domain: "affinity", p: 0.08 },
  { code: "affinity.News>Conservative Talk Radio", label: "Listens to conservative talk radio", domain: "affinity", p: 0.06 },
  { code: "political.donated_political_cause_recently=true", label: "Recent political donor", domain: "political", p: 0.06 },
  { code: "religion.Christian", label: "Christian", domain: "religion", p: 0.4, note: NOTE },
];
const BUSINESS_TRAITS: T[] = [
  { code: "techstack.Salesforce", label: "Uses Salesforce", domain: "techstack", p: 0.08 },
  { code: "techstack.HubSpot", label: "Uses HubSpot", domain: "techstack", p: 0.1 },
  { code: "techstack.AWS", label: "Uses AWS", domain: "techstack", p: 0.15 },
  { code: "hiring.Hiring Engineers", label: "Hiring Engineers", domain: "hiring", p: 0.04 },
  { code: "industry.Software", label: "Industry: Software", domain: "industry", p: 0.1 },
  { code: "industry.Construction", label: "Industry: Construction", domain: "industry", p: 0.1 },
];

// What the build makes from each record, plus an income range as a delivery might send it. They
// are worked out from the record, so the random sequence above (and every other count) is unchanged.
const made = (code: string, label: string, domain: string): T => ({ code, label, domain, p: 0 });
const AGE_GROUPS: [number, number][] = [[18, 20], [21, 24], ...Array.from({ length: 12 }, (_, i): [number, number] => [25 + i * 5, 29 + i * 5]), [85, 999]];
const ageText = ([a, b]: [number, number], to: string) => (b === 999 ? (to === "-" ? `${a}+` : `${a} and over`) : `${a}${to}${b}`);
const INCOMES = ["Under $25,000", "$25,000 - $49,999", "$50,000 - $74,999", "$75,000 - $99,999", "$100,000 - $149,999", "$150,000 - $249,999", "$250,000+"];
const SIZES = ["1-9", "10-49", "50-199", "200-999", "1000+"];
const PERSON_MADE: T[] = [
  ...AGE_GROUPS.slice(1).map((g) => made(`demographic.age=${ageText(g, "-")}`, `Age: ${ageText(g, " to ")}`, "demographic")),
  ...["Female", "Male"].map((v) => made(`demographic.gender=${v}`, `Gender: ${v}`, "demographic")),
  ...INCOMES.map((v) => made(`household.income_range=${v}`, `Household income: ${v}`, "household")),
];
const BUSINESS_MADE: T[] = SIZES.map((v) => made(`about.employees=${v}`, `Employees: ${v}`, "about"));

// More of what a full delivery holds, so every kind of filter can be tried: [domain, name, title,
// values ("" title: each value is its own label), the share of records with one]. Who has which
// is worked out from the record's number.
type Field = [string, string, string, string[], number];
const YEARS = ["2021", "2022", "2023", "2024", "2025", "2026"];
const PERSON_FIELDS: Field[] = [
  ["household", "net_worth", "Net worth", ["Under $50,000", "$50,000 - $99,999", "$100,000 - $249,999", "$250,000 - $499,999", "$500,000 - $999,999", "$1,000,000+"], 0.8],
  ["household", "home_value", "Home value", ["Under $150,000", "$150,000 - $299,999", "$300,000 - $499,999", "$500,000 - $749,999", "$750,000+"], 0.6],
  ["financial", "credit_rating_range", "Credit rating", ["Under 550", "550 - 599", "600 - 649", "650 - 699", "700 - 749", "750 - 799", "800+"], 0.7],
  ["financial", "number_donations", "Number of donations", ["1", "2", "3", "4", "5", "6"], 0.3],
  ["demographic", "marital_status", "Marital status", ["Married", "Single"], 0.85],
  ["demographic", "education", "Education", ["High school", "Some college", "College degree", "Graduate degree"], 0.75],
  ["demographic", "language_spoken", "Language", ["English", "Spanish", "Vietnamese", "Hindi", "Korean", "Tagalog", "Arabic", "French", "German", "Polish"], 0.7],
  ["lifestyle", "golf", "", ["Golf"], 0.09], ["lifestyle", "gardening", "", ["Gardening"], 0.21], ["lifestyle", "cooking", "", ["Cooking"], 0.27],
  ["lifestyle", "travel", "", ["Travel"], 0.24], ["lifestyle", "fitness", "", ["Fitness"], 0.22], ["lifestyle", "camping_hiking", "", ["Camping and hiking"], 0.13],
  ["content", "magazine_subscriptions", "Magazine subscriptions", ["1", "2", "3", "4", "5"], 0.4],
  ["contact", "has_email", "", ["Has an email address"], 0], ["contact", "has_phone", "", ["Has a phone number"], 0],
  ["contact", "phone_type", "Phone type", ["Mobile", "Landline", "VoIP"], 0.9], ["contact", "phone_last_seen", "Phone last seen", YEARS, 0.9],
  ["contact", "email_last_seen", "Email last seen", YEARS, 0.9],
  ["location", "area_type", "Area type", ["Urban", "Suburban", "Rural"], 0.97], ["location", "mail_delivery", "Mail delivery", ["Confirmed", "Not confirmed"], 0.95],
];
const BUSINESS_FIELDS: Field[] = [
  ["about", "revenue_range", "Revenue", ["Under $1M", "$1M - $5M", "$5M - $10M", "$10M - $50M", "$50M - $100M", "$100M+"], 0.8],
  ["about", "founded", "Founded", ["1995", "2001", "2008", "2012", "2016", "2019", "2022"], 0.7],
  ["digital", "monthly_traffic", "Monthly web traffic", ["0 to 999", "1,000 to 9,999", "10,000 to 99,999", "100,000+"], 0.8],
  ["digital", "monthly_google_adspend", "Google ad spend", ["Under $1,000", "$1,000 - $4,999", "$5,000 - $24,999", "$25,000+"], 0.4],
  ["funding", "last_funding_type", "Last funding", ["Seed", "Series A", "Series B", "Private equity"], 0.2],
  ["contact", "has_email", "", ["Has an email address"], 0], ["contact", "has_phone", "", ["Has a phone number"], 0],
];
const fieldCode = ([d, n, title]: Field, v: string) => (title ? `${d}.${n}=${v}` : `${d}.${n}=true`);
const fieldTraits = (fields: Field[]) => fields.flatMap((f) => f[3].map((v) => made(fieldCode(f, v), f[2] ? `${f[2]}: ${v}` : v, f[0])));
function addFields(fields: Field[], key: number, set: Set<string>) {
  fields.forEach((f, i) => {
    const h = Math.imul((key + 1) * 2654435 + i * 97003, 1103515245) >>> 8;
    if ((h % 1000) / 1000 < f[4]) set.add(fieldCode(f, f[3][(h >>> 10) % f[3].length]));
  });
}

// A fixed share of records "have" an email / a phone (real drives use bitmaps).
const hasEmail = (key: number) => key % 7 !== 0;
const hasPhone = (key: number) => key % 4 !== 0;

interface Rec { key: number; row: Row; traits: Set<string> }

function build(entity: Entity, n: number, traits: T[], seed: number): Rec[] {
  const r = rng(seed);
  const out: Rec[] = [];
  for (let key = 0; key < n; key++) {
    const state = STATES[Math.floor(r() * STATES.length)];
    const zip = String(10000 + STATES.indexOf(state) * 1800 + Math.floor(r() * 5) * 37).padStart(5, "0");
    const set = new Set<string>([`geo.state=${state}`, `geo.zip5=${zip}`, `geo.county=${state}:County ${1 + Math.floor(r() * 3)}`]);
    for (const t of traits) {
      if (t.note && ["CO", "TX", "VA"].includes(state)) continue; // withheld, as in the real build
      if (r() < t.p) set.add(t.code);
    }
    if (set.has("household.is_home_owner=true")) set.delete("household.is_home_owner=false");
    const first = FIRST[Math.floor(r() * FIRST.length)];
    const last = LAST[Math.floor(r() * LAST.length)];
    const row: Row =
      entity === "person"
        ? { first_name: first, last_name: last, city: `${state} City`, state, zip5: zip,
            birth_year: 1940 + Math.floor(r() * 66), email_1: `${first}.${last}${key}@example.com`.toLowerCase(),
            phone_1: `${200 + Math.floor(r() * 700)}555${String(Math.floor(r() * 10000)).padStart(4, "0")}` }
        : { name: `${last} Holdings ${key}`, city: `${state} City`, state, zip5: zip,
            website: `www.biz${key}.example.com`, email_1: `info@biz${key}.example.com`,
            phone_1: `${200 + Math.floor(r() * 700)}555${String(Math.floor(r() * 10000)).padStart(4, "0")}` };
    if (entity === "person") {
      const age = 2026 - Number(row.birth_year);
      set.add(`demographic.age=${ageText(AGE_GROUPS.find(([a, b]) => age >= a && age <= b)!, "-")}`);
      set.add(`demographic.gender=${(key * 7) % 13 < 6 ? "Male" : "Female"}`);
      if (key % 9) set.add(`household.income_range=${INCOMES[(key * 11) % INCOMES.length]}`);
      addFields(PERSON_FIELDS, key, set);
    } else set.add(`about.employees=${SIZES[[0, 0, 0, 1, 0, 1, 2, 0, 3, 1, 0, 4][(key * 5) % 12]]}`);
    if (entity === "business") addFields(BUSINESS_FIELDS, key, set);
    if (hasEmail(key)) set.add("contact.has_email=true");
    if (hasPhone(key)) set.add("contact.has_phone=true");
    out.push({ key, row, traits: set });
  }
  return out;
}

const DATA: Record<Entity, Rec[]> = {
  person: build("person", 4000, PERSON_TRAITS, 7),
  business: build("business", 400, BUSINESS_TRAITS, 8),
};
const EMPLOYER = new Map<number, number>(DATA.person.filter((_, i) => i % 3 === 0).map((p) => [p.key, p.key % 400]));

function catalog(entity: Entity): TraitHit[] {
  const list = entity === "person" ? [...PERSON_TRAITS, ...PERSON_MADE, ...fieldTraits(PERSON_FIELDS)] : [...BUSINESS_TRAITS, ...BUSINESS_MADE, ...fieldTraits(BUSINESS_FIELDS)];
  const counts = new Map<string, number>();
  for (const rec of DATA[entity]) for (const c of rec.traits) counts.set(c, (counts.get(c) ?? 0) + 1);
  const base = list.map((t) => ({ code: t.code, label: t.label, domain: t.domain, availability_note: t.note ?? null }));
  const geo = [...counts.keys()].filter((c) => c.startsWith("geo.")).map((c) => {
    const [name, value] = c.slice(4).split("=");
    return { code: c, label: `${name === "zip5" ? "ZIP" : name[0].toUpperCase() + name.slice(1)}: ${value}`, domain: "geo", availability_note: null };
  });
  return [...base, ...geo].map((t) => ({ ...t, size: counts.get(t.code) ?? 0, score: 0 }));
}
const CATALOG: Record<Entity, TraitHit[]> = { person: catalog("person"), business: catalog("business") };

const optouts: (Omit<OptOutEntry, "index"> & { key: number; ident: string })[] = [];
const deleted = new Set<string>(); // export file names deleted from the (pretend) exports folder
const IDLE_LIMIT = 900;
let idleLimit = IDLE_LIMIT;
let lastUse = Date.now();
/** Tests only: a shorter idle limit for the auto-lock warning (seconds; no argument resets it). */
export function setMockIdleLimit(seconds = IDLE_LIMIT) {
  idleLimit = seconds;
  lastUse = Date.now();
}
const saved: SavedAudience[] = [];
const presets: ExportPreset[] = [];
const optoutLog: OptOutLogEntry[] = [];
const logOptout = (e: Omit<OptOutLogEntry, "time">) => optoutLog.push({ time: new Date().toISOString().slice(0, 19) + "Z", ...e });
const words = (v: string | null | undefined) => (v ?? "").split(/\s+/).filter(Boolean).join(" ");

/** Same rules as the core's check_layout. */
function checkLayout(layout: ColumnLayout | null): ColumnLayout | null {
  if (layout == null) return null;
  const bad = (m: string) => new ApiError("INVALID", m);
  if (typeof layout !== "object" || Array.isArray(layout) || Object.keys(layout).some((k) => !["columns", "pinned", "widths"].includes(k)))
    throw bad("A column layout has only columns, pinned and widths");
  const nameOk = (c: unknown) => typeof c === "string" && c.length > 0 && c.length <= 64;
  const out: ColumnLayout = {};
  for (const k of ["columns", "pinned"] as const) {
    const v = layout[k];
    if (v == null) continue;
    if (!Array.isArray(v) || v.length > 200 || !v.every(nameOk)) throw bad(`Layout ${k} must be a list of column names`);
    out[k] = v;
  }
  const w = layout.widths;
  if (w != null) {
    if (typeof w !== "object" || Array.isArray(w) || Object.keys(w).length > 200 || !Object.keys(w).every(nameOk)
        || !Object.values(w).every((px) => Number.isInteger(px) && px >= 40 && px <= 800))
      throw bad("Layout widths must be column names with 40 to 800 pixels");
    out.widths = w;
  }
  return Object.keys(out).length ? out : null;
}
const exportLog: (ExportLogEntry & { picked?: boolean })[] = [];
let unlocked = false;
let passphrase = "demo";
let cancelRequested = false;
let exportRunning = false;
const lockHandlers = new Set<(r: LockReason) => void>();
// Browser preview only: add ?slow to the address to stretch every wait (to see loading states).
const SLOW = typeof location !== "undefined" && new URLSearchParams(location.search).has("slow") ? 9 : 1;
const delay = <V>(v: V, ms = 120) => new Promise<V>((res) => setTimeout(() => res(v), ms * SLOW));

function need() {
  if (!unlocked) throw new ApiError("LOCKED", "Locked");
  lastUse = Date.now();
}

function resolve(a: Audience): Rec[] {
  const recs = DATA[a.entity];
  const known = new Set(CATALOG[a.entity].map((t) => t.code));
  const run = (entity: Entity, expr: string | null): Set<number> => {
    const all = () => new Set(DATA[entity].map((r) => r.key));
    if (!expr) return all();
    let node;
    try {
      node = parse(expr);
    } catch (e) {
      throw new ApiError("BAD_EXPRESSION", (e as Error).message);
    }
    const cat = new Set(CATALOG[entity].map((t) => t.code));
    for (const c of refs(node)) if (!cat.has(c)) throw new ApiError("UNKNOWN_TRAIT", `Unknown trait: ${c}`);
    return evaluate(node, (code) => new Set(DATA[entity].filter((r) => r.traits.has(code)).map((r) => r.key)), all);
  };
  void known;
  let keys = run(a.entity, a.expr);
  if (a.employer_expr) {
    if (a.entity !== "person") throw new ApiError("INVALID", "An employer filter only applies to people");
    const biz = run("business", a.employer_expr);
    keys = new Set([...keys].filter((k) => EMPLOYER.has(k) && biz.has(EMPLOYER.get(k)!)));
  }
  const out = new Set(optouts.filter((o) => o.entity === a.entity).map((o) => o.key));
  return recs.filter((r) => keys.has(r.key) && !out.has(r.key));
}

function describe(a: Audience): string {
  const parts = [a.expr, a.employer_expr && `works at a business where ${a.employer_expr}`].filter(Boolean);
  return `${a.entity === "person" ? "People" : "Businesses"}: ${parts.length ? parts.join(" AND ") : "everyone"}`;
}

export const MOCK_LAYOUTS = [
  { name: "standard", label: "Full records", summary: "One row per record with the columns you choose, up to {k} emails and phones each." },
  { name: "emails", label: "Email list", summary: "One row per email address (up to {k} per record), each address once, with name and place." },
  { name: "phones", label: "Phone list", summary: "One row per phone number (up to {k} per record), each number once, with name and place." },
  { name: "mailing", label: "Mailing list", summary: "One row per postal address: one letter per household, with how many of the audience live there." },
  { name: "meta", label: "Meta upload (hashed)", summary: "Meta customer-list file: up to 3 emails and 3 phones per record, names and place, every value SHA-256 hashed." },
  { name: "google", label: "Google Ads upload (hashed)", summary: "Google Customer Match file: up to 3 emails and 3 phones per record and names, SHA-256 hashed; country and ZIP in plain text." },
  { name: "maids_meta", label: "Meta upload (mobile ad IDs)", summary: "Meta customer-list file of mobile advertiser IDs (MADID): up to {k} per person, each ID once.", entities: ["person"], needs: "maid" },
  { name: "maids_google", label: "Google Ads upload (mobile ad IDs)", summary: "Google Customer Match mobile device ID list: up to {k} per person, each ID once.", entities: ["person"], needs: "maid" },
];

import thesaurusDoc from "../../../../engine/audience_engine/thesaurus.json";
const THESAURUS: Record<string, string[]> = thesaurusDoc.words;
const MOCK_STOP = new Set(["the", "of", "in", "and", "or", "for", "to", "who", "with", "people", "that", "are", "is", "on", "at", "by"]);
/** Levenshtein distance, or limit + 1 once it is larger (as in the core). */
export function editDistance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (Math.min(...cur) > limit) return limit + 1;
    prev = cur;
  }
  return prev[b.length];
}

export const mockApi: Api = {
  findDrives: () => delay([{ path: "/Volumes/T7/AUDIENCE", label: "T7 (mock data)" }]),
  unlock: async (_drive, given) => {
    await delay(null, 400);
    if (given !== passphrase) throw new ApiError("WRONG_PASSPHRASE", passphrase === "demo" ? "Wrong passphrase (the mock passphrase is: demo)" : "Wrong passphrase");
    unlocked = true;
    return mockApi.info();
  },
  lock: async () => {
    unlocked = false;
    lockHandlers.forEach((h) => h("user"));
  },
  info: async () => {
    need();
    return { people: DATA.person.length, businesses: DATA.business.length, build_date: "2026-12-13", snapshot_id: "mock",
             schema_version: 1, low_memory_mode: false, opt_outs: optouts.filter((o) => o.matched).length, synthetic: true,
             warnings: [], drive: "/Volumes/T7/AUDIENCE", app_version: "0.1.0",
             export_layouts: MOCK_LAYOUTS, contact_kinds: ["email", "maid", "phone"], employment_links: 1,
             known_limits: [
               "Nobody under 18 is included.",
               "Religion and other sensitive traits are withheld for residents of some states under state privacy laws, so their counts are lower than the trait's national size. Each such trait shows a note.",
               "Phones the vendor flags Do Not Call are left out of the drive. The flag is as of the snapshot date, so check the registers before calling or texting anyone on an export.",
             ] };
  },
  searchTraits: async (entity, query, limit = 15, includeGeo = true) => {
    need();
    // A light copy of the core's search for the browser preview: the same thesaurus file,
    // plural folding, and typo tolerance (1 edit, 2 for long words, same first letter).
    const raw = query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !MOCK_STOP.has(w));
    const texts = CATALOG[entity].map((t) => `${t.label} ${t.code}`.toLowerCase());
    const vocab = [...new Set(texts.flatMap((x) => x.split(/[^a-z0-9]+/)).filter((w) => w.length > 2))].sort();
    const fold = (w: string) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
    const terms: [string, number][] = raw.flatMap((w) => {
      const syn = THESAURUS[w] ?? THESAURUS[fold(w)];
      const own: [string, number] = [fold(w), 1];
      if (syn) return [own, ...syn.map((x): [string, number] => [fold(x), 1])];
      const f = fold(w);
      if (f.length < 4 || !/^[a-z]+$/.test(f) || vocab.some((v) => v.startsWith(f))) return [own];
      const lim = f.length <= 7 ? 1 : 2;
      return [own, ...vocab.filter((v) => v[0] === f[0] && editDistance(f, v, lim) <= lim).map((v): [string, number] => [v, 0.6])];
    });
    const hits = CATALOG[entity]
      .map((t, i) => ({ t, text: texts[i] }))
      .filter(({ t }) => includeGeo || t.domain !== "geo")
      .map(({ t, text }) => {
        const score = terms.reduce((s, [w, wt]) => s + (text.includes(w) ? wt : 0), 0) * (t.domain === "geo" ? 0.3 : 1);
        return { ...t, score };
      })
      .filter((t) => t.score > 0)
      .sort((a, b) => b.score - a.score || b.size - a.size);
    return delay(hits.slice(0, limit), 60);
  },
  traitCategories: async (entity) => {
    need();
    const doms = new Map<string, Map<string, number>>();
    for (const t of CATALOG[entity]) {
      if (t.domain === "geo") continue;
      const names = doms.get(t.domain) ?? new Map<string, number>();
      names.set(traitName(t), (names.get(traitName(t)) ?? 0) + 1);
      doms.set(t.domain, names);
    }
    const out: TraitCategory[] = [...doms.keys()].sort().map((d) => {
      const names = doms.get(d)!;
      return { domain: d, traits: [...names.values()].reduce((a, b) => a + b, 0),
               names: [...names.keys()].sort().map((name) => ({ name, traits: names.get(name)! })) };
    });
    return delay(out, 40);
  },
  browseTraits: async (entity, domain, { name, filter = "", sort = "size", offset = 0, limit = 100 } = {}) => {
    need();
    if (domain === "geo" || !CATALOG[entity].some((t) => t.domain === domain)) throw new ApiError("INVALID", `Unknown category: ${domain}`);
    if (limit < 1 || limit > 500 || offset < 0) throw new ApiError("INVALID", "offset must be 0 or more and limit 1 to 500");
    const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = CATALOG[entity].filter((t) => t.domain === domain && (!name || traitName(t) === name)
      && words.every((w) => `${t.label} ${t.code}`.toLowerCase().includes(w)));
    hits.sort(sort === "size" ? (a, b) => b.size - a.size || (a.code < b.code ? -1 : 1)
      : (a, b) => (a.label.toLowerCase() < b.label.toLowerCase() ? -1 : a.label.toLowerCase() > b.label.toLowerCase() ? 1 : a.code < b.code ? -1 : 1));
    const items: BrowseItem[] = hits.slice(offset, offset + limit).map((t) => ({ code: t.code, label: t.label, domain: t.domain,
      name: traitName(t), size: t.size, availability_note: t.availability_note }));
    return delay({ total: hits.length, items }, 60);
  },
  listPlaces: async (entity, level: PlaceLevel, parent) => {
    need();
    return CATALOG[entity]
      .filter((t) => t.code.startsWith(`geo.${level}=`))
      .filter((t) => !parent || DATA[entity].some((r) => r.traits.has(`geo.state=${parent}`) && r.traits.has(t.code)))
      .sort((a, b) => b.size - a.size);
  },
  count: async (a) => {
    need();
    const t0 = performance.now();
    const recs = resolve(a);
    const reach = { email: recs.filter((r) => hasEmail(r.key)).length, phone: recs.filter((r) => hasPhone(r.key)).length };
    return delay({ count: recs.length, ms: Math.round(performance.now() - t0), description: describe(a), reach }, 80);
  },
  preview: async (a, { limit, offset, sort, desc, reveal, matched }) => {
    need();
    const t0 = performance.now();
    let recs = resolve(a);
    if (sort) recs = [...recs].sort((x, y) => String(x.row[sort] ?? "").localeCompare(String(y.row[sort] ?? "")) * (desc ? -1 : 1));
    const rows = recs.slice(offset, offset + limit).map((r) => {
      const row = { ...r.row };
      if (a.employer_expr && EMPLOYER.has(r.key)) row.employer = String(DATA.business[EMPLOYER.get(r.key)!].row.name);
      if (matched) row._matched = a.expr ? [...refs(parse(a.expr))].sort().filter((c) => r.traits.has(c)) : [];
      if (!reveal) {
        row.email_1 = maskEmail(row.email_1 as string);
        row.phone_1 = maskPhone(row.phone_1 as string);
      }
      return row;
    });
    return delay({ columns: rows[0] ? Object.keys(rows[0]).filter((c) => !c.startsWith("_")) : [], rows, total: recs.length, ms: Math.round(performance.now() - t0) });
  },
  export: async (a, { label, columns, path, layout = "standard", splitRows, dataSheet = true, maxIdentifiers = 3 }, onProgress) => {
    need();
    if (!MOCK_LAYOUTS.some((l) => l.name === layout)) throw new ApiError("INVALID", `Unknown layout '${layout}'`);
    if (layout !== "standard" && columns) throw new ApiError("INVALID", "Columns can only be chosen for full records");
    const spec = MOCK_LAYOUTS.find((l) => l.name === layout);
    if (spec && "entities" in spec && spec.entities && !spec.entities.includes(a.entity))
      throw new ApiError("INVALID", `The ${spec.label} format is only for people`);
    if (columns && columns.length === 0) throw new ApiError("INVALID", "Choose at least one column");
    if (splitRows !== undefined && (!Number.isInteger(splitRows) || splitRows < 1)) throw new ApiError("INVALID", "Rows per file must be a whole number of at least 1");
    if (path && !path.toLowerCase().endsWith(".csv")) throw new ApiError("INVALID", "The export file name must end in .csv");
    const recs = resolve(a);
    const total = recs.length;
    cancelRequested = false;
    exportRunning = true;
    try {
      for (let done = 0; done < total; done += Math.max(1, Math.ceil(total / 5))) {
        onProgress?.(done, total);
        await delay(null, 150);
        if (cancelRequested) throw new ApiError("CANCELLED", "Export stopped. No file was kept.");
      }
    } finally {
      exportRunning = false;
    }
    onProgress?.(total, total);
    // Rows per layout, roughly as the core writes them.
    const k = layout === "meta" || layout === "google" ? 3 : maxIdentifiers;
    void k; // the mock has one email and one phone per record
    const rows = layout === "emails" ? recs.filter((r) => r.row.email_1).length
      : layout === "phones" ? recs.filter((r) => r.row.phone_1).length
      : layout.startsWith("maids") ? Math.round(total * 0.45)
      : total;
    const safe = label.replace(/[^A-Za-z0-9 ._-]+/g, "").trim().replace(/ /g, "-") || "audience";
    const out = path ?? `/Volumes/T7/AUDIENCE/exports/${safe}-2026-12-13.csv`;
    const stem = out.replace(/\.csv$/i, "");
    const parts = splitRows ? Math.max(1, Math.ceil(rows / splitRows)) : 1;
    const paths = splitRows ? Array.from({ length: parts }, (_, i) => `${stem}-${String(i + 1).padStart(3, "0")}.csv`) : [out];
    const sheet = dataSheet ? `${stem}-datasheet.txt` : null;
    const base = (p: string) => p.split(/[\\/]/).pop() ?? p;
    exportLog.push({ time: new Date().toISOString().slice(0, 19) + "Z", audience: describe(a), entity: a.entity, expr: a.expr,
                     employer_expr: a.employer_expr, rows, file: base(paths[0]), columns: columns ?? null, seconds: 0.8,
                     layout, records: total, files: paths.map(base), ...(sheet ? { data_sheet: base(sheet) } : {}), picked: !!path });
    return { rows, records: total, path: paths[0], paths, data_sheet: sheet, seconds: 0.8 };
  },
  cancelExport: async () => {
    if (!exportRunning) return false;
    cancelRequested = true;
    return true;
  },
  changePassphrase: async (current, next) => {
    need();
    await delay(null, 500);
    if (current !== passphrase) throw new ApiError("WRONG_PASSPHRASE", "The current passphrase is not right");
    if ([...next].length < 12) throw new ApiError("INVALID", "Use at least 12 characters for the new passphrase (several random words are best)");
    if (next === current) throw new ApiError("INVALID", "The new passphrase is the same as the current one");
    passphrase = next;
  },
  insight: async (a) => {
    need();
    return delay(mockInsight(a), 200);
  },
  insightExport: async (a, label, path) => {
    need();
    const i = mockInsight(a);
    const safe = label.replace(/[^A-Za-z0-9 ._-]+/g, "").trim().replace(/ /g, "-") || "audience";
    const rows = i.breakdowns.reduce((n, b) => n + b.values.length, 0) + i.profile.standouts.length + i.profile.common.length;
    return delay({ path: path ?? `/Volumes/T7/AUDIENCE/exports/${safe}-insight-2026-12-13.csv`, rows }, 120);
  },
  exportLog: async (limit = 100) => {
    need();
    // on_drive: written to the drive's exports folder (not a picked place) and not deleted since.
    return delay([...exportLog].reverse().slice(0, limit).map(({ picked, ...e }) => ({ ...e, on_drive: !!e.file && !deleted.has(e.file) && !picked })), 40);
  },
  revealExport: async () => {
    need();
  },
  pickCsvFile: async () => delay("/Users/me/Downloads/optout-requests.csv", 40),
  pickExportPath: async (name) => delay(`/Users/me/Desktop/${name}`, 40),
  optoutAddPerson: async (first, last, zip5) => {
    need();
    if (!first.trim() || !last.trim() || !/^\d{1,5}$/.test(zip5.trim()))
      throw new ApiError("INVALID", "A name opt-out needs a first name, a last name and a 5-digit ZIP");
    const zip = zip5.trim().padStart(5, "0");
    const m = DATA.person.filter((r) => String(r.row.first_name).toLowerCase() === first.trim().toLowerCase()
      && String(r.row.last_name).toLowerCase() === last.trim().toLowerCase() && r.row.zip5 === zip);
    const now = new Date().toISOString().slice(0, 19);
    const ident = `${first.trim()} ${last.trim()} ${zip}`;
    for (const r of m) if (!optouts.some((o) => o.entity === "person" && o.key === r.key && o.kind === "name" && o.ident === ident))
      optouts.push({ entity: "person", kind: "name", value_masked: "(name)", added_at: now, matched: true, key: r.key, ident });
    if (!m.length) optouts.push({ entity: "person", kind: "name", value_masked: "(name)", added_at: now, matched: false, key: -1, ident });
    logOptout({ action: "added", entity: "person", kind: "name", value_masked: "(name)", records: m.length });
    return delay({ matched: m.length });
  },
  optoutImport: async (entity) => {
    need();
    // The browser preview can't read files: pretend the CSV held the first two emails.
    let matched = 0;
    for (const r of DATA[entity].slice(0, 2)) matched += (await mockApi.optoutAdd(entity, "email", String(r.row.email_1))).matched;
    optoutLog.splice(-2, 2);  // one line for the whole import, as in the core
    logOptout({ action: "imported", entity, kind: "csv", value_masked: "optout-requests.csv", records: matched, rows: 2 });
    return { matched, rows: 2 };
  },
  optoutAdd: async (entity, kind, value) => {
    need();
    const v = kind === "email" ? value.trim().toLowerCase() : value.replace(/\D/g, "").slice(-10);
    const matches = DATA[entity].filter((r) => (kind === "email" ? r.row.email_1 === v : r.row.phone_1 === v));
    const now = new Date().toISOString().slice(0, 19);
    const masked = kind === "email" ? maskEmail(v)! : maskPhone(v)!;
    for (const m of matches) if (!optouts.some((o) => o.entity === entity && o.key === m.key && o.kind === kind && o.ident === v))
      optouts.push({ entity, kind, value_masked: masked, added_at: now, matched: true, key: m.key, ident: v });
    if (!matches.length) optouts.push({ entity, kind, value_masked: masked, added_at: now, matched: false, key: -1, ident: v });
    logOptout({ action: "added", entity, kind, value_masked: masked, records: matches.length });
    return delay({ matched: matches.length });
  },
  optoutList: async () => {
    need();
    return { entries: optouts.map(({ key: _k, ident: _i, ...e }, index) => ({ ...e, index })).reverse(), total: optouts.length };
  },
  optoutRemove: async (index, addedAt, reason) => {
    need();
    if (!reason.trim()) throw new ApiError("INVALID", "Say why the opt-out is being removed");
    const e = optouts[index];
    if (!e || e.added_at !== addedAt) throw new ApiError("INVALID", "The opt-out list has changed: reload it and try again");
    const out = (list: typeof optouts) => new Set(list.filter((o) => o.key >= 0).map((o) => `${o.entity}:${o.key}`)).size;
    const before = out(optouts);
    const keep = optouts.filter((o) => !(o.entity === e.entity && o.kind === e.kind && o.ident === e.ident));
    optouts.splice(0, optouts.length, ...keep);
    const records = before - out(optouts);
    logOptout({ action: "removed", entity: e.entity, kind: e.kind, value_masked: e.value_masked, added_at: e.added_at,
                records, reason: reason.trim() });
    return delay({ restored: records });
  },
  deleteExports: async (files) => {
    need();
    if (files.some((f) => /[\\/:]/.test(f) || f.startsWith(".") || !/\.(csv|txt)$/i.test(f)))
      throw new ApiError("INVALID", "Only exported files in the drive's exports folder can be deleted");
    const known = new Set(exportLog.flatMap((e) => [...(e.files ?? [e.file ?? ""]), e.data_sheet ?? ""]));
    let n = 0;
    for (const f of files) if (known.has(f) && !deleted.has(f)) { deleted.add(f); n++; }
    return delay({ deleted: n });
  },
  idleLeft: async () => {
    if (!unlocked) return null;
    const left = Math.max(0, Math.round(idleLimit - (Date.now() - lastUse) / 1000));
    if (left === 0) {
      unlocked = false;
      lockHandlers.forEach((h) => h("idle"));
      return null;
    }
    return left;
  },
  keepAlive: async () => {
    need();
  },
  savedList: async () => {
    need();
    return [...saved].sort((a, b) => a.name.localeCompare(b.name));
  },
  savedPut: async (name, a) => {
    need();
    const i = saved.findIndex((s) => s.name === name);
    const old = i >= 0 ? saved[i] : undefined;
    if (i >= 0) saved.splice(i, 1);
    // Saving a view again keeps its note, folder and column layout.
    saved.push({ ...a, name, saved_at: new Date().toISOString().slice(0, 19),
                 ...(old?.note ? { note: old.note } : {}), ...(old?.folder ? { folder: old.folder } : {}),
                 ...(old?.layout ? { layout: old.layout } : {}) });
  },
  savedMeta: async (name, note, folder, layout) => {
    need();
    const e = saved.find((s) => s.name === name);
    if (!e) throw new ApiError("INVALID", `No saved view named ${name}`);
    const n = (note ?? "").trim(), f = words(folder);
    if (n.length > 1000) throw new ApiError("INVALID", "Keep the note under 1,000 characters");
    if (f.length > 60) throw new ApiError("INVALID", "Keep the folder name under 60 characters");
    const l = checkLayout(layout);
    e.note = n || undefined; e.folder = f || undefined; e.layout = l ?? undefined;
    if (!e.note) delete e.note;
    if (!e.folder) delete e.folder;
    if (!e.layout) delete e.layout;
    return delay(undefined, 30);
  },
  presetList: async () => {
    need();
    return delay([...presets].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase())), 30);
  },
  presetPut: async (name, entity, settings) => {
    need();
    const n = words(name);
    if (!n) throw new ApiError("INVALID", "A preset needs a name");
    if (n.length > 80) throw new ApiError("INVALID", "Keep the preset name under 80 characters");
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new ApiError("INVALID", "Preset settings must be an object");
    if (JSON.stringify(settings).length > 8000) throw new ApiError("INVALID", "Preset settings are too large");
    const i = presets.findIndex((p) => p.name === n);
    if (i >= 0) presets.splice(i, 1);
    presets.push({ name: n, entity, settings, saved_at: new Date().toISOString().slice(0, 19) + "Z" });
    return delay(undefined, 30);
  },
  presetDelete: async (name) => {
    need();
    const i = presets.findIndex((p) => p.name === name);
    if (i >= 0) presets.splice(i, 1);
    return delay(i >= 0, 30);
  },
  optoutLog: async (limit = 100) => {
    need();
    return delay([...optoutLog].reverse().slice(0, limit), 30);
  },
  savedDelete: async (name) => {
    need();
    const i = saved.findIndex((s) => s.name === name);
    if (i >= 0) saved.splice(i, 1);
    return i >= 0;
  },
  onLocked: (h) => {
    lockHandlers.add(h);
    return () => lockHandlers.delete(h);
  },
};

export const mockSummary = `${compact(DATA.person.length)} fake people, ${compact(DATA.business.length)} fake businesses`;

// Insight, following the core's rules (docs/app-api.md, `insight`): state from place traits,
// fixed bands for age and gender, a trait profile of standouts (index above 100, not part of
// the definition) and the most common traits. The mock profiles everyone (sample_every 1).
const AGE = ["18-24", "25-34", "35-44", "45-54", "55-64", "65-74", "75+", "Unknown"];
function ageBand(birth: unknown): string {
  if (typeof birth !== "number") return "Unknown";
  const age = 2026 - birth;
  if (age < 18) return "Unknown";
  if (age >= 75) return "75+";
  return AGE.find((b) => { const [lo, hi] = b.split("-").map(Number); return age >= lo && age <= hi; }) ?? "Unknown";
}
/** Traits made from the record itself; the core's profiles leave them out too. */
const FROM_RECORD = /^(demographic\.(age|gender)|about\.employees|contact\.has_(email|phone))=/;
function mockInsight(a: Audience): Insight {
  const recs = resolve(a);
  const all = DATA[a.entity];
  const tally = (list: Rec[], f: (r: Rec) => string) => {
    const m = new Map<string, number>();
    for (const r of list) m.set(f(r), (m.get(f(r)) ?? 0) + 1);
    return m;
  };
  const dim = (dimension: string, label: string, f: (r: Rec) => string, fixed?: string[]) => {
    const inA = tally(recs, f);
    const inAll = tally(all, f);
    let values = (fixed ?? [...inAll.keys()]).map((value) => ({ value, count: inA.get(value) ?? 0, everyone: inAll.get(value) ?? 0 }));
    if (!fixed) {
      values = values.filter((v) => v.count > 0)
        .sort((x, y) => (x.value === "Unknown" ? 1 : 0) - (y.value === "Unknown" ? 1 : 0) || y.count - x.count || x.value.localeCompare(y.value));
    }
    return { dimension, label, values };
  };
  const state = (r: Rec) => String(r.row.state ?? "Unknown");
  const breakdowns = a.entity === "person"
    ? [dim("state", "State", state), dim("age", "Age", (r) => ageBand(r.row.birth_year), AGE),
       dim("gender", "Gender", (r) => (r.traits.has("demographic.gender=Female") ? "Female" : "Male"), ["Female", "Male", "Other", "Unknown"])]
    : [dim("state", "State", state),
       dim("industry", "Industry", (r) => [...r.traits].find((c) => c.startsWith("industry."))?.slice(9) ?? "Unknown")];
  const na = recs.length;
  const nb = all.length;
  const minCount = Math.max(10, Math.floor(na / 50));
  const defined = new Set([...(a.expr ? refs(parse(a.expr)) : [])]);
  const traits = CATALOG[a.entity].filter((t) => t.domain !== "geo" && !t.availability_note && !FROM_RECORD.test(t.code));
  const items: InsightTrait[] = [];
  if (na >= 100) {
    const inA = new Map<string, number>();
    for (const r of recs) for (const c of r.traits) inA.set(c, (inA.get(c) ?? 0) + 1);
    for (const t of traits) {
      const c = inA.get(t.code) ?? 0;
      if (c >= minCount) items.push({ code: t.code, label: t.label, domain: t.domain, count: c, everyone: t.size, in_definition: defined.has(t.code) });
    }
  }
  const standouts = items.filter((t) => !t.in_definition && t.count * nb > t.everyone * na)
    .sort((x, y) => y.count * x.everyone - x.count * y.everyone || y.count - x.count || x.code.localeCompare(y.code)).slice(0, 20);
  const common = [...items].sort((x, y) => y.count - x.count || x.code.localeCompare(y.code)).slice(0, 10);
  return { entity: a.entity, count: na, everyone: nb, breakdowns,
           profile: { sample_every: 1, audience: na, everyone: nb, min_count: minCount, too_small: na < 100, standouts, common } };
}

/** The mock has no trait names: "household.is_home_owner=true" -> "is_home_owner", else "segment". */
function traitName(t: { code: string; domain: string }): string {
  const rest = t.code.slice(t.domain.length + 1);
  return rest.includes("=") ? rest.split("=")[0] : "segment";
}
