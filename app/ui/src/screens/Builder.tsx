import { useEffect, useId, useMemo, useRef, useState } from "react";
import { api, type CountResult, type Entity, type Info, type PlaceLevel, type TraitHit } from "../api";
import { compileGroups, type Group } from "../lib/builder";
import { CategoryBrowser } from "./Browse";
import { parse } from "../lib/expr";
import { compact, full } from "../lib/format";
import { groupsFor, modKey, newGroup, toAudience, useDebounced, withLabels, type BuilderState, type Mode } from "../state";

const MODES: { id: Mode; label: string }[] = [
  { id: "person", label: "People" },
  { id: "business", label: "Businesses" },
  { id: "people_at_business", label: "People at businesses" },
];

/** Page header for the builder: title, synthetic badge, and who we're searching for. */
export function BuilderHeader({ state, setState, synthetic, employers = true }: { state: BuilderState; setState: (s: BuilderState) => void; synthetic: boolean; employers?: boolean }) {
  return (
    <header className="page-head">
      <h1>Build an audience</h1>
      {synthetic && <span className="pill">Synthetic data</span>}
      <span className="spacer" />
      <div className="tabs" role="tablist" aria-label="Search for">
        {MODES.filter((m) => employers || m.id !== "people_at_business" || state.mode === m.id).map((m) => (
          <button key={m.id} role="tab" aria-selected={state.mode === m.id} className={state.mode === m.id ? "on" : ""}
                  onClick={() => state.mode !== m.id && setState({ ...state, mode: m.id, groups: [newGroup()], employerGroups: [newGroup()],
                                                                   rawExpr: "", rawEmployerExpr: "" })}>
            {m.label}
          </button>
        ))}
      </div>
    </header>
  );
}

/** The rows as a plain sentence: OR inside a row, "and" between rows, "excluding" for exclusions. */
export function sentence(groups: Group[]): string {
  const row = (g: Group) => [...new Map(g.traits.map((t) => [t.code, t.label])).values()].join(" or ");
  const inc = groups.filter((g) => !g.exclude && g.traits.length).map((g) => (g.location ? `in ${row(g)}` : row(g)));
  const exc = groups.filter((g) => g.exclude && g.traits.length).map(row);
  const head = inc.length ? inc.join(", and ") : "Everyone";
  return exc.length ? `${head}, excluding ${exc.join(" and ")}` : head;
}

function percent(n: number, of: number): string {
  if (!of) return "";
  const p = (100 * n) / of;
  if (p === 0 || p === 100) return `${p}%`;
  if (p < 0.01) return "under 0.01%";
  return `${p < 1 ? p.toFixed(2) : p < 10 ? p.toFixed(1) : Math.round(p)}%`;
}

