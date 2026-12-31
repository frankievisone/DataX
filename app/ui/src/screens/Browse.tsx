// "All categories": browse the whole trait catalog by category instead of searching.
// Categories on the left with their trait counts; the open category's traits on the right,
// with its groups, a filter, a sort and paging. docs/app-api.md `trait_categories`, `browse_traits`.
import { useEffect, useState, type ReactNode } from "react";
import { api, type BrowseItem, type Entity, type TraitCategory, type TraitHit } from "../api";
import { compact, full } from "../lib/format";
import { SkelLines } from "../Loading";
import type { QuickField } from "./Quick";

const PAGE = 100;

// Category and group names that read badly as they come.
const NAMES: Record<string, string> = {
  about: "Company profile", affinity: "Affinities", appstore: "App stores", contact: "Contact details", content: "Reading and catalogs", digital: "Web and social",
  interest: "Interests", location: "Location details", techstack: "Technology used", intent: "Shopping for", purchase: "Purchases", iab: "Online interests (IAB)",
  naics_sector: "Industry sector", naics_code: "NAICS code", industry_sic_code: "SIC code", has_email: "Has an email", has_phone: "Has a phone", segment: "Choose from the list",
};

/** "iab" -> "IAB", "job_level" -> "Job level", "has_children" -> "Children". */
export function prettyName(s: string): string {
  if (NAMES[s]) return NAMES[s];
  const t = s.replace(/_/g, " ").trim().replace(/^(?:is|has) (?=\S{2})/i, "");
  if (t.length <= 3 && !/^(age|sex|car|pet|dog|cat|art|job|web|app|own)$/i.test(t)) return t.toUpperCase();
  return t[0].toUpperCase() + t.slice(1);
}

const hit = (t: BrowseItem): TraitHit => ({ code: t.code, label: t.label, domain: t.domain, size: t.size, availability_note: t.availability_note, score: 0 });

/** Opens a group as a filter (From/To or a tick list), and says whether a rule already uses it. */
export interface GroupFilters { editor: (f: QuickField, close: () => void) => ReactNode; inUse: (key: string) => boolean }

const FEW = 24; // groups shown per category until "Show all"

/** Every category of the drive on one page, each group a filter. */
function Everything({ cats, filters, onOpen }: { cats: TraitCategory[]; filters: GroupFilters; onOpen: (domain: string, name: string) => void }) {
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const [whole, setWhole] = useState<Set<string>>(new Set());
  const [find, setFind] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const words = find.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = cats.map((c) => ({ ...c, names: words.length
    ? c.names.filter((n) => words.every((w) => `${prettyName(c.domain)} ${prettyName(n.name)} ${c.domain} ${n.name}`.toLowerCase().includes(w))) : c.names }))
    .filter((c) => c.names.length);
  const flip = (set: Set<string>, d: string) => { const x = new Set(set); if (x.has(d)) x.delete(d); else x.add(d); return x; };
  const allClosed = shown.every((c) => closed.has(c.domain));
  return (
    <div className="everything">
      <div className="cat-head">
        <h2>All filters</h2>
        <input type="search" placeholder="Find a filter…" aria-label="Find a filter" value={find} onChange={(e) => setFind(e.target.value)} />
        <button onClick={() => setClosed(allClosed ? new Set() : new Set(shown.map((c) => c.domain)))}>{allClosed ? "Expand all" : "Collapse all"}</button>
      </div>
      <div className="every-list">
        {shown.map((c) => {
          const open = words.length > 0 || !closed.has(c.domain);
          const names = words.length || whole.has(c.domain) ? c.names : c.names.slice(0, FEW);
          const now = editing && c.names.find((n) => `${c.domain}.${n.name}` === editing);
          return (
            <section key={c.domain} aria-label={prettyName(c.domain)}>
              <h3><button aria-expanded={open} onClick={() => setClosed(flip(closed, c.domain))}>
                <span aria-hidden="true" className="caret">{open ? "▾" : "▸"}</span>{prettyName(c.domain)} <span className="n">{full(c.traits)}</span>
              </button></h3>
              {open && (
                <div className="every-names">
                  {names.map((n) => {
                    const key = `${c.domain}.${n.name}`;
                    return (
                      <button key={key} className={`quick-btn ${filters.inUse(key) ? "set" : ""}`} aria-expanded={editing === key}
                              onClick={() => setEditing(editing === key ? null : key)}>
                        {prettyName(n.name)}{n.traits > 1 && <span className="n">{full(n.traits)}</span>}{filters.inUse(key) && <span className="sr-only"> (in use)</span>}
                      </button>
                    );
                  })}
                  {names.length < c.names.length && <button className="link" onClick={() => setWhole(flip(whole, c.domain))}>Show all {full(c.names.length)}</button>}
                </div>
              )}
              {open && now && filters.editor({ key: editing!, title: prettyName(now.name) }, () => setEditing(null))}
              {open && now && now.traits > 1000 && <button className="link" onClick={() => onOpen(c.domain, now.name)}>Browse all {full(now.traits)}</button>}
            </section>
          );
        })}
        {shown.length === 0 && <p className="muted">No filter is called “{find}”. The search box above also looks inside every filter.</p>}
      </div>
    </div>
  );
}

export function CategoryBrowser({ entity, chosen, onPick, onPickMany, filters }: {
  entity: Entity; chosen: Set<string>; onPick: (t: TraitHit) => void;
  /** Ticked traits: `any` = one rule where any of them may match; else a rule each. */
  onPickMany?: (ts: TraitHit[], any: boolean) => void;
  /** With this, the browser opens on every category at once. */
  filters?: GroupFilters;
}) {
  const [every, setEvery] = useState(!!filters);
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
    api.traitCategories(entity).then((r) => {
      if (!live) return;
      const c = [...r].sort((a, b) => prettyName(a.domain).localeCompare(prettyName(b.domain)));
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

  const open = (d: string, n: string | null = null) => { setEvery(false); setDomain(d); setName(n); setFilter(""); if (d !== domain || n !== name || filter) setItems(null); };
  const cat = cats?.find((c) => c.domain === domain);
  const groups = cat && cat.names.length > 1 ? cat.names : [];

  return (
    <div className="browser" role="region" aria-label="All categories">
      <nav className="cats" aria-label="Categories">
        {cats === null && !error && <SkelLines n={7} />}
        {filters && cats && (
          <button className={every ? "on" : ""} aria-current={every ? "true" : undefined} onClick={() => setEvery(true)}>
            <span>All filters</span><span className="n">{full(cats.reduce((n, c) => n + c.traits, 0))}</span>
          </button>
        )}
        {cats?.map((c) => (
          <button key={c.domain} className={!every && c.domain === domain ? "on" : ""} aria-current={!every && c.domain === domain ? "true" : undefined}
                  onClick={() => open(c.domain)}>
            <span>{prettyName(c.domain)}</span><span className="n">{full(c.traits)}</span>
          </button>
        ))}
      </nav>
      {every && filters && <div className="cat-body">{cats ? <Everything cats={cats} filters={filters} onOpen={open} /> : error ? <p className="error">{error}</p> : <SkelLines n={6} />}</div>}
      {!every && <div className="cat-body">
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
      </div>}
    </div>
  );
}
