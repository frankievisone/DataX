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

export function CategoryBrowser({ entity, chosen, onPick }: {
  entity: Entity; chosen: Set<string>; onPick: (t: TraitHit) => void;
}) {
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
            <ul className="cat-traits">
              {items.map((t) => (
                <li key={t.code}>
                  <span className="t-label" title={t.code}>
                    {t.label}
                    {t.availability_note && <span className="t-note">{t.availability_note}</span>}
                  </span>
                  <span className="size">{compact(t.size)}</span>
                  {chosen.has(t.code) ? <span className="added">Added</span> : (
                    <button className="add" aria-label={`Add ${t.label}`}
                            onClick={() => onPick({ code: t.code, label: t.label, domain: t.domain, size: t.size, availability_note: t.availability_note, score: 0 })}>
                      + Add
                    </button>
                  )}
                </li>
              ))}
              {items.length === 0 && <li className="muted">No traits match “{filter}”.</li>}
            </ul>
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
