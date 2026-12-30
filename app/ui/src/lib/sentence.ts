// Turns a plain sentence ("homeowners in Ohio interested in solar but not renters") into
// suggested rules. Everything is found with the drive's own trait search; nothing is guessed
// silently: words that no trait covers are reported, weak matches are not ticked, and the
// person checks the list before any rule is added. It only ever produces ordinary rules.
import type { Entity, TraitHit } from "../api";
import thesaurus from "../../../../engine/audience_engine/thesaurus.json";

export const isPlace = (t: { domain: string; code: string }) => t.domain === "geo" || t.code.startsWith("geo.");

const STATES: Record<string, string> = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO", connecticut: "CT",
  delaware: "DE", florida: "FL", georgia: "GA", hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA",
  kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD", massachusetts: "MA", michigan: "MI",
  minnesota: "MN", mississippi: "MS", missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV", ohio: "OH",
  oklahoma: "OK", oregon: "OR", pennsylvania: "PA", tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT",
  virginia: "VA", washington: "WA", wisconsin: "WI", wyoming: "WY", "district of columbia": "DC", "new hampshire": "NH",
  "new jersey": "NJ", "new mexico": "NM", "new york": "NY", "north carolina": "NC", "north dakota": "ND",
  "rhode island": "RI", "south carolina": "SC", "south dakota": "SD", "west virginia": "WV",
};
const CODES = new Set(Object.values(STATES));

export interface Phrase {
  /** The words, split where the sentence said "or". */
  any: string[];
  exclude: boolean;
  /** Came after "in", "from" or "near", or is a state or ZIP by itself. */
  place: boolean;
  /** What joined it to the phrase before. */
  join: "and" | "," | "with" | "";
}

const placeWord = (s: string) => {
  const t = s.trim();
  const l = t.toLowerCase().replace(/^(the )?(state of )?/, "");
  return l in STATES || /^\d{5}$/.test(t) || CODES.has(t) || / county$/.test(l);
};
const FLUFF = /^(?:(?:please|find|show|get|give|list|search|me|i|we|want|need|all|the|a|an|people|persons?|everyone|anyone|those|who|that|which|are|is|also|living|lives?|based|located|businesses|companies(?= (?:in|that|who|with)\b))\s+)+/i;

const ONE_PLACE = `(?:${Object.keys(STATES).sort((a, b) => b.length - a.length).join("|")}|\\d{5})`;
const PLACE_THEN_MORE = new RegExp(`^(${ONE_PLACE}(?:\\s+or\\s+${ONE_PLACE})*)\\s+(?!or\\b|county\\b)(.+)$`, "i");

