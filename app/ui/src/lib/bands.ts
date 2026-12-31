// Number groups ("Age: 35 to 39", "$75,000 - $99,999", "250K+"): reading them from the drive's
// own trait labels, choosing the ones a range covers, and reading a range from plain words.
// It only ever picks ordinary traits; a rule made here is the same any-of rule as by hand.
import type { BrowseItem, BrowseOptions, Entity, TraitHit } from "../api";

export interface Band { trait: TraitHit; lo: number; hi: number }
/** One trait group whose values are number groups, lowest first. */
export interface Ladder { key: string; title: string; money: boolean; bands: Band[] }

const UNIT: Record<string, number> = { "": 1, k: 1e3, thousand: 1e3, m: 1e6, mm: 1e6, mil: 1e6, million: 1e6, b: 1e9, bn: 1e9, billion: 1e9 };
const N = "\\$?\\s*(\\d+(?:\\.\\d+)?)\\s*(k|thousand|mm|mil|million|m|bn|billion|b)?(?![a-z0-9])";
const num = (d: string, unit?: string) => parseFloat(d) * UNIT[(unit ?? "").toLowerCase()];

/** "50-75K": the unit belongs to both ends. */
function pair(a: string, au: string | undefined, b: string, bu: string | undefined): [number, number] | null {
  let lo = num(a, au);
  const hi = num(b, bu);
  if (!au && bu && parseFloat(a) < 1000 && num(a, bu) <= hi) lo = num(a, bu);
  return lo <= hi ? [lo, hi] : null;
}

const clean = (s: string) => s.toLowerCase().replace(/(\d),(?=\d{3}(?!\d))/g, "$1").replace(/[–—]/g, "-").replace(/_/g, " ").replace(/\s+/g, " ").trim();
const TAIL = /\s*(?:years?(?: old| of age)?|yrs?|yo|employees?|people|staff|usd|dollars|per year|a year|annually|\/ ?(?:yr|year))\.?$/;
const RANGE = new RegExp(`^${N}\\s*(?:-|to|through|thru)\\s*${N}$`);
const UP = new RegExp(`^(?:(?:over|above|more than|greater than|at least|from|>=?)\\s*${N}|${N}\\s*(?:\\+|plus|(?:and|or) (?:over|above|older|up|more|greater|higher)))$`);
const DOWN = new RegExp(`^(?:(?:under|below|less than|up to|<=?)\\s*${N}|${N}\\s*(?:and|or) (?:under|below|younger|less|lower))$`);
const ONE = new RegExp(`^${N}$`);

/** The numbers a trait value stands for, or null when it isn't one ("Unknown"). */
export function parseBand(value: string): [number, number] | null {
  const s = clean(value).replace(/^[a-z0-9]{1,2}[:.)]\s+(?=\S)/, "").replace(TAIL, "").replace(/(\d)\s?%/g, "$1").trim();
  const neg = /^(-?[\d.]+)(?: to (-?[\d.]+))?$/.exec(s); // "-5 to -1": growth can be negative
  if (neg && s.includes("-")) { const a = Number(neg[1]), b = Number(neg[2] ?? neg[1]); return a <= b ? [a, b] : null; }
  let m = RANGE.exec(s);
  if (m) return pair(m[1], m[2], m[3], m[4]);
  if ((m = UP.exec(s))) return [num(m[1] ?? m[3], m[2] ?? m[4]), Infinity];
  if ((m = DOWN.exec(s))) return [0, num(m[1] ?? m[3], m[2] ?? m[4])];
  if ((m = ONE.exec(s))) { const v = num(m[1], m[2]); return [v, v]; }
  return null;
}

/** "demographic.age=35-39" -> "demographic.age"; null for a code without a group. */
export const groupKey = (code: string): string | null => { const i = code.indexOf("="); return i > 0 && !code.startsWith("geo.") ? code.slice(0, i) : null; };
const valueText = (t: { code: string; label: string }) => { const i = t.label.indexOf(": "); return i > 0 ? t.label.slice(i + 2) : t.label; };
const bandOf = (t: { code: string; label: string }) => parseBand(valueText(t)) ?? parseBand(t.code.slice(t.code.indexOf("=") + 1));
const pretty = (s: string) => { const t = s.replace(/_/g, " ").trim(); return t.charAt(0).toUpperCase() + t.slice(1); };

