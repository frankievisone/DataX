// One-click filters for what people reach for first (age, gender, income, company size), and
// the editor a range chip opens. The drive decides which exist. Each makes one ordinary rule.
import { useEffect, useId, useRef, useState } from "react";
import { api, type Audience, type Entity, type TraitCategory, type TraitHit } from "../api";
import type { Group } from "../lib/builder";
import { browseGroup, groupKey, ladder, short, type Ladder } from "../lib/bands";
import { full } from "../lib/format";
import { newGroup } from "../state";
import { SkelLines } from "../Loading";
import { useCounts } from "./Sentence";

export interface QuickField { key: string; title: string }

const FIELDS: Record<Entity, [string, RegExp][]> = {
  person: [["Age", /^age(_range|_band|_group)?$/], ["Gender", /^(gender|sex)$/], ["Income", /income/], ["Net worth", /net_?worth/],
    ["Home value", /home_?(market_)?value/], ["Credit", /credit_(rating|score)/], ["Marital status", /marital/], ["Education", /^education(_level)?$/],
    ["Children", /children/], ["Job level", /job_level|seniority/], ["Political party", /political_party|party_affiliation/], ["Area type", /^area_type$/], ["Language", /^language/]],
  business: [["Employees", /employee.*(range|count)|^employees$|headcount|company_size/], ["Revenue", /revenue|annual_sales/], ["Industry", /^naics_sector$|^industry(_|$)(?!.*code)/],
    ["Web traffic", /total_monthly_traffic|monthly_(organic_)?traffic/], ["Funding", /last_funding_type|funding_type|funding_stage/], ["Ad spend", /adspend|ad_spend/], ["Area type", /^area_type$/]],
};
const MOST = 1000; // values: a longer list is for the search
const SHOWN = 8;   // buttons; "All filters" has the rest

/** The quick filters this drive can offer, in a fixed order. */
export function quickFields(entity: Entity, cats: TraitCategory[]): QuickField[] {
  const names = cats.flatMap((c) => c.names.filter((n) => n.traits >= 2 && n.traits <= MOST).map((n) => ({ key: `${c.domain}.${n.name}`, name: n.name.toLowerCase() })));
  return FIELDS[entity].flatMap(([title, re]) => {
    const hits = names.filter((n) => re.test(n.name)).sort((a, b) => Number(/household/.test(b.name)) - Number(/household/.test(a.name)) || a.name.length - b.name.length);
    return hits.length ? [{ key: hits[0].key, title }] : [];
  }).slice(0, SHOWN);
}

export function useQuickFields(entity: Entity): QuickField[] {
  const [f, setF] = useState<{ entity: Entity; fields: QuickField[] } | null>(null);
  useEffect(() => {
    let live = true;
    api.traitCategories(entity).then((c) => live && setF({ entity, fields: quickFields(entity, c) }), () => {}); // no filters then; the search still works
    return () => { live = false; };
  }, [entity]);
  return f?.entity === entity ? f.fields : [];
}

/** The rule this filter already has: an include row holding only its traits. */
export const filterRow = (groups: Group[], key: string) =>
  groups.find((g) => !g.exclude && !g.location && g.traits.length > 0 && g.traits.every((t) => groupKey(t.code) === key));

/** The rows with this filter set to `traits` (in row `id`, else its own row, else a new one). */
export function setFilter(groups: Group[], key: string, traits: TraitHit[], id?: string): Group[] {
  const chips = traits.map((t) => ({ code: t.code, label: t.label }));
  const row = id ? groups.find((g) => g.id === id) : filterRow(groups, key);
  if (!row) return [...groups.filter((g) => g.traits.length), { ...newGroup(), traits: chips }];
  const at = row.traits.findIndex((t) => groupKey(t.code) === key);
  const others = row.traits.filter((t) => groupKey(t.code) !== key);
  const next = at < 0 ? [...others, ...chips] : [...others.slice(0, at), ...chips, ...others.slice(at)];
  const out = groups.map((g) => (g === row ? { ...g, traits: next } : g)).filter((g) => g.traits.length);
  return out.length ? out : [newGroup()];
}

/** The rows with a rule leaving these traits out. */
export const leaveOut = (groups: Group[], traits: TraitHit[]): Group[] =>
  [...groups.filter((g) => g.traits.length), { ...newGroup(true), traits: traits.map((t) => ({ code: t.code, label: t.label })) }];

/** From and To, in the steps the drive's own groups allow. */
export function RangeSelects({ ladder: l, from, to, onChange, name }: {
  ladder: Ladder; from: number; to: number; onChange: (from: number, to: number) => void; name?: string;
}) {
  const what = name ?? l.title;
  return (
    <span className="range">
      <label><span>From</span>
        <select aria-label={`${what}: from`} value={from} onChange={(e) => { const f = Number(e.target.value); onChange(f, Math.max(f, to)); }}>
          {l.bands.map((b, i) => <option key={b.trait.code} value={i}>{b.lo <= 0 ? "No minimum" : short(b.lo, l.money)}</option>)}
        </select>
      </label>
      <label><span>to</span>
        <select aria-label={`${what}: to`} value={to} onChange={(e) => { const t = Number(e.target.value); onChange(Math.min(from, t), t); }}>
          {l.bands.map((b, i) => <option key={b.trait.code} value={i}>{b.hi === Infinity ? "No maximum" : short(b.hi, l.money)}</option>)}
        </select>
      </label>
    </span>
  );
}