/** Split a sentence into phrases. Purely textual; `resolve` finds the traits. */
export function phrases(text: string): Phrase[] {
  const t = text.replace(/[“”"]/g, "").replace(/’/g, "'").replace(/[.!?]+(?=\s|$)/g, " ").replace(/\s+/g, " ").trim()
    .replace(/\bbetween (\S+) and (\S+)/gi, "$1 to $2"); // a range is one thing
  const parts = t.split(/\s*([,;])\s*|\s+(?=(?:and|but|plus|who|that|with|not|except|excluding|without|aren't|don't|isn't|doesn't)\b)/i)
    .filter((x) => x !== undefined && x !== "");
  const out: Phrase[] = [];
  let exclude = false;
  let join: Phrase["join"] = "";
  for (const raw of parts) {
    if (raw === "," || raw === ";") { join = ","; exclude = false; continue; }
    let s = raw;
    const lead = /^(and|but|plus|who|that|with|not|except(?: for)?|excluding|without|aren't|don't|isn't|doesn't)\b\s*/i;
    for (let m = lead.exec(s); m; m = lead.exec(s)) {
      const w = m[1].toLowerCase();
      if (/^(not|except|excluding|without|aren't|don't|isn't|doesn't)/.test(w)) exclude = true;
      else if (w === "and" || w === "plus") { exclude = false; join = "and"; }
      s = s.slice(m[0].length);
    }
    s = s.replace(FLUFF, "").trim();
    if (!s || /^(people|everyone|businesses|companies|are|is|have|has)$/i.test(s)) continue; // the join and "not" carry over to the next piece
    // The place starts at the first "in" that is followed by one: "interested in a home in Ohio".
    let what = "", tail: string[] | null = null, rest = "";
    for (const m of s.matchAll(/(?:^|\s)(?:in|from|near|around)\s+(?:the\s+)?/gi)) {
      const after = s.slice(m.index + m[0].length);
      const more = PLACE_THEN_MORE.exec(after); // "Ohio interested in solar": the rest is another phrase
      const places = (more ? more[1] : after).split(/\s+or\s+/i).map((x) => x.replace(/^in\s+/i, "").trim());
      if (!places.every(placeWord)) continue;
      what = s.slice(0, m.index).trim();
      tail = places;
      rest = more ? more[2] : "";
      break;
    }
    const push = (any: string[], place: boolean) => {
      any = any.map((x) => x.replace(FLUFF, "").trim()).filter(Boolean);
      if (any.length) out.push({ any, exclude, place, join: out.length ? join || "with" : "" });
      join = "";
    };
    if (tail) {
      push(what.split(/\s+or\s+/i), false);
      push(tail, true);
      push(rest.split(/\s+or\s+/i), false);
    } else {
      const any = s.split(/\s+or\s+/i);
      push(any, any.every(placeWord));
    }
    exclude = false;
  }
  return out;
}

/** More than one thing is described, so it is worth offering to build rules from it. */
export const isSentence = (text: string) => text.trim().length >= 8 && phrases(text).length >= 2;

const STOP = new Set(["the", "a", "an", "of", "in", "and", "or", "for", "to", "who", "with", "people", "that", "are", "is", "on", "at", "by",
  "interested", "interest", "like", "likes", "love", "loves", "enjoy", "have", "has", "own", "owns", "use", "uses", "using", "want", "wants", "looking",
  "their", "they", "very", "some", "any", "do", "does", "currently", "work", "works", "working",
  "fan", "fans", "lover", "lovers", "company", "companies", "business", "businesses", "firm", "firms"]);
// "No children in household" is the opposite of "children": never offered as a sure match.
const NEGATIVE = new Set(["no", "not", "non", "none", "never", "without", "unknown"]);
const negative = (t: string) => tokens(t).some((w) => NEGATIVE.has(w));
// Wanting to buy a home is not owning one: these need a trait about shopping or researching.
const INTENT = new Set(["buy", "buying", "shop", "shopping", "purchase", "purchasing", "considering"]);
const INTENT_LABEL = /\b(research|shopping|interest|in.market|buy|purchas|consider)/i;
const stem = (w: string) => (w.length > 4 && w.endsWith("ies") ? w.slice(0, -3) + "y" : w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
const tokens = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const WORDS: Record<string, string[]> = thesaurus.words;

function close(a: string, b: string): boolean {
  if (a.length < 4 || a[0] !== b[0] || !/^[a-z]+$/.test(a)) return false;
  const limit = a.length <= 7 ? 1 : 2;
  if (Math.abs(a.length - b.length) > limit) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length] <= limit;
}

/** The meaningful words of `phrase` that `label` does not cover (directly, as an everyday
 *  word from the thesaurus, or as a typo), and how many it does cover. */
export function covered(phrase: string, label: string): { missing: string[]; hits: number; opposite: boolean; head: boolean; direct: boolean } {
  const have = tokens(label).map(stem);
  const starts = (w: string) => have.some((h) => h === w || (w.length >= 3 && h.startsWith(w)));
  const missing: string[] = [];
  let hits = 0;
  let direct = true; // covered by the words themselves, not by everyday-word or typo matches
  let head = false; // is the last meaningful word ("homeowners" in "young homeowners") covered?
  let opposite = negative(phrase) !== negative(label);
  for (const raw of tokens(phrase)) {
    if (STOP.has(raw)) continue;
    const w = stem(raw);
    if (INTENT.has(raw)) {
      if (!INTENT_LABEL.test(label)) { opposite = true; missing.push(raw); }
      continue;
    }
    head = false;
    if (!starts(w)) direct = false;
    if (starts(w) || (WORDS[raw] ?? WORDS[w] ?? []).some((x) => starts(stem(x))) || have.some((h) => close(w, h))) { hits++; head = true; }
    else missing.push(raw);
  }
  return { missing, hits, opposite, head, direct };
}

export interface Pick {
  words: string;
  /** Candidates, best first; empty when nothing on the drive matches. */
  options: TraitHit[];
  /** Index into `options`. */
  chosen: number;
  /** Words no candidate covers ("young" in "young homeowners"). */
  missing: string[];
  /** Whether to tick it at the start. */
  use: boolean;
  /** How many more candidates cover the words just as well. */
  also: number;
  /** "sure": every word is covered; "partly": some are; "unsure": none (a guess, not ticked). */
  match: "sure" | "partly" | "unsure" | "none";
}
export interface Suggestion {
  id: number;
  exclude: boolean;
  place: boolean;
  picks: Pick[];
}

type Search = (entity: Entity, query: string, limit?: number, includeGeo?: boolean) => Promise<TraitHit[]>;

async function findPlace(search: Search, entity: Entity, words: string): Promise<Pick> {
  const l = words.toLowerCase().replace(/^(the )?(state of )?/, "").trim();
  const exact = STATES[l] ? `geo.state=${STATES[l]}` : CODES.has(words.trim()) ? `geo.state=${words.trim()}` : /^\d{5}$/.test(l) ? `geo.zip5=${l}` : null;
  let options: TraitHit[];
  if (exact) options = (await search(entity, exact, 5, true)).filter((h) => h.code === exact);
  else {
    const name = l.replace(/ county$/, "");
    const value = (h: TraitHit) => h.code.slice(h.code.indexOf("=") + 1).replace(/^[A-Z]{2}:/, "").toLowerCase().replace(/ county$/, "");
    const named = (v: string) => v === name || v.startsWith(`${name},`) || v.startsWith(`${name}-`);
    options = (await search(entity, name, 60, true)).filter((h) => isPlace(h) && (named(value(h)) || named(h.label.slice(h.label.indexOf(":") + 1).trim().replace(/^[A-Z]{2}:/, "").toLowerCase())));
    if (/ county$/.test(l)) options = options.filter((h) => h.code.startsWith("geo.county="));
  }
  return { words, options, chosen: 0, missing: [], also: 0, use: options.length > 0, match: options.length === 0 ? "none" : options.length > 1 ? "partly" : "sure" };
}

async function findTrait(search: Search, entity: Entity, words: string, exclude = false): Promise<Pick> {
  const options = (await search(entity, words, 8, false)).filter((h) => !isPlace(h));
  if (!options.length) return { words, options, chosen: 0, missing: [], also: 0, use: false, match: "none" };
  // The search's order, except: opposites go last, and a label covering more of the words goes first.
  const scored = options.map((h) => ({ h, c: covered(words, h.label) }));
  scored.sort((a, b) => Number(a.c.opposite) - Number(b.c.opposite) || b.c.hits - a.c.hits || Number(b.c.direct) - Number(a.c.direct)); // stable
  const best = scored[0].c;
  const match = best.hits === 0 || best.opposite ? "unsure" : best.missing.length ? "partly" : "sure";
  return { words, options: scored.map((s) => s.h), chosen: 0, missing: best.hits ? best.missing : [], match,
           // Partly: only when the main word is covered, and never for leaving people out (it would take out too many).
           use: match === "sure" || (match === "partly" && best.head && !exclude),
           also: match === "sure" && best.direct ? scored.slice(1).filter((x) => !x.c.opposite && x.c.direct && !x.c.missing.length && x.c.hits === best.hits).length : 0 };
}

/** Look every phrase up on the drive. */
export async function resolve(search: Search, entity: Entity, text: string): Promise<Suggestion[]> {
  let list = phrases(text);
  // "arts and crafts": one trait, not two rules, when a single label covers both sides.
  for (let i = 1; i < list.length; i++) {
    const a = list[i - 1], b = list[i];
    if (b.join !== "and" || a.place || b.place || a.exclude !== b.exclude || a.any.length > 1 || b.any.length > 1) continue;
    if (tokens(a.any[0]).length > 2 || tokens(b.any[0]).length > 2) continue;
    const both = `${a.any[0]} and ${b.any[0]}`;
    const top = await findTrait(search, entity, both);
    if (top.match === "sure") {
      list = [...list.slice(0, i - 1), { ...a, any: [both] }, ...list.slice(i + 1)];
      i--;
    }
  }
  const out: Suggestion[] = [];
  for (const p of list) {
    const picks: Pick[] = [];
    let where: Pick | null = null;
    for (const w of p.any) {
      if (p.place) { picks.push(await findPlace(search, entity, w)); continue; }
      let pick = await findTrait(search, entity, w, p.exclude);
      // "families in Chicago": a place this list of states doesn't know, if the drive has it.
      const at = p.any.length === 1 && /^(.+)\s(?:in|from|near|around)\s+(?:the\s+)?(.+)$/i.exec(w);
      if (at && pick.match !== "sure") {
        const place = await findPlace(search, entity, at[2]);
        if (place.options.length) { where = place; pick = await findTrait(search, entity, at[1], p.exclude); }
      }
      picks.push(pick);
    }
    const last = out[out.length - 1];
    if (p.place && last?.place && last.exclude === p.exclude) {
      // "Cuyahoga County, Ohio" is one place; "Ohio and Texas" is either place.
      const state = picks[0].options[0]?.code.replace(/^geo\.state=/, "");
      const inState = last.picks[last.picks.length - 1];
      const within = inState.options.filter((o) => o.code.startsWith(`geo.county=${state}:`) || o.code.endsWith(`, ${state}`));
      if (p.join === "," && picks.length === 1 && within.length) Object.assign(inState, { options: within, chosen: 0, match: within.length > 1 ? "partly" : "sure" });
      else {
        // The county wasn't found: the whole state is wider than what was asked for.
        if (p.join === "," && inState.match === "none") for (const x of picks) Object.assign(x, { match: "unsure", use: false });
        last.picks.push(...picks);
      }
      continue;
    }
    out.push({ id: out.length + 1, exclude: p.exclude, place: p.place, picks });
    if (where) out.push({ id: out.length + 1, exclude: p.exclude, place: true, picks: [where] });
  }
  return out;
}
