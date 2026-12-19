// "All categories": browse the whole trait catalog by category instead of searching.
// Categories on the left with their trait counts; the open category's traits on the right,
// with its groups, a filter, a sort and paging. docs/app-api.md `trait_categories`, `browse_traits`.
import { useEffect, useState } from "react";
import { api, type BrowseItem, type Entity, type TraitCategory, type TraitHit } from "../api";
import { compact, full } from "../lib/format";
import { SkelLines } from "../Loading";

const PAGE = 100;

/** "iab" -> "IAB", "job_level" -> "Job level". */
export function prettyName(s: string): string {
  const t = s.replace(/_/g, " ").trim();
  if (t.length <= 3) return t.toUpperCase();
  return t[0].toUpperCase() + t.slice(1);
}

const hit = (t: BrowseItem): TraitHit => ({ code: t.code, label: t.label, domain: t.domain, size: t.size, availability_note: t.availability_note, score: 0 });

export function CategoryBrowser({ entity, chosen, onPick, onPickMany }: {
  entity: Entity; chosen: Set<string>; onPick: (t: TraitHit) => void;
  /** Ticked traits: `any` = one rule where any of them may match; else a rule each. */
  onPickMany?: (ts: TraitHit[], any: boolean) => void;
}) {
  // Ticked traits, kept across categories and pages until added or cleared.
  const [ticked, setTicked] = useState<Map<string, TraitHit>>(new Map());
  const tick = (t: BrowseItem, on: boolean) => setTicked((m) => { const n = new Map(m); if (on) n.set(t.code, hit(t)); else n.delete(t.code); return n; });
  const addTicked = (any: boolean) => { onPickMany?.([...ticked.values()], any); setTicked(new Map()); };
  // Ticks belong to one record type's catalog: a new type starts with none.
  useEffect(() => setTicked(new Map()), [entity]);
  const [cats, setCats] = useState<TraitCategory[] | null>(null);
  const [domain, setDomain] = useState<string | null>(null);
  const [name, setName] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<"size" | "label">("size");
  const [items, setItems] = useState<BrowseItem[] | null>(null);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setCats(null);
    api.traitCategories(entity).then((c) => {
      if (!live) return;
      setCats(c);
      setDomain(c[0]?.domain ?? null);
    }, (e: Error) => live && setError(e.message));
    return () => { live = false; };
  }, [entity]);

  // A new category, group, filter or sort starts again from the first page.
  useEffect(() => {
    if (!domain) return;
    let live = true;
    setError(null);
    const t = setTimeout(() => {
      api.browseTraits(entity, domain, { name: name ?? undefined, filter, sort, offset: 0, limit: PAGE }).then(
        (r) => { if (live) { setItems(r.items); setTotal(r.total); } },
        (e: Error) => live && setError(e.message));
    }, filter ? 150 : 0);
    return () => { live = false; clearTimeout(t); };
  }, [entity, domain, name, filter, sort]);

  const more = () => domain && items &&
    api.browseTraits(entity, domain, { name: name ?? undefined, filter, sort, offset: items.length, limit: PAGE }).then(
      (r) => setItems((x) => [...(x ?? []), ...r.items]), (e: Error) => setError(e.message));

  const open = (d: string) => { setDomain(d); setName(null); setFilter(""); setItems(null); };
  const cat = cats?.find((c) => c.domain === domain);
  const groups = cat && cat.names.length > 1 ? cat.names : [];

  return (
    <div className="browser" role="region" aria-label="All categories">
      <nav className="cats" aria-label="Categories">
        {cats === null && !error && <SkelLines n={7} />}
        {cats?.map((c) => (
          <button key={c.domain} className={c.domain === domain ? "on" : ""} aria-current={c.domain === domain ? "true" : undefined}
                  onClick={() => open(c.domain)}>
            <span>{prettyName(c.domain)}</span><span className="n">{full(c.traits)}</span>
          </button>
        ))}
      </nav>
      <div className="cat-body">
        {cat && (
          <div className="cat-head">
            <h2>{prettyName(cat.domain)}</h2>
            <input type="search" placeholder={`Filter ${full(cat.traits)} traits…`} aria-label="Filter traits"
                   value={filter} onChange={(e) => setFilter(e.target.value)} />
            <select aria-label="Sort traits" value={sort} onChange={(e) => setSort(e.target.value as "size" | "label")}>
              <option value="size">Most people first</option>
              <option value="label">A to Z</option>
            </select>
          </div>
        )}
        {groups.length > 0 && (
          <div className="tabs small groups" role="tablist" aria-label="Groups">
            <button role="tab" aria-selected={name === null} className={name === null ? "on" : ""} onClick={() => setName(null)}>All</button>
            {groups.map((g) => (
              <button key={g.name} role="tab" aria-selected={name === g.name} className={name === g.name ? "on" : ""}
                      onClick={() => setName(g.name)}>{prettyName(g.name)} <span className="n">{full(g.traits)}</span></button>
            ))}
          </div>
        )}
        {error && <p className="error">{error}</p>}
        {items === null && !error && cats !== null && <SkelLines n={6} />}
        {items !== null && (
          <>
            <ul className={`cat-traits ${onPickMany ? "with-ticks" : ""}`}>
              {items.map((t) => (
                <li key={t.code} className={ticked.has(t.code) ? "ticked" : ""}>
                  {onPickMany && (
                    <input type="checkbox" className="t-tick" aria-label={`Select ${t.label}`} disabled={chosen.has(t.code)}
                           checked={chosen.has(t.code) || ticked.has(t.code)} onChange={(e) => tick(t, e.target.checked)} />
                  )}
                  <span className="t-label" title={t.code}>
                    {t.label}
                    {t.availability_note && <span className="t-note">{t.availability_note}</span>}
                  </span>
                  <span className="size">{compact(t.size)}</span>
                  {chosen.has(t.code) ? <span className="added">Added</span> : (
                    <button className="add" aria-label={`Add ${t.label}`}
                            onClick={() => { onPick(hit(t)); tick(t, false); }}>
                      + Add
                    </button>
                  )}
                </li>
              ))}
              {items.length === 0 && <li className="muted">No traits match “{filter}”.</li>}
            </ul>
            {ticked.size > 0 && (
              <div className="tick-bar" role="group" aria-label="Selected traits">
                <span><b>{full(ticked.size)}</b> selected</span>
                <button className="primary" onClick={() => addTicked(true)} disabled={ticked.size < 2}
                        title="One rule: a record needs any one of them">Add as one rule (any of)</button>
                <button onClick={() => addTicked(false)} title="A rule each: a record needs all of them">Add as separate rules (all of)</button>
                <button className="quiet" onClick={() => setTicked(new Map())}>Clear</button>
              </div>
            )}
            <p className="cat-foot muted small">
              Showing {full(items.length)} of {full(total)}
              {items.length < total && <> · <button className="link" onClick={more}>Show {full(Math.min(PAGE, total - items.length))} more</button></>}
            </p>
          </>
        )}
      </div>
    </div>
  );
}
