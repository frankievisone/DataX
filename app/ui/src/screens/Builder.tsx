import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { api, type Audience, type CountResult, type Entity, type Info, type PlaceLevel, type TraitHit } from "../api";
import { compileGroups, type Group } from "../lib/builder";
import { CategoryBrowser } from "./Browse";
import { effectText, SentencePanel, useCounts, type NewRule } from "./Sentence";
import { isPlace, isRange, isSentence } from "../lib/sentence";
import { groupKey, runs, type Run } from "../lib/bands";
import { FilterEditor, filterRow, leaveOut, setFilter, useQuickFields, type QuickField } from "./Quick";
import { SkelLines, TileLoader } from "../Loading";
import { parse } from "../lib/expr";
import { compact, full } from "../lib/format";
import { groupsFor, modKey, newGroup, toAudience, useDebounced, withLabels, type BuilderState, type Mode } from "../state";

const MODES: { id: Mode; label: string }[] = [
  { id: "person", label: "People" },
  { id: "business", label: "Businesses" },
  { id: "people_at_business", label: "People at businesses" },
];

/** Page header for the builder: title and who we're searching for. */
export function BuilderHeader({ state, setState, employers = true }: { state: BuilderState; setState: (s: BuilderState) => void; synthetic?: boolean; employers?: boolean }) {
  return (
    <header className="page-head">
      <div className="titles">
        <p className="eyebrow">Private data directory</p>
        <h1>Build a view</h1>
        <p className="sub">Combine filters to build a view of your directory.</p>
      </div>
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
  const row = (g: Group) => runs(g.traits).map((r) => r.label).join(" or ");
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

const MAIL = <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M3.5 6.5l8.5 6 8.5-6" /></svg>;
const PHONE = <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M5 4h3l2 5-2.5 1.5a11 11 0 0 0 6 6L15 14l5 2v3a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z" /></svg>;

/** The match summary: how many match, out of how many, how many can be reached, Save and
 *  Export. Graphite, to echo the unlock panel. */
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
  const n = count.data?.count ?? 0;
  const description = !count.data
    ? ""
    : state.advanced
      ? count.data.description
      : pab
        ? `${sentence(state.groups)}, working at: ${sentence(state.employerGroups).replace(/^Everyone$/, "any business")}`
        : sentence(state.groups);
  const reach = count.data?.reach;
  const shown = useTween(n);
  // How far the last edit moved the count (same kind of record only); hidden when it didn't move.
  const [delta, setDelta] = useState<number | null>(null);
  const settled = useRef<{ n: number; mode: string } | null>(null);
  useEffect(() => {
    if (!ok || count.loading) return;
    const p = settled.current;
    setDelta(p && p.mode === state.mode && p.n !== n ? n - p.n : null);
    settled.current = { n, mode: state.mode };
  }, [ok, count.loading, n, state.mode]);
  const pct = ok ? percent(n, all) : "";
  return (
    <section className="hero count" aria-label="Live count" aria-live="polite" aria-busy={count.loading}>
      <div className="hero-top">
        <span className="hero-label"><span className="dot" aria-hidden="true" />Matches</span>
        <span className="hero-label quiet">
          {count.loading ? <><TileLoader size={16} />Counting</> : count.error && count.data ? "Last valid count" : "Current view"}
        </span>
      </div>
      <div className="hero-num">
        {count.data ? (
          <span className={`big ${count.error ? "stale" : ""} ${count.loading ? "busy" : ""}`} aria-hidden="true">{full(shown)}</span>
        ) : <span className="sk dark sk-num" aria-hidden="true" />}
        <span className="sr-only">{count.data ? `${full(n)} ${noun}` : "Counting"}</span>
        <span className="hero-noun" aria-hidden="true">matching {noun}</span>
      </div>
      <p className="hero-meta">
        {ok ? <>{pct && `${pct} of `}{full(all)} {business ? "businesses" : "records"}<span className="ms"> · {count.data!.ms} ms</span></> : `of ${full(all)} ${business ? "businesses" : "records"}`}
        {ok && delta !== null && (
          <span key={`${n}-${delta}`} className={`delta ${delta < 0 ? "down" : "up"}`}>
            <span aria-hidden="true">{delta < 0 ? "▾" : "▴"}</span>{delta < 0 ? "−" : "+"}{full(Math.abs(delta))}
            <span className="sr-only"> from the last change</span>
          </span>
        )}
      </p>
      <div className={`share ${count.loading ? "scan" : ""}`} aria-hidden="true"><span style={{ width: ok && all > 0 ? `${Math.min(100, (n / all) * 100)}%` : 0 }} /></div>
      {reach && (
        <div className="reach">
          <div className="tile email">{MAIL}<strong>{ok ? full(reach.email) : "…"}</strong><div>With email</div></div>
          <div className="tile phone">{PHONE}<strong>{ok ? full(reach.phone) : "…"}</strong><div>With phone</div></div>
        </div>
      )}
      {!count.data && !count.error && (
        <div className="reach" aria-hidden="true">
          <div className="tile">{MAIL}<span className="sk dark" /><div>With email</div></div>
          <div className="tile">{PHONE}<span className="sk dark" style={{ ["--d" as string]: "120ms" }} /><div>With phone</div></div>
        </div>
      )}
      {count.error && <p className="error" role="alert">{count.error.message}{count.data ? " The figures above are from the last valid view." : ""}</p>}
      {ok && n === 0 && <p className="hint">Nothing matches every rule. Remove a rule, or use + Or to add alternatives.</p>}
      {ok && n > 0 && n < 200 && <p className="hint">Want a wider match? Use + Or to add alternatives, or try a wider location.</p>}
      {count.data && <p className="description" title={count.data.description}>{description}</p>}
      <div className="hero-actions">
        <button className="ghost" onClick={onSave} title={`${modKey}S`}>
          <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M6 3h12v18l-6-4-6 4z" /></svg>
          Save
        </button>
        <button className="primary" disabled={!ok || n === 0} onClick={onExport} title={`${modKey}E`}>
          <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 4v11M7 10l5 5 5-5" /><path d="M5 20h14" /></svg>
          Export
        </button>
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

/** Undo/redo of the builder (App keeps the history). */
export type History = { undo: () => void; redo: () => void; canUndo: boolean; canRedo: boolean };

const UNDO = <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 14L4 9l5-5" /><path d="M4 9h11a5 5 0 0 1 0 10h-3" /></svg>;
const REDO = <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 14l5-5-5-5" /><path d="M20 9H9a5 5 0 0 0 0 10h3" /></svg>;

export function Builder({ state, setState, history, count, version }: {
  state: BuilderState; setState: (s: BuilderState) => void; history?: History;
  /** The view's current count: at 0 the rules explain themselves without being asked. */
  count?: number;
  /** Changes when opt-outs change, so remembered counts are asked again. */
  version?: number;
}) {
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

  // Collapsed by default; opening it switches to the expression editor (same as before).
  const advanced = (
    <div className="card-foot">
      <button type="button" className="disclosure" aria-expanded={state.advanced} aria-controls="raw-area"
              onClick={() => toggleAdvanced(!state.advanced)}>
        <svg aria-hidden="true" width="10" height="10" viewBox="0 0 10 10"><path d="M3 1.5L7 5 3 8.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
        Advanced expression
      </button>
      {problem && <p className="error" role="alert">{problem}</p>}
    </div>
  );
  const head = (
    <div className="card-head">
      <div>
        <h2>Match rules</h2>
        <p className="sub">Every rule must match. Use + Or for alternatives within a rule; excluded rules remove anyone who matches them.</p>
      </div>
      {history && (
        <div className="history" role="group" aria-label="History">
          <button className="icon-btn" onClick={history.undo} disabled={!history.canUndo} aria-label="Undo" title={`Undo (${modKey.replace("+", "")} Z)`}>{UNDO}</button>
          <button className="icon-btn" onClick={history.redo} disabled={!history.canRedo} aria-label="Redo" title={`Redo (${modKey.replace("+", "")} ${modKey === "⌘" ? "⇧ Z" : "Y"})`}>{REDO}</button>
        </div>
      )}
    </div>
  );

  if (state.advanced) {
    return (
      <section className="rules-card" aria-label="Match rules">
        {head}
        <div className="raw-area" id="raw-area">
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
    <section className="rules-card" aria-label="Match rules">
      {head}
      {pab && <h3 className="card-title">The person</h3>}
      <Rules entity={mainEntity} groups={state.groups} onChange={(g) => set({ groups: g })} searchId="trait-search"
             audienceFor={(g) => toAudience({ ...state, groups: g })} noun={mainEntity === "person" ? "people" : "businesses"} count={count} version={version}
             placeholder={mainEntity === "person" ? "Describe who you're looking for" : "Describe the business"} />
      {pab && (
        <div className="employer" role="group" aria-labelledby="employer-title">
          <h3 className="card-title" id="employer-title">And the business they work at</h3>
          <Rules entity="business" groups={state.employerGroups} onChange={(g) => set({ employerGroups: g })}
                 audienceFor={(g) => toAudience({ ...state, employerGroups: g })} noun="people" count={count} version={version}
                 placeholder="Describe the business they work at" />
        </div>
      )}
      {advanced}
    </section>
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
const PERSON_STARTERS = ["homeowners in Ohio interested in solar", "women 35 to 54 with children", "dog owners but not renters"];
const BUSINESS_STARTERS = ["software companies in Texas", "50+ employees", "uses Salesforce but not HubSpot"];

/** What the big search looks in: everything, traits only, or places only. Only changes which
 *  suggestions are listed; a picked trait is added exactly as before. */
type Scope = "all" | "traits" | "places";
/** A request to search now: from the Search button (focus goes back to the box) or a type change (it stays). */
type Go = { n: number; focus: boolean };
const SCOPES: { id: Scope; label: string; title: string; placeholder?: string }[] = [
  { id: "all", label: "All", title: "Search traits and places" },
  { id: "traits", label: "Traits", title: "Search traits only, no places", placeholder: "Search traits: homeowners, interested in solar…" },
  { id: "places", label: "Places", title: "Search places only: states, counties, ZIPs, DMAs, CBSAs", placeholder: "Search places: Ohio, Cuyahoga, 44113…" },
];

/** A row's heading: AND between rows, OR between the chips inside a row, NOT for exclusions. */
function rowLabel(g: Group, firstInclude: boolean): string {
  if (g.exclude) return "But not";
  if (g.location) return "Located in";
  return firstInclude ? "Must be" : "And any of";
}

function Rules({ entity, groups, onChange, searchId, placeholder, audienceFor, noun, count, version }: {
  entity: Entity;
  groups: Group[];
  onChange: (g: Group[]) => void;
  searchId?: string;
  placeholder: string;
  /** The whole view with these rows in place of the current ones. */
  audienceFor: (g: Group[]) => Audience;
  /** What the view counts ("people"). */
  noun: string;
  count?: number;
  version?: number;
}) {
  const [sentence, setSentence] = useState<string | null>(null); // being checked in the panel
  useEffect(() => setSentence(null), [entity]);
  const [explain, setExplain] = useState(false);
  const [picking, setPicking] = useState<false | "top" | "foot">(false);
  const fields = useQuickFields(entity);
  // The filter being set: from the "Filter by" row, or from a chip in a rule (`row`).
  const [editing, setEditing] = useState<{ field: QuickField; row?: string } | null>(null);
  useEffect(() => { setEditing(null); setPicking(false); }, [entity]);
  const [browsing, setBrowsing] = useState(false);
  const [orOpen, setOrOpen] = useState<string | null>(null);
  const [prefill, setPrefill] = useState<{ text: string }>();
  const [scope, setScope] = useState<Scope>("all");
  const [go, setGo] = useState<Go>({ n: 0, focus: false });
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
  const addRule = (t: TraitHit) => { if (!used.has(t.code)) onChange(withRules(groups, [{ exclude: false, place: isPlace(t), traits: [t] }])); };
  /** Several traits from the categories: one row where any may match, or a row each (all must match). */
  const addMany = (ts: TraitHit[], any: boolean) => {
    const fresh = ts.filter((t) => !used.has(t.code));
    if (!fresh.length) return;
    const rows = any ? [{ ...newGroup(), traits: fresh.map(chip) }] : fresh.map((t) => ({ ...newGroup(), traits: [chip(t)] }));
    onChange(tidy([...groups, ...rows]));
  };
  const addPlace = (t: TraitHit) => {
    const loc = groups.find((g) => g.location && !g.exclude);
    if (loc) return addTo(loc, t);
    onChange(tidy([...groups, { ...newGroup(false, true), traits: [chip(t)] }]));
  };
  const remove = (id: string) => onChange(tidy(groups.filter((x) => x.id !== id)));
  const removeChip = (g: Group, r: Run) => {
    const traits = g.traits.filter((x) => !r.traits.some((t) => t.code === x.code));
    onChange(traits.length || g.id === orOpen ? groups.map((x) => (x.id === g.id ? { ...x, traits } : x)) : tidy(groups.map((x) => (x.id === g.id ? { ...x, traits } : x))));
  };
  const addEmpty = (exclude: boolean) => {
    const g = newGroup(exclude);
    onChange([...groups.filter((x) => x.traits.length || x.exclude || x.location), g]);
    setOrOpen(g.id);
  };

  // Rows to draw: every group with traits, plus an empty one the user is filling in.
  const shown = groups.filter((g) => g.traits.length || g.id === orOpen || (g.exclude && !g.traits.length));
  // What each rule does: the count without it, next to the count with everything.
  const filled = groups.filter((g) => g.traits.length);
  const explaining = filled.length >= 2 && (explain || count === 0);
  const effects = useCounts(explaining ? [audienceFor(groups), ...filled.map((g) => audienceFor(groups.filter((x) => x !== g)))] : [], version);
  const editorFor = (field: QuickField, close: () => void, row?: Group) => (
    <FilterEditor key={`${field.key} ${row?.id ?? ""}`} entity={entity} field={field} noun={noun} version={version} exclude={row?.exclude}
                  current={(row ?? filterRow(groups, field.key))?.traits.filter((t) => groupKey(t.code) === field.key) ?? []}
                  preview={(ts) => audienceFor(setFilter(groups, field.key, ts, row?.id))}
                  previewWithout={row ? undefined : (ts) => audienceFor(leaveOut(groups, ts))}
                  onApply={(ts) => { onChange(setFilter(groups, field.key, ts, row?.id)); close(); }}
                  onExclude={row ? undefined : (ts) => { onChange(leaveOut(groups, ts)); close(); }}
                  onClose={close} />
  );
  const filterEditor = (row?: Group) => editing && editorFor(editing.field, () => setEditing(null), row);
  let firstInclude = true;
  return (
    <div className="rules">
      <div className="search-row">
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
        <TraitSearch entity={entity} id={searchId} onPick={addRule} chosen={used} onBrowse={() => setBrowsing(true)} onSentence={setSentence} noun={noun} version={version}
                     effect={used.size ? (t) => audienceFor(withRules(groups, [{ exclude: false, place: isPlace(t), traits: [t] }])) : undefined} placeholder={SCOPES.find((x) => x.id === scope)!.placeholder ?? placeholder}
                     big prefill={prefill} scope={scope} go={go}
                     hint={searchId ? `${modKey.replace("+", "")} K` : undefined} />
        <button className="primary search-go" onClick={() => setGo((g) => ({ n: g.n + 1, focus: true }))}>Search</button>
      </div>
      <div className="search-opts">
        <span className="search-opts-label" id="search-type-label">Search in</span>
        <div className="tabs small scope" role="radiogroup" aria-label="Search type"
             onKeyDown={(e) => {
               // One tab stop; arrow keys move the choice, as in any radio group.
               const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
               if (!step) return;
               e.preventDefault();
               const i = (SCOPES.findIndex((x) => x.id === scope) + step + SCOPES.length) % SCOPES.length;
               setScope(SCOPES[i].id);
               setGo((g) => ({ n: g.n + 1, focus: false }));
             }}>
          {SCOPES.map((x) => (
            <button key={x.id} role="radio" aria-checked={scope === x.id} tabIndex={scope === x.id ? 0 : -1}
                    className={scope === x.id ? "on" : ""} title={x.title}
                    onClick={() => { setScope(x.id); setGo((g) => ({ n: g.n + 1, focus: false })); }}>{x.label}</button>
          ))}
        </div>
        <button className={`browse-btn ${browsing ? "on" : ""}`} onClick={() => setBrowsing(!browsing)} aria-expanded={browsing}>
          <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></svg>
          {browsing ? "Close filters" : "All filters"}
        </button>
      </div>
      <div className="quick" role="group" aria-label="Filter by">
        <span className="search-opts-label" aria-hidden="true">Filter by</span>
        {fields.map((f) => (
          <button key={f.key} className={`quick-btn ${filterRow(groups, f.key) ? "set" : ""}`} aria-expanded={editing?.field.key === f.key && !editing.row}
                  onClick={() => { setPicking(false); setEditing(editing?.field.key === f.key && !editing.row ? null : { field: f }); }}>
            {f.title}{filterRow(groups, f.key) && <span className="sr-only"> (in use)</span>}
          </button>
        ))}
        <button className={`quick-btn ${groups.some((g) => g.location && !g.exclude && g.traits.length) ? "set" : ""}`} aria-expanded={picking === "top"}
                onClick={() => { setEditing(null); setPicking(picking === "top" ? false : "top"); }}>Location</button>
      </div>
      {editing && !editing.row && filterEditor()}
      {picking === "top" && <LocationPicker entity={entity} chosen={used} onPick={addPlace} />}
      {sentence !== null && (
        <SentencePanel entity={entity} text={sentence} noun={noun} adds={(rs) => rs.reduce(([g, n]: [Group[], number], x): [Group[], number] => { const next = withRules(g, [x]); return [next, n + (next === g ? 0 : 1)]; }, [groups, 0])[1]} onClose={() => { setSentence(null); if (searchId) document.getElementById(searchId)?.focus(); }}
                       preview={(rs) => audienceFor(withRules(groups, rs))}
                       existing={(key) => { const g = filterRow(groups, key); return g ? runs(g.traits).map((r) => r.label).join(" or ") : null; }}
                       onAdd={(rs) => { onChange(withRules(groups, rs)); setSentence(null); if (searchId) document.getElementById(searchId)?.focus({ preventScroll: true }); }} />
      )}
      {browsing && <CategoryBrowser entity={entity} chosen={used} onPick={addRule} onPickMany={addMany}
                                   filters={{ editor: editorFor, inUse: (key) => groups.some((g) => g.traits.some((t) => groupKey(t.code) === key)) }} />}
      {used.size === 0 && !browsing && sentence === null && (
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
            <span className="rule-label">{label}<span className="sr-only">{g.exclude ? ": anyone matching any of these is removed" : g.traits.length > 1 ? ": at least one of these" : ""}</span></span>
            <div className="rule-body">
              <div className="chips">
                {runs(g.traits).map((r, i) => {
                  const field = r.key ? fields.find((f) => f.key === r.key) ?? { key: r.key, title: r.label.split(": ")[0] } : null;
                  return (
                    <span key={r.traits[0].code} className="chip-wrap">
                      {i > 0 && <span className="or">or</span>}
                      <span className="chip" title={r.traits.map((t) => t.code).join("\n")}>
                        {field ? (
                          <button className="chip-text chip-edit" aria-label={`Change ${r.label}`} aria-expanded={editing?.row === g.id && editing.field.key === field.key}
                                  onClick={() => setEditing(editing?.row === g.id && editing.field.key === field.key ? null : { field, row: g.id })}>{r.label}</button>
                        ) : <span className="chip-text">{r.label}</span>}
                        <button aria-label={`Remove ${r.label}`} onClick={() => removeChip(g, r)}>×</button>
                      </span>
                    </span>
                  );
                })}
                {!searching && !g.location && (
                  <button className="add-or" onClick={() => setOrOpen(g.id)}>+ Or</button>
                )}
                {g.location && (
                  <button className="add-or" onClick={() => setPicking("foot")} aria-expanded={!!picking}>+ Place</button>
                )}
              </div>
              {searching && !g.location && (
                <TraitSearch entity={entity} autoFocus={orOpen === g.id} onPick={(t) => { addTo(g, t); setOrOpen(null); }}
                             onDone={() => setOrOpen(null)}
                             placeholder={g.exclude ? "Who to leave out…" : g.traits.length ? "Or…" : "Search traits for this rule…"} />
              )}
              {editing?.row === g.id && filterEditor(g)}
              {explaining && g.traits.length > 0 && (
                <p className="effect">{effectText(g, effects[0], effects[1 + filled.indexOf(g)], noun)}</p>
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
        <button className="link strong" onClick={() => addEmpty(false)}>+ Add rule</button>
        <button className="link strong" onClick={() => addEmpty(true)}>+ Exclude</button>
        <button className="link strong" onClick={() => setPicking(picking ? false : "foot")} aria-expanded={!!picking}>
          {picking ? "Close locations" : "+ Add location"}
        </button>
        {filled.length >= 2 && count !== 0 && (
          <button className="link strong" onClick={() => setExplain(!explain)} aria-expanded={explain}>{explain ? "Hide impact" : "Rule impact"}</button>
        )}
        {used.size > 0 && (
          <button className="link clear-all" onClick={() => { setOrOpen(null); onChange([newGroup()]); }}>Clear all</button>
        )}
      </div>
      {picking === "foot" && <LocationPicker entity={entity} chosen={used} onPick={addPlace} />}
    </div>
  );
}

function TraitSearch({ entity, onPick, id, placeholder, big, hint, autoFocus, onDone, prefill, scope = "all", go, chosen, onBrowse, onSentence, effect, noun, version }: {
  entity: Entity;
  /** Which suggestions to list (the big search's Search type). */
  scope?: Scope;
  /** Bumped by the Search button or the type switch: search now, without waiting for the pause in typing. */
  go?: Go;
  /** Text put into the box from outside (the starter examples); a new object each time. */
  prefill?: { text: string };
  onPick: (t: TraitHit) => void;
  id?: string;
  placeholder: string;
  big?: boolean;
  hint?: string;
  autoFocus?: boolean;
  onDone?: () => void;
  /** Codes already in the view: marked "Added" in the list. */
  chosen?: Set<string>;
  /** Opens All filters (offered when nothing matches). */
  onBrowse?: () => void;
  /** Build rules from a whole sentence (offered when the text describes more than one thing). */
  onSentence?: (text: string) => void;
  /** The view if this suggestion were added, to say how many would be left. */
  effect?: (t: TraitHit) => Audience;
  noun?: string;
  version?: number;
}) {
  const [q, setQ] = useState("");
  const dq = useDebounced(q, 200);
  const [hits, setHits] = useState<TraitHit[]>([]);
  const [active, setActive] = useState(0);
  const [none, setNone] = useState(false); // searched, and nothing matched
  const [asking, setAsking] = useState(false);
  const [open, setOpen] = useState(true);
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const first = useRef(0); // the row to start on: -1 when a sentence is offered
  useEffect(() => {
    if (!prefill) return;
    setQ(prefill.text);
    setOpen(true);
    input.current?.focus();
  }, [prefill]);
  // The Search button searches the text as it is now, skipping the pause in typing.
  const [now, setNow] = useState<string | null>(null);
  const keep = useRef(false); // a type change just asked to show the list: don't close it on blur
  const box = useRef<HTMLDivElement>(null);
  // The list can be open while focus is on the type switch: a click anywhere else closes it.
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      const t = e.target as Element;
      if (!box.current?.contains(t) && !t.closest?.(".search-opts")) setOpen(false);
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);
  useEffect(() => {
    if (!go?.n) return;
    setNow(q);
    setOpen(true);
    if (go.focus) input.current?.focus();
    else keep.current = true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [go]);
  const sq = now !== null && now === q ? now : dq;
  useEffect(() => {
    let live = true;
    if (sq.trim().length < 2) {
      setHits([]);
      setNone(false);
      return;
    }
    setAsking(true);
    // Places only: ask for more, since keyword ranking puts traits first, then keep the places.
    const ask = scope === "places" ? api.searchTraits(entity, sq, 60, true).then((h) => h.filter(isPlace).slice(0, 12))
      : api.searchTraits(entity, sq, 12, scope !== "traits");
    ask.then((h) => live && (setHits(h), setActive(first.current), setNone(h.length === 0)), () => live && setHits([]))
      .finally(() => live && setAsking(false));
    return () => {
      live = false;
    };
  }, [sq, entity, scope, go]);
  // Still waiting: typed but not yet searched, or the search is on its way.
  const pending = q.trim().length >= 2 && (q !== sq || asking);
  // With the box empty, the big search lists this session's recent picks (kept in memory only).
  const [recents, setRecents] = useState<TraitHit[]>(() => RECENT[entity] ?? []);
  useEffect(() => setRecents(RECENT[entity] ?? []), [entity]);
  /** Adds the trait. With `more` (Shift+click, Shift+Enter) the list stays open to add others. */
  const pick = (t: TraitHit, more = false) => {
    if (chosen?.has(t.code)) return;
    onPick(t);
    if (big) {
      RECENT[entity] = [t, ...(RECENT[entity] ?? []).filter((r) => r.code !== t.code)].slice(0, 5);
      setRecents(RECENT[entity]);
    }
    if (more) {
      setActive((a) => Math.min(a + 1, list.length - 1));
      return;
    }
    setOpen(false); // recent picks show on the next focus or arrow key, not over the rule just added
    setQ("");
    setHits([]);
    setNone(false);
  };
  const recent = big && !q.trim() && recents.length > 0;
  // In All, traits first then places, each under its own heading; the ranking within each is kept.
  const list = recent ? recents : scope === "all" ? [...hits.filter((h) => !isPlace(h)), ...hits.filter(isPlace)] : hits;
  const grouped = !recent && scope === "all" && list.some(isPlace) && list.some((h) => !isPlace(h));
  // A sentence: "Build rules from this" sits above the suggestions as row -1, and Enter takes it.
  // The same for a range ("income over 100k"), which no single trait answers.
  const offer = !!onSentence && scope !== "places" && !recent && (isSentence(q) || isRange(q, entity));
  const showing = open && ((list.length > 0 && (recent || q.trim().length >= 2)) || offer);
  const least = offer ? -1 : 0;
  first.current = least;
  useEffect(() => setActive(least), [recent, least]);
  const build = () => { setOpen(false); onSentence!(q); setQ(""); setHits([]); setNone(false); };
  const lit = showing && effect && list[active] && !chosen?.has(list[active].code) ? list[active] : null;
  const [left] = useCounts([lit && effect ? effect(lit) : null], version);
  const words = (recent ? "" : sq).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
  return (
    <div ref={box} className={`search ${big ? "big" : ""} ${pending ? "pending" : ""}`} aria-busy={pending}>
      <input id={id} ref={input} placeholder={placeholder} value={q} autoFocus={autoFocus}
             aria-label={big ? (entity === "person" ? "Describe who you're looking for" : "Describe the business") : "Search traits for this rule"}
             role="combobox" aria-autocomplete="list" aria-expanded={showing} aria-controls={listId}
             aria-activedescendant={showing ? `${listId}-${active < 0 ? "s" : active}` : undefined}
             onChange={(e) => { setQ(e.target.value); setOpen(true); }}
             onFocus={() => { keep.current = false; setOpen(true); }}
             onBlur={() => setTimeout(() => {
               if (document.activeElement === input.current) return;
               if (keep.current) { keep.current = false; return; }
               setOpen(false); if (!q) onDone?.();
             }, 150)}
             onKeyDown={(e) => {
               if (e.key === "ArrowDown") { e.preventDefault(); setOpen(true); setActive((a) => Math.min(a + 1, list.length - 1)); }
               if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => Math.max(a - 1, least)); }
               if (e.key === "Enter") {
                 if (showing && offer && active < 0) { e.preventDefault(); build(); }
                 else if (showing && list[active]) { e.preventDefault(); pick(list[active], e.shiftKey); }
                 else { setNow(q); setOpen(true); }
               }
               if (e.key === "Escape") { setOpen(false); onDone?.(); }
             }} />
      {hint && !q && <kbd className="kbd-hint" aria-hidden="true">{hint}</kbd>}
      {open && none && !offer && q.trim().length >= 2 && sq === q && (
        <div className="dropdown no-match" role="status">
          {scope === "places" ? `No places match “${q.trim()}”. Try a state, county, ZIP or DMA name, or + Add location.`
            : `No ${scope === "traits" ? "traits" : "traits or places"} match “${q.trim()}”. Try fewer or other words, or browse the categories.`}
          {onBrowse && scope !== "places" && (
            <button type="button" className="link strong" onMouseDown={(e) => { e.preventDefault(); setOpen(false); onBrowse(); }}>All filters</button>
          )}
        </div>
      )}
      {showing && (
        <ul className="dropdown" role="listbox" id={listId} aria-label={recent ? "Recent picks" : "Matching traits"}>
          {recent && <li role="presentation" className="group">Recent</li>}
          {offer && (
            <li id={`${listId}-s`} role="option" aria-selected={active < 0} className={`build-row ${active < 0 ? "active" : ""}`}
                onMouseDown={(e) => { e.preventDefault(); build(); }}>
              <span className="label">{isSentence(q) ? "Build rules from this sentence" : "Set this range"}</span>
              <kbd aria-hidden="true">Enter</kbd>
            </li>
          )}
          {list.map((h, i) => (
            <Fragment key={h.code}>
              {grouped && (i === 0 || isPlace(h) !== isPlace(list[i - 1])) && (
                <li role="presentation" className="group">{isPlace(h) ? "Places" : "Traits"}</li>
              )}
              <li id={`${listId}-${i}`} role="option" aria-selected={i === active}
                  aria-disabled={chosen?.has(h.code) || undefined}
                  className={`${i === active ? "active" : ""} ${chosen?.has(h.code) ? "added" : ""}`}
                  onMouseDown={(e) => { e.preventDefault(); pick(h, e.shiftKey); }}>
                <span className="label">{marked(h.label, words)}</span>
                {chosen?.has(h.code) && <span className="added-tag">Added</span>}
                <span className="tag">{isPlace(h) ? "place" : h.domain}</span>
                <span className="size">{compact(h.size)}</span>
                {h.availability_note && <span className="note">{h.availability_note}</span>}
              </li>
            </Fragment>
          ))}
          {lit && left !== null && (
            <li role="presentation" className="dropdown-foot effect-foot">With <b>{lit.label}</b> added: <b>{full(left)}</b> {noun}</li>
          )}
          {big && !recent && list.length > 1 && (
            <li role="presentation" className="dropdown-foot"><kbd>⇧</kbd> Shift+click or Shift+Enter adds and keeps this list open</li>
          )}
        </ul>
      )}
    </div>
  );
}

/** This session's recent picks per record type, in memory only (nothing is written to the computer). */
const RECENT: Partial<Record<Entity, TraitHit[]>> = {};

/** The label with the searched words marked (a word matches at the start of a label word). */
export function marked(label: string, words: string[]): ReactNode {
  if (!words.length) return label;
  const esc = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).sort((a, b) => b.length - a.length);
  const re = new RegExp(`\\b(${esc.join("|")})`, "gi");
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of label.matchAll(re)) {
    const at = m.index ?? 0;
    if (at > last) out.push(label.slice(last, at));
    out.push(<mark key={at}>{m[0]}</mark>);
    last = at + m[0].length;
  }
  if (last < label.length) out.push(label.slice(last));
  return out;
}

/** The rows with new rules added: places join the location row, anything else is a row of its
 *  own (the first empty row is used). A single trait that is already a rule is not added again;
 *  "fishing or hunting" keeps both even when fishing is a rule, so it never turns into "must hunt". */
export function withRules(groups: Group[], rules: NewRule[]): Group[] {
  let out = groups;
  for (const r of rules) {
    const row = r.exclude ? undefined : out.find((g) => !g.exclude && (r.place ? g.location : !g.location && !g.traits.length));
    const traits = r.traits.filter((t, i, all) => !row?.traits.some((x) => x.code === t.code) && all.findIndex((x) => x.code === t.code) === i)
      .map((t) => ({ code: t.code, label: t.label }));
    if (!traits.length) continue;
    const same = (g: Group) => (r.exclude ? !!g.exclude && traits.every((t) => g.traits.some((x) => x.code === t.code))
      : !g.exclude && g.traits.length === 1 && g.traits[0].code === traits[0].code);
    if (!(r.place && !r.exclude) && (r.exclude || traits.length === 1) && out.some(same)) continue;
    out = row ? out.map((g) => (g === row ? { ...g, traits: [...g.traits, ...traits] } : g))
      : [...out, { ...newGroup(r.exclude, r.place && !r.exclude), traits }];
    // A row of places first: drop the empty row it leaves behind.
    if (out.some((g) => g.traits.length)) out = out.filter((g) => g.traits.length);
  }
  return out;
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
        <SkelLines n={4} className="places-sk" />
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