/** Sets one filter: a range when its values are numbers, else a list to tick. */
export function FilterEditor({ entity, field, current, exclude, preview, previewWithout, noun, version, onApply, onExclude, onClose }: {
  entity: Entity;
  field: QuickField;
  /** What is chosen now. */
  current: { code: string; label: string }[];
  exclude?: boolean;
  /** The view with these traits as the filter, for the live count. */
  preview: (traits: TraitHit[]) => Audience;
  /** The view with these traits left out, when that is offered. */
  previewWithout?: (traits: TraitHit[]) => Audience;
  noun: string;
  version?: number;
  onApply: (traits: TraitHit[]) => void;
  onExclude?: (traits: TraitHit[]) => void;
  onClose: () => void;
}) {
  const [items, setItems] = useState<TraitHit[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [span, setSpan] = useState<[number, number]>([0, 0]);
  const had = (code: string) => current.some((t) => t.code === code);
  const [ticked, setTicked] = useState<Map<string, TraitHit>>(new Map(current.map((t) => [t.code, { ...t, domain: field.key.split(".")[0], size: 0, availability_note: null, score: 0 }])));
  const [find, setFind] = useState("");
  // A group with more values than one load holds is searched on the drive, not in the list.
  const [total, setTotal] = useState(0);
  const [found, setFound] = useState<TraitHit[] | null>(null);
  const box = useRef<HTMLElement>(null);
  const titleId = useId();
  const l = items && ladder(items);
  useEffect(() => {
    let live = true;
    browseGroup({ browse: api.browseTraits }, entity, field.key).then(({ items: list, total: all }) => {
      if (!live) return;
      setTotal(all);
      const steps = ladder(list);
      if (steps) {
        const at = steps.bands.map((b, i) => (had(b.trait.code) ? i : -1)).filter((i) => i >= 0);
        setSpan(at.length ? [at[0], at[at.length - 1]] : [0, steps.bands.length - 1]);
      }
      setItems(list);
    }, (e: Error) => live && setProblem(e.message));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entity, field.key]);
  const long = !!items && total > items.length;
  useEffect(() => {
    const q = find.trim();
    if (!long || !q) { setFound(null); return; }
    let live = true;
    const t = setTimeout(() => browseGroup({ browse: api.browseTraits }, entity, field.key, q).then((r) => live && setFound(r.items), (e: Error) => live && setProblem(e.message)), 150);
    return () => { live = false; clearTimeout(t); };
  }, [find, long, entity, field.key]);
  const ready = items !== null;
  useEffect(() => { if (ready) box.current?.querySelector<HTMLElement>("select, input")?.focus(); }, [ready]);
  const picked = !items ? [] : l ? l.bands.slice(span[0], span[1] + 1).map((b) => b.trait) : [...ticked.values()];
  const whole = !!l && picked.length === l.bands.length;
  const usable = picked.length > 0 && !whole;
  const [n, without] = useCounts([usable ? preview(picked) : null, usable && previewWithout ? previewWithout(picked) : null], version);
  const same = picked.length === current.length && picked.every((t) => had(t.code));
  const list = !items || l ? [] : found ?? items.filter((t) => t.label.toLowerCase().includes(find.trim().toLowerCase()));
  const all = list.length > 0 && list.every((t) => ticked.has(t.code));
  const plain = (t: TraitHit) => { const i = t.label.indexOf(": "); return i > 0 ? t.label.slice(i + 2) : t.label; };
  return (
    <section ref={box} className="filter-editor" aria-labelledby={titleId}
             onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
      <h3 id={titleId}>{exclude ? `Leave out by ${field.title.toLowerCase()}` : field.title}</h3>
      {problem && <p className="error" role="alert">{problem}</p>}
      {!items && !problem && <SkelLines n={1} />}
      {l && <RangeSelects ladder={l} from={span[0]} to={span[1]} name={field.title} onChange={(a, b) => setSpan([a, b])} />}
      {items && !l && (
        <>
          {items.length > 8 && (
            <div className="ticks-head">
              <input type="search" aria-label={`Find in ${field.title}`} placeholder={`Find in ${full(total)}…`} value={find} onChange={(e) => setFind(e.target.value)} />
              <button type="button" onClick={() => setTicked((m) => { const x = new Map(m); for (const t of list) if (all) x.delete(t.code); else x.set(t.code, t); return x; })}>
                {all ? "Untick" : "Tick"} {find.trim() ? "these" : long ? "the first" : "all"} {full(list.length)}
              </button>
              {long && !find.trim() && <span className="muted small">Most common {full(items.length)} of {full(total)} shown; find the rest by name.</span>}
            </div>
          )}
          <ul className="ticks">
            {list.map((t) => (
              <li key={t.code}>
                <label>
                  <input type="checkbox" checked={ticked.has(t.code)}
                         onChange={(e) => setTicked((s) => { const x = new Map(s); if (e.target.checked) x.set(t.code, t); else x.delete(t.code); return x; })} />
                  <span>{plain(t)}</span><span className="size">{full(t.size)}</span>
                </label>
              </li>
            ))}
            {list.length === 0 && <li className="muted">Nothing matches “{find}”.</li>}
          </ul>
        </>
      )}
      <div className="filter-foot">
        <button type="button" className="primary" disabled={same || whole || !picked.length} onClick={() => onApply(picked)}>{current.length ? "Update rule" : "Add rule"}</button>
        {onExclude && <button type="button" disabled={!usable} onClick={() => onExclude(picked)}
                              title={without !== null ? `${full(without)} ${noun} would be left` : undefined}>Leave these out</button>}
        {current.length > 0 && <button type="button" onClick={() => onApply([])}>Remove</button>}
        <button type="button" onClick={onClose}>Cancel</button>
        <span className="filter-count" role="status">
          {whole ? "Choose where it starts or ends" : n !== null && picked.length ? <><b>{full(n)}</b> {noun} would match</> : ""}
        </span>
      </div>
    </section>
  );
}