/** The ladder in one trait group, or null when its values aren't number groups. */
export function ladder(items: TraitHit[]): Ladder | null {
  const key = items.length ? groupKey(items[0].code) : null;
  if (!key) return null;
  const bands: Band[] = [];
  for (const t of items) {
    const b = groupKey(t.code) === key ? bandOf(t) : null;
    if (b) bands.push({ trait: t, lo: b[0], hi: b[1] });
  }
  if (bands.length < 2 || bands.length * 2 < items.length) return null;
  bands.sort((a, b) => a.lo - b.lo || a.hi - b.hi);
  const label = bands[0].trait.label;
  const at = label.indexOf(": ");
  return { key, title: at > 0 ? label.slice(0, at) : pretty(key.slice(key.indexOf(".") + 1)),
           money: bands.some((b) => b.trait.label.includes("$")) || /income|worth|revenue|salary|home_value/.test(key), bands };
}

/** The bands closest to a range: every one that shares more than its very edge with it, so
 *  "35 to 50" stops at 45-49 rather than taking in 51 to 54. `exact`: they fit it exactly. */
export function cover(l: Ladder, lo: number, hi: number): { from: number; to: number; exact: boolean } | null {
  const pick = (test: (b: Band) => boolean) => l.bands.map((b, i) => (test(b) ? i : -1)).filter((i) => i >= 0);
  let inside = pick((b) => (b.lo === b.hi ? b.lo >= lo && b.lo <= hi : b.lo < hi && b.hi > lo));
  if (!inside.length) inside = pick((b) => b.lo <= hi && b.hi >= lo); // one value, on an edge
  if (!inside.length) return null;
  const from = inside[0], to = inside[inside.length - 1];
  const near = (a: number, b: number) => a === b || Math.abs(a - b) <= Math.max(1, Math.abs(b) * 1e-4);
  const low = l.bands[0].lo, top = l.bands[l.bands.length - 1].hi;
  return { from, to, exact: near(l.bands[from].lo, Math.max(lo, low)) && near(l.bands[to].hi, Math.min(hi, top)) };
}

export function short(n: number, money: boolean): string {
  if (!money && Number.isInteger(n) && n >= 1900 && n <= 2100) return String(n); // a year
  const t = n >= 1e6 ? `${+(n / 1e6).toFixed(2)}M` : n >= 1e4 && n % 1e3 === 0 ? `${n / 1e3}K` : n.toLocaleString("en-US");
  return (money ? "$" : "") + t;
}

/** "35 to 54", "65 and over", "under $25K". */
export function rangeText(lo: number, hi: number, money: boolean): string {
  if (hi === Infinity) return lo <= 0 ? "any" : `${short(lo, money)} and over`;
  if (lo === hi) return short(lo, money);
  return lo <= 0 ? `up to ${short(hi, money)}` : `${short(lo, money)} to ${short(hi, money)}`;
}

type Chip = { code: string; label: string };
export type Run = { traits: Chip[]; label: string; key: string | null };

/** The chips of a rule, with neighbouring number groups ("Age: 35 to 39", "Age: 40 to 44")
 *  shown as one ("Age: 35 to 44"). Display only: the rule keeps every trait. */
export function runs(traits: Chip[]): Run[] {
  const out: Run[] = [];
  const done = new Set<string>();
  for (const t of traits) {
    if (done.has(t.code)) continue;
    const key = groupKey(t.code);
    const l = key ? ladder(traits.filter((x) => groupKey(x.code) === key) as TraitHit[]) : null;
    if (!l) { out.push({ traits: [t], label: t.label, key: key && bandOf(t) ? key : null }); done.add(t.code); continue; }
    let run: Band[] = [];
    const flush = () => {
      if (!run.length) return;
      const chips = run.map((b) => ({ code: b.trait.code, label: b.trait.label }));
      out.push({ traits: chips, key, label: chips.length === 1 ? chips[0].label : `${l.title}: ${rangeText(run[0].lo, run[run.length - 1].hi, l.money)}` });
      run = [];
    };
    for (const b of l.bands) {
      done.add(b.trait.code);
      const last = run[run.length - 1];
      // Next to each other: "39" then "40", "74,999" then "75,000", or "99K" then "100K".
      const step = last && last.hi % 1000 === 0 && b.lo % 1000 === 0 && b.lo >= 1000 ? 1000 : 1;
      if (last && b.lo - last.hi > step) flush();
      run.push(b);
    }
    flush();
  }
  return out;
}