/** The live count: how many match, how many can be reached, and the two main actions. */
export function CountCard({ state, count, info, onSave, onExport }: {
  state: BuilderState;
  count: { data?: CountResult; error?: Error; loading: boolean };
  info: Info;
  onSave: () => void;
  onExport: () => void;
}) {
  const business = state.mode === "business";
  const pab = state.mode === "people_at_business";
  const noun = business ? "businesses" : "people";
  const all = business ? info.businesses : info.people;
  const ok = !!count.data && !count.error;
  const description = !count.data
    ? ""
    : state.advanced
      ? count.data.description
      : pab
        ? `${sentence(state.groups)}, working at: ${sentence(state.employerGroups).replace(/^Everyone$/, "any business")}`
        : sentence(state.groups);
  const reach = count.data?.reach;
  const shown = useTween(count.data?.count ?? 0);
  return (
    <section className="hero count" aria-label="Live count" aria-live="polite">
      <div className="hero-main">
        <div className="hero-label">Matching {noun}</div>
        <div className="hero-num">
          <span className={`big ${count.error ? "stale" : ""} ${count.loading ? "busy" : ""}`} aria-hidden="true">{count.data ? full(shown) : "…"}</span>
          <span className="sr-only">{count.data ? `${full(count.data.count)} ${noun}` : "Counting"}</span>
          <span className="hero-meta">
            {count.loading
              ? "counting…"
              : ok
                ? [percent(count.data!.count, all) && `${percent(count.data!.count, all)} of all ${noun}`, `${count.data!.ms} ms`].filter(Boolean).join(" · ")
                : ""}
          </span>
        </div>
        {ok && all > 0 && (
          <div className="share" aria-hidden="true"><span style={{ width: `${Math.min(100, (count.data!.count / all) * 100)}%` }} /></div>
        )}
        {count.error && <p className="error">{count.error.message}{count.data ? " (showing the last valid count)" : ""}</p>}
        {count.data && <p className="description" title={count.data.description}>{description}</p>}
        {ok && count.data!.count > 0 && count.data!.count < 200 && (
          <p className="hint">
            Small audience. Try a wider location, put similar traits in the same row (any of), or add a
            decision-maker trait such as job level.
          </p>
        )}
      </div>
      <div className="hero-side">
        {reach && (
          <div className="reach">
            <div className="tile email"><div>With email</div><strong>{ok ? full(reach.email) : "…"}</strong></div>
            <div className="tile phone"><div>With phone</div><strong>{ok ? full(reach.phone) : "…"}</strong></div>
          </div>
        )}
        <div className="hero-actions">
          <button className="ghost" onClick={onSave} title={`${modKey}S`}>Save</button>
          <button className="primary" disabled={!ok || count.data!.count === 0} onClick={onExport} title={`${modKey}E`}>Export audience</button>
        </div>
      </div>
    </section>
  );
}

/** The big number rolls to its new value (about a quarter second) unless the system asks for
 *  reduced motion; screen readers get the final value only. */