export type Topic = "age" | "income" | "worth" | "home" | "credit" | "employees" | "revenue";
/** How a group's name says what it measures, and the words to search for it with. */
const TOPICS: Record<Topic, { name: RegExp; ask: string[] }> = {
  age: { name: /^(age|age_(range|band|group)|adult_age.*)$/, ask: ["age"] },
  income: { name: /income/, ask: ["household income", "income"] },
  worth: { name: /net_?worth/, ask: ["net worth"] },
  home: { name: /(home|property|house)_?(market_)?value/, ask: ["home value"] },
  credit: { name: /credit_(rating|score)/, ask: ["credit rating", "credit score"] },
  employees: { name: /employee|headcount|company_size/, ask: ["employees", "employee count"] },
  revenue: { name: /revenue|sales_volume|annual_sales/, ask: ["revenue"] },
};

/** What the drive offers, so tests and the app can both supply it. */
export interface Catalog {
  search(entity: Entity, query: string, limit?: number, includeGeo?: boolean): Promise<TraitHit[]>;
  browse(entity: Entity, domain: string, opts?: BrowseOptions): Promise<{ total: number; items: BrowseItem[] }>;
}
const asHit = (t: BrowseItem): TraitHit => ({ code: t.code, label: t.label, domain: t.domain, size: t.size, availability_note: t.availability_note, score: 0 });

export async function browseGroup(cat: Pick<Catalog, "browse">, entity: Entity, key: string, filter = ""): Promise<{ total: number; items: TraitHit[] }> {
  const dot = key.indexOf(".");
  const r = await cat.browse(entity, key.slice(0, dot), { name: key.slice(dot + 1), sort: "size", limit: 500, filter });
  return { total: r.total, items: r.items.map(asHit) };
}
export const loadGroup = async (cat: Pick<Catalog, "browse">, entity: Entity, key: string) => (await browseGroup(cat, entity, key)).items;

/** The drive's number groups for a topic, or for the words themselves ("donation"). */
export async function findLadder(cat: Catalog, entity: Entity, topic: Topic | null, words = ""): Promise<Ladder | null> {
  const seen = new Set<string>();
  for (const q of topic ? TOPICS[topic].ask : [words]) {
    const keys = new Map<string, number>();
    (await cat.search(entity, q, 40, false)).forEach((h, i) => { const k = groupKey(h.code); if (k && !keys.has(k)) keys.set(k, i); });
    const list = [...keys.keys()].filter((k) => !seen.has(k) && (!topic || TOPICS[topic].name.test(k.slice(k.indexOf(".") + 1))));
    // "income" alone means the household's when the drive has both.
    list.sort((a, b) => Number(/household/.test(b)) - Number(/household/.test(a)) || keys.get(a)! - keys.get(b)!);
    for (const k of list.slice(0, 4)) {
      seen.add(k);
      const l = ladder(await loadGroup(cat, entity, k));
      if (l) return l;
    }
  }
  return null;
}

/** A range read from words. `rest`: what else the words said ("women" in "women over 65"). */
export interface NumberPhrase { topic: Topic | null; lo: number; hi: number; rest: string; read: string | null; bare: boolean }

const WORDS: [RegExp, Topic, (year: number) => [number, number], Entity][] = [
  [/\b(?:seniors?|senior citizens?|elderly(?: people)?)\b/i, "age", () => [65, Infinity], "person"],
  [/\bbaby boomers?\b|\bboomers?\b/i, "age", (y) => [y - 1964, y - 1946], "person"],
  [/\bgen(?:eration)?[ -]?x(?:ers?)?\b/i, "age", (y) => [y - 1980, y - 1965], "person"],
  [/\bmillennials?\b|\bmillenials?\b|\bgen(?:eration)?[ -]?y\b/i, "age", (y) => [y - 1996, y - 1981], "person"],
  [/\bgen(?:eration)?[ -]?z(?:ers?)?\b|\bzoomers?\b/i, "age", (y) => [18, y - 1997], "person"],
  [/\byoung adults?\b/i, "age", () => [18, 34], "person"],
  [/\bmiddle[- ]aged?\b/i, "age", () => [45, 64], "person"],
  [/\b(?:six|6)[- ]figure(?:s| (?:income|earner|salar(?:y|ie))s?)?\b/i, "income", () => [100000, Infinity], "person"],
  [/\bhigh(?:er)?[- ](?:household )?(?:income|earn(?:er|ing))s?\b/i, "income", () => [150000, Infinity], "person"],
  [/\b(?:low|lower)[- ](?:household )?incomes?\b/i, "income", () => [0, 39999], "person"],
  [/\bmillionaires?\b/i, "worth", () => [1e6, Infinity], "person"],
  [/\b(?:good|excellent|high) credit(?: (?:score|rating))?\b/i, "credit", () => [700, Infinity], "person"],
  [/\bsmall(?:er)?\b(?=$|.*\b(?:business(?:es)?|compan(?:y|ies)|firms?)\b)/i, "employees", () => [1, 49], "business"],
  [/\b(?:mid|medium)[- ]?sized?\b/i, "employees", () => [50, 999], "business"],
  [/\blarge\b(?=$|.*\b(?:business(?:es)?|compan(?:y|ies)|firms?)\b)|\bbig(?= (?:business(?:es)?|compan(?:y|ies)|firms?)\b)|^enterprises?$/i, "employees", () => [1000, Infinity], "business"],
];

const ABOUT: [RegExp, Topic][] = [
  [/\b(?:household |individual |annual |yearly )*(?:incomes?|earn(?:s|ing|ings)?|salar(?:y|ies)|mak(?:e|es|ing)|paid)\b/i, "income"],
  [/\b(?:home|house|property) (?:value|values|worth)\b|\b(?:homes?|houses?|property) (?:valued|worth)(?: at)?\b/i, "home"],
  [/\bnet worth\b|\bworth\b/i, "worth"],
  [/\bcredit (?:rating|score)s?\b/i, "credit"],
  [/\b(?:employees?|staff|headcount|workers|people)\b/i, "employees"],
  [/\b(?:annual |yearly )?(?:revenues?|turnover|sales)\b/i, "revenue"],
];
const AGE = /\b(?:in (?:their|the)|age[ds]?(?: (?:of|between|from))?|years?[- ]olds?|years? of age|yrs?[- ]olds?|y\/?o|year olds?|olds?)\b/i;
const NUM = "\\$?\\s*\\d+(?:\\.\\d+)?\\s*(?:k|thousand|mm|mil|million|m|bn|billion|b)?(?![a-z0-9])";
const SPAN = new RegExp(`(?:\\b(?:between|from)\\s+)?${NUM}\\s*(?:-|–|—|\\bto\\b|\\bthrough\\b|\\band\\b)\\s*${NUM}`, "i");
const OVER = new RegExp(`\\b(?:over|above|more than|greater than|older than|at least|minimum(?: of)?|from|since|after)\\s+${NUM}|(?:^|\\s)${NUM}\\s*(?:\\+|\\bplus\\b|\\b(?:and|or) (?:over|above|older|up|more|greater|higher)\\b)`, "i");
const UNDER = new RegExp(`\\b(?:under|below|less than|fewer than|younger than|up to|at most|maximum(?: of)?|before)\\s+${NUM}|(?:^|\\s)${NUM}\\s*(?:and|or) (?:under|below|younger|less|fewer|lower)\\b`, "i");
const DECADE = /\b(?:in (?:their|the) )?(?:(early|mid|late)[- ])?([2-9]0)'?s\b/i;
const numbers = (s: string) => [...s.matchAll(new RegExp(N, "gi"))].map((m) => ({ d: m[1], u: m[2]?.toLowerCase() }));

/** Read a number range from a phrase, or null when it has none. */
export function numberPhrase(text: string, entity: Entity, year = new Date().getFullYear()): NumberPhrase | null {
  const n = read(text, entity, year);
  const at = n ? text.toLowerCase().indexOf(n.rest) : -1;
  return n && at >= 0 ? { ...n, rest: text.slice(at, at + n.rest.length) } : n; // "AWS", as typed
}