function useTween(target: number) {
  const [value, setValue] = useState(target);
  const from = useRef(target);
  useEffect(() => {
    const still = typeof window.matchMedia !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (still || from.current === target) {
      from.current = target;
      setValue(target);
      return;
    }
    const start = performance.now(), a = from.current, ms = 260;
    let frame = 0;
    const step = () => {
      const k = Math.min(1, Math.max(0, (performance.now() - start) / ms));
      const v = Math.round(a + (target - a) * (1 - (1 - k) ** 3));
      from.current = v;
      setValue(v);
      if (k < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [target]);
  return value;
}

export function Builder({ state, setState }: { state: BuilderState; setState: (s: BuilderState) => void }) {
  const [problem, setProblem] = useState<string | null>(null);
  const set = (patch: Partial<BuilderState>) => setState({ ...state, ...patch });
  const mainEntity: Entity = state.mode === "business" ? "business" : "person";
  const pab = state.mode === "people_at_business";

  const toggleAdvanced = async (on: boolean) => {
    setProblem(null);
    if (on) {
      set({ advanced: true, rawExpr: compileGroups(state.groups) ?? "", rawEmployerExpr: compileGroups(state.employerGroups) ?? "" });
      return;
    }
    // Back to groups: only when the expressions have the group shape (AND of any-of groups).
    const groups = groupsFor(state.rawExpr.trim() || null);
    const employerGroups = pab ? groupsFor(state.rawEmployerExpr.trim() || null) : [newGroup()];
    if (!groups || !employerGroups) {
      setProblem("This expression can't be shown as rules (it nests AND inside OR, or similar). Keep editing it here, or clear it to start over.");
      return;
    }
    setState({
      ...state,
      advanced: false,
      groups: await withLabels(groups, mainEntity),
      employerGroups: pab ? await withLabels(employerGroups, "business") : state.employerGroups,
    });
  };

  const advanced = (
    <div className="card-foot">
      <label className="advanced-toggle">
        <input type="checkbox" checked={state.advanced} onChange={(e) => toggleAdvanced(e.target.checked)} />
        Advanced: edit the expression
      </label>
      {problem && <p className="error">{problem}</p>}
    </div>
  );

  if (state.advanced) {
    return (
      <section className="rules-card" aria-label="Audience">
        <div className="raw-area">
          {pab && (
            <RawEditor label="The business (employer traits)" value={state.rawEmployerExpr} onChange={(v) => set({ rawEmployerExpr: v })} />
          )}
          <RawEditor label={pab ? "The person" : "Expression"} value={state.rawExpr} onChange={(v) => set({ rawExpr: v })} />
          <p className="muted small">
            Traits by code, combined with AND, OR, NOT and brackets. Quote codes with spaces:{" "}
            <code>"intent.Home&gt;Solar Energy"</code>. Empty means everyone.
          </p>
        </div>
        {advanced}
      </section>
    );
  }
  return (
    <>
      {pab && (
        <section className="rules-card" aria-label="The business">
          <div className="card-title">The business they work at</div>
          <Rules entity="business" groups={state.employerGroups} onChange={(g) => set({ employerGroups: g })}
                 placeholder="Describe the business, e.g. software companies using Salesforce" />
        </section>
      )}
      <section className="rules-card" aria-label={pab ? "The person" : "Audience"}>
        {pab && <div className="card-title">The person</div>}
        <Rules entity={mainEntity} groups={state.groups} onChange={(g) => set({ groups: g })} searchId="trait-search"
               placeholder={mainEntity === "person" ? "Describe who you're looking for, e.g. new movers in Texas" : "Describe the business, e.g. software companies in Ohio"} />
        {advanced}
      </section>
    </>
  );
}

function RawEditor({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  let problem: string | null = null;
  if (value.trim()) {
    try {
      parse(value);
    } catch (e) {
      problem = (e as Error).message;
    }
  }
  return (
    <label className="raw">
      {label}
      <textarea rows={3} value={value} onChange={(e) => onChange(e.target.value)} spellCheck={false} aria-invalid={!!problem} />
      {problem && <span className="error">{problem}</span>}
    </label>
  );
}

// Plain-words examples for an empty audience: they fill the search box, they don't add anything.
const PERSON_STARTERS = ["homeowners", "new movers", "interested in solar", "dog owners"];
const BUSINESS_STARTERS = ["software companies", "restaurants", "uses Salesforce"];

const isPlace = (t: TraitHit) => t.domain === "geo" || t.code.startsWith("geo.");

/** A row's heading: AND between rows, OR between the chips inside a row, NOT for exclusions. */
function rowLabel(g: Group, firstInclude: boolean): string {
  if (g.exclude) return "But not";
  if (g.location) return "Located in";
  return firstInclude ? "Must be" : "And any of";
}

function Rules({ entity, groups, onChange, searchId, placeholder }: {
  entity: Entity;
  groups: Group[];
  onChange: (g: Group[]) => void;
  searchId?: string;
  placeholder: string;
}) {
  const [picking, setPicking] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [orOpen, setOrOpen] = useState<string | null>(null);
  const [prefill, setPrefill] = useState<{ text: string }>();
  const update = (id: string, patch: Partial<Group>) => onChange(groups.map((g) => (g.id === id ? { ...g, ...patch } : g)));
  const addTo = (g: Group, t: TraitHit) =>
    !g.traits.some((x) => x.code === t.code) && update(g.id, { traits: [...g.traits, { code: t.code, label: t.label }] });
  const chip = (t: TraitHit) => ({ code: t.code, label: t.label });
  const used = new Set(groups.flatMap((g) => g.traits.map((t) => t.code)));
  // Drop rows left empty (except one, so there is always somewhere to add).
  const tidy = (gs: Group[]) => {
    const kept = gs.filter((g) => g.traits.length);
    return kept.length ? kept : [newGroup()];
  };

  /** The big search adds a new rule: places to the location row, anything else as a new AND row. */
  const addRule = (t: TraitHit) => {
    if (used.has(t.code)) return;
    if (isPlace(t)) {
      const loc = groups.find((g) => g.location && !g.exclude);
      if (loc) return addTo(loc, t);
      return onChange(tidy([...groups, { ...newGroup(false, true), traits: [chip(t)] }]));
    }
    const empty = groups.find((g) => !g.exclude && !g.location && !g.traits.length);
    if (empty) return addTo(empty, t);
    onChange([...groups, { ...newGroup(), traits: [chip(t)] }]);
  };
  const addPlace = (t: TraitHit) => {
    const loc = groups.find((g) => g.location && !g.exclude);
    if (loc) return addTo(loc, t);
    onChange(tidy([...groups, { ...newGroup(false, true), traits: [chip(t)] }]));
  };
  const remove = (id: string) => onChange(tidy(groups.filter((x) => x.id !== id)));
  const removeChip = (g: Group, code: string) => {
    const traits = g.traits.filter((x) => x.code !== code);
    onChange(traits.length || g.id === orOpen ? groups.map((x) => (x.id === g.id ? { ...x, traits } : x)) : tidy(groups.map((x) => (x.id === g.id ? { ...x, traits } : x))));
  };
  const addEmpty = (exclude: boolean) => {
    const g = newGroup(exclude);
    onChange([...groups.filter((x) => x.traits.length || x.exclude || x.location), g]);
    setOrOpen(g.id);
  };

  // Rows to draw: every group with traits, plus an empty one the user is filling in.
  const shown = groups.filter((g) => g.traits.length || g.id === orOpen || (g.exclude && !g.traits.length));
  let firstInclude = true;
  return (
    <div className="rules">
      <div className="search-row">
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
        <TraitSearch entity={entity} id={searchId} onPick={addRule} placeholder={placeholder} big prefill={prefill}
                     hint={searchId ? `${modKey}K to search` : undefined} />
        <button className={`browse-btn ${browsing ? "on" : ""}`} onClick={() => setBrowsing(!browsing)} aria-expanded={browsing}>
          <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></svg>
          {browsing ? "Close categories" : "All categories"}
        </button>
      </div>
      {browsing && <CategoryBrowser entity={entity} chosen={used} onPick={addRule} />}
      {used.size === 0 && !browsing && (
        <div className="starters">
          <span className="starters-label">Try</span>
          {(entity === "person" ? PERSON_STARTERS : BUSINESS_STARTERS).map((t) => (
            <button key={t} className="starter" onClick={() => setPrefill({ text: t })}>{t}</button>
          ))}
        </div>
      )}
      {shown.map((g) => {
        const label = rowLabel(g, firstInclude);
        if (!g.exclude && !g.location) firstInclude = false;
        const kind = g.exclude ? "exclude" : g.location ? "location" : label === "Must be" ? "must" : "and";
        const searching = orOpen === g.id || !g.traits.length;
        return (
          <div key={g.id} className={`rule ${kind}`}>
            <span className="rule-label">{label}</span>
            <div className="rule-body">
              <div className="chips">
                {g.traits.map((t, i) => (
                  <span key={t.code} className="chip-wrap">
                    {i > 0 && <span className="or">or</span>}
                    <span className="chip" title={t.code}>
                      {t.label}
                      <button aria-label={`Remove ${t.label}`} onClick={() => removeChip(g, t.code)}>×</button>
                    </span>
                  </span>
                ))}
                {!searching && !g.location && (
                  <button className="add-or" onClick={() => setOrOpen(g.id)}>+ Or</button>
                )}
                {g.location && (
                  <button className="add-or" onClick={() => setPicking(true)} aria-expanded={picking}>+ Place</button>
                )}
              </div>
              {searching && !g.location && (
                <TraitSearch entity={entity} autoFocus={orOpen === g.id} onPick={(t) => { addTo(g, t); setOrOpen(null); }}
                             onDone={() => setOrOpen(null)}
                             placeholder={g.exclude ? "Who to leave out…" : g.traits.length ? "Or…" : "Search traits for this rule…"} />
              )}
            </div>
            <div className="rule-actions">
              {!g.location && (
                <button className="quiet" onClick={() => update(g.id, { exclude: !g.exclude })}>{g.exclude ? "Include" : "Exclude"}</button>
              )}
              {(groups.length > 1 || g.traits.length > 0) && (
                <button className="quiet" aria-label={`Remove rule: ${label}`} onClick={() => remove(g.id)}>Remove</button>
              )}
            </div>
          </div>
        );
      })}
      <div className="rules-foot">
        <button className="link strong" onClick={() => addEmpty(false)}>+ Add a rule</button>
        <button className="link strong" onClick={() => addEmpty(true)}>+ Leave some out</button>
        <button className="link strong" onClick={() => setPicking(!picking)} aria-expanded={picking}>
          {picking ? "Close the location picker" : "+ Add a location"}
        </button>
      </div>
      {picking && <LocationPicker entity={entity} chosen={used} onPick={addPlace} />}
    </div>
  );
}

function TraitSearch({ entity, onPick, id, placeholder, big, hint, autoFocus, onDone, prefill }: {
  entity: Entity;
  /** Text put into the box from outside (the starter examples); a new object each time. */
  prefill?: { text: string };
  onPick: (t: TraitHit) => void;
  id?: string;
  placeholder: string;
  big?: boolean;
  hint?: string;
  autoFocus?: boolean;
  onDone?: () => void;
}) {
  const [q, setQ] = useState("");
  const dq = useDebounced(q, 200);
  const [hits, setHits] = useState<TraitHit[]>([]);
  const [active, setActive] = useState(0);
  const [none, setNone] = useState(false); // searched, and nothing matched
  const [open, setOpen] = useState(true);
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!prefill) return;
    setQ(prefill.text);
    setOpen(true);
    input.current?.focus();
  }, [prefill]);
  useEffect(() => {
    let live = true;
    if (dq.trim().length < 2) {
      setHits([]);
      setNone(false);
      return;
    }
    api.searchTraits(entity, dq, 12).then((h) => live && (setHits(h), setActive(0), setNone(h.length === 0)), () => live && setHits([]));
    return () => {
      live = false;
    };
  }, [dq, entity]);
  const pick = (t: TraitHit) => {
    onPick(t);
    setQ("");
    setHits([]);
    setNone(false);
  };
  const showing = open && hits.length > 0;
  return (
    <div className={`search ${big ? "big" : ""}`}>
      <input id={id} ref={input} placeholder={placeholder} value={q} autoFocus={autoFocus}
             aria-label={big ? (entity === "person" ? "Describe who you're looking for" : "Describe the business") : "Search traits for this rule"}
             role="combobox" aria-autocomplete="list" aria-expanded={showing} aria-controls={listId}
             aria-activedescendant={showing ? `${listId}-${active}` : undefined}
             onChange={(e) => { setQ(e.target.value); setOpen(true); }}
             onFocus={() => setOpen(true)}
             onBlur={() => setTimeout(() => { setOpen(false); if (!q) onDone?.(); }, 150)}
             onKeyDown={(e) => {
               if (e.key === "ArrowDown") { e.preventDefault(); setOpen(true); setActive((a) => Math.min(a + 1, hits.length - 1)); }
               if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
               if (e.key === "Enter" && showing && hits[active]) pick(hits[active]);
               if (e.key === "Escape") { setOpen(false); onDone?.(); }
             }} />
      {hint && !q && <span className="kbd-hint">{hint}</span>}
      {open && none && q.trim().length >= 2 && dq === q && (
        <p className="dropdown no-match" role="status">No traits match “{q.trim()}”. Try other words, or open All categories.</p>
      )}
      {showing && (
        <ul className="dropdown" role="listbox" id={listId} aria-label="Matching traits">
          {hits.map((h, i) => (
            <li key={h.code} id={`${listId}-${i}`} role="option" aria-selected={i === active} className={i === active ? "active" : ""}
                onMouseDown={() => pick(h)}>
              <span className="label">{h.label}</span>
              <span className="tag">{isPlace(h) ? "place" : h.domain}</span>
              <span className="size">{compact(h.size)}</span>
              {h.availability_note && <span className="note">{h.availability_note}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const LEVELS: { id: PlaceLevel; label: string }[] = [
  { id: "state", label: "State" },
  { id: "county", label: "County" },
  { id: "zip5", label: "ZIP" },
  { id: "dma", label: "DMA" },
  { id: "cbsa", label: "CBSA" },
];
const SHOW = 300;

/** States first; pick a state to list its counties, ZIPs, DMAs and CBSAs (list_places). */
export function LocationPicker({ entity, chosen, onPick }: { entity: Entity; chosen: Set<string>; onPick: (t: TraitHit) => void }) {
  const [level, setLevel] = useState<PlaceLevel>("state");
  const [parent, setParent] = useState<string>("");
  const [states, setStates] = useState<TraitHit[]>([]);
  const [places, setPlaces] = useState<TraitHit[] | null>(null);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.listPlaces(entity, "state").then(setStates, (e: Error) => setError(e.message));
  }, [entity]);
  useEffect(() => {
    let live = true;
    setPlaces(null);
    setError(null);
    if (level === "state") {
      setPlaces(states);
      return;
    }
    if (!parent) return;
    api.listPlaces(entity, level, parent).then((p) => live && setPlaces(p), (e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [entity, level, parent, states]);

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return (places ?? []).filter((p) => !f || p.label.toLowerCase().includes(f) || p.code.toLowerCase().includes(f));
  }, [places, filter]);
  const stateCode = (t: TraitHit) => t.code.slice("geo.state=".length);
  const levelName = LEVELS.find((l) => l.id === level)!.label;

  return (
    <div className="picker" role="region" aria-label="Location picker">
      <div className="row">
        <div className="tabs small" role="tablist" aria-label="Place type">
          {LEVELS.map((l) => (
            <button key={l.id} role="tab" aria-selected={level === l.id} className={level === l.id ? "on" : ""}
                    onClick={() => { setLevel(l.id); setFilter(""); }}>{l.label}</button>
          ))}
        </div>
        {level !== "state" && (
          <select aria-label="State" value={parent} onChange={(e) => setParent(e.target.value)}>
            <option value="">Choose a state…</option>
            {states.map((s) => <option key={s.code} value={stateCode(s)}>{s.label}</option>)}
          </select>
        )}
        <input className="grow" placeholder="Filter…" aria-label="Filter places" value={filter} onChange={(e) => setFilter(e.target.value)} />
      </div>
      {error && <p className="error">{error}</p>}
      {level !== "state" && !parent ? (
        <p className="muted">Choose a state to list its {levelName === "ZIP" ? "ZIP codes" : `${levelName}s`}.</p>
      ) : places === null ? (
        <p className="muted">Loading…</p>
      ) : (
        <ul className="places">
          {shown.slice(0, SHOW).map((p) => (
            <li key={p.code}>
              <button className="place" disabled={chosen.has(p.code)} onClick={() => onPick(p)} title={p.code}>
                <span>{p.label}</span><span className="size">{compact(p.size)}</span>
              </button>
              {level === "state" && (
                <button className="link small" onClick={() => { setParent(stateCode(p)); setLevel("county"); setFilter(""); }}
                        aria-label={`Places in ${p.label}`}>within ›</button>
              )}
            </li>
          ))}
          {shown.length === 0 && <li className="muted">No places match.</li>}
          {shown.length > SHOW && <li className="muted">{full(shown.length - SHOW)} more: type to filter.</li>}
        </ul>
      )}
    </div>
  );
}

export { toAudience };