function read(text: string, entity: Entity, year: number): NumberPhrase | null {
  const s = text.toLowerCase().replace(/(\d),(?=\d{3}(?!\d))/g, "$1").replace(/\s+/g, " ").trim();
  for (const [re, topic, range, who] of WORDS) {
    const m = who === entity ? re.exec(s) : null;
    if (!m) continue;
    const [lo, hi] = range(year);
    const l = Math.max(lo, topic === "age" ? 18 : lo);
    const said = topic === "age" ? `ages ${rangeText(l, hi, false)}`
      : topic === "income" || topic === "worth" ? `${rangeText(l, hi, true)} ${topic === "income" ? "income" : "net worth"}`
      : topic === "credit" ? `a score of ${rangeText(l, hi, false)}` : `${hi === Infinity ? `${short(l, false)} or more` : rangeText(l, hi, false)} employees`;
    return { topic, lo: l, hi, rest: tidy(s.replace(re, " ")).replace(/^(?:business(?:es)?|compan(?:y|ies)|firms?)$/, ""), read: `“${m[0].trim()}” read as ${said}`, bare: false };
  }
  let lo = 0, hi = Infinity, used = "";
  let m = DECADE.exec(s);
  if (m && entity === "person" && !/\$/.test(s)) {
    const d = Number(m[2]);
    [lo, hi] = m[1]?.toLowerCase() === "early" ? [d, d + 3] : m[1]?.toLowerCase() === "mid" ? [d + 4, d + 6] : m[1]?.toLowerCase() === "late" ? [d + 7, d + 9] : [d, d + 9];
    return { topic: "age", lo, hi, rest: tidy(s.replace(m[0], " ").replace(AGE, " ")), read: null, bare: false };
  }
  if ((m = SPAN.exec(s))) {
    const [a, b] = numbers(m[0]);
    const p = a && b && pair(a.d, a.u, b.d, b.u);
    if (!p) return null;
    [lo, hi] = p;
    used = m[0];
  } else if ((m = OVER.exec(s))) {
    const [a] = numbers(m[0]);
    lo = num(a.d, a.u);
    used = m[0];
  } else if ((m = UNDER.exec(s))) {
    const [a] = numbers(m[0]);
    hi = num(a.d, a.u);
    // "under 30" stops before 30; "up to 30" and "30 or under" include it.
    if (/^\s*(?:under|below|less|fewer|younger|before)/.test(m[0])) hi -= (hi > 1000 && !(hi >= 1900 && hi <= 2100)) || a.u ? 1e-3 : 1;
    used = m[0];
  } else if (AGE.test(s) && entity === "person" && (m = /(?:^|\s)(\d{2,3})(?![\d%])/.exec(s))) {
    lo = hi = Number(m[1]);
    used = m[0];
  } else return null;
  if (/^\s*after/.test(used)) lo += 1;
  const others = s.replace(used, " ");
  const size = Math.max(hi === Infinity ? 0 : hi, lo);
  if (AGE.test(others) || /older|younger/.test(used)) {
    if (entity !== "person" || size > 120) return null;
    return { topic: "age", lo, hi, rest: tidy(others.replace(AGE, " ")), read: null, bare: false };
  }
  for (const [re, topic] of ABOUT) {
    if (!re.test(others) || (topic === "employees" && entity === "person")) continue;
    return { topic, lo, hi, rest: tidy(others.replace(re, " ")), read: null, bare: false };
  }
  const rest = tidy(others);
  if (/\$/.test(used)) return { topic: entity === "person" ? "income" : "revenue", lo, hi, rest, read: null, bare: true };
  // No word for what it measures: for people, a number that can be an age is one ("women over 65").
  if (entity === "person" && size >= 13 && (lo === 0 || lo >= 13) && size <= 120 && !/[km]/i.test(used)) return { topic: "age", lo, hi, rest, read: null, bare: true };
  return { topic: null, lo, hi, rest, read: null, bare: true };
}

const tidy = (s: string) => {
  let t = s.replace(/[$]/g, " ").replace(/\s+/g, " ").trim();
  for (let p = ""; p !== t;) {
    p = t;
    t = t.replace(/^(?:with|who|that|are|is|have|has|having|a|an|the|of|and|in|at|by|adults?|people|persons?|aged?|over|under|between|companies|businesses|company|business|firms?)(?:\s+|$)/i, "")
      .replace(/(?:^|\s+)(?:with|who|that|are|is|have|has|having|a|an|the|of|and|in|at|by|per|year|annually|aged?|between)$/i, "").trim();
  }
  return t;
};
