import { useEffect, useMemo, useState } from "react";
import { api, type CountResult, type Entity, type PlaceLevel, type TraitHit } from "../api";
import { compileGroups, describeGroups, type Group } from "../lib/builder";
import { parse } from "../lib/expr";
import { compact, full } from "../lib/format";
import { groupsFor, modKey, newGroup, toAudience, useDebounced, withLabels, type BuilderState, type Mode } from "../state";

const MODES: { id: Mode; label: string }[] = [
  { id: "person", label: "People" },
  { id: "business", label: "Businesses" },
  { id: "people_at_business", label: "People at businesses" },
];

export function Builder({ state, setState, count }: {
  state: BuilderState;
  setState: (s: BuilderState) => void;
  count: { data?: CountResult; error?: Error; loading: boolean };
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
      setProblem("This expression can't be shown as groups (it nests AND inside OR, or similar). Keep editing it here, or clear it to start over.");
      return;
    }
    setState({
      ...state,
      advanced: false,
      groups: await withLabels(groups, mainEntity),
      employerGroups: pab ? await withLabels(employerGroups, "business") : state.employerGroups,
    });
  };

  const description = !count.data
    ? ""
    : state.advanced
      ? count.data.description
      : pab
        ? `${describeGroups(state.groups)}, working at a business with ${describeGroups(state.employerGroups)}`
        : describeGroups(state.groups);

  return (
    <section className="builder">
      <div className="modes" role="tablist">
        {MODES.map((m) => (
          <button key={m.id} role="tab" aria-selected={state.mode === m.id} className={state.mode === m.id ? "on" : ""}
                  onClick={() => state.mode !== m.id && setState({ ...state, mode: m.id, groups: [newGroup()], employerGroups: [newGroup()],
                                                                   rawExpr: "", rawEmployerExpr: "" })}>
            {m.label}
          </button>
        ))}
      </div>

      {!state.advanced ? (
        <>
          {pab && (
            <>
              <h3>The business</h3>
              <Groups entity="business" groups={state.employerGroups} onChange={(g) => set({ employerGroups: g })} />
              <h3>The person</h3>
            </>
          )}
          <Groups entity={mainEntity} groups={state.groups} onChange={(g) => set({ groups: g })} first />
        </>
      ) : (
        <>
          {pab && (
            <RawEditor label="The business (employer traits)" value={state.rawEmployerExpr}
                       onChange={(v) => set({ rawEmployerExpr: v })} />
          )}
          <RawEditor label={pab ? "The person" : "Expression"} value={state.rawExpr} onChange={(v) => set({ rawExpr: v })} />
          <p className="muted small">
            Traits by code, combined with AND, OR, NOT and brackets. Quote codes with spaces:{" "}
            <code>"intent.Home&gt;Solar Energy"</code>. Empty means everyone.
          </p>
        </>
      )}

      <label className="advanced-toggle">
        <input type="checkbox" checked={state.advanced} onChange={(e) => toggleAdvanced(e.target.checked)} />
        Advanced: edit the expression
      </label>
      {problem && <p className="error">{problem}</p>}

      <div className="count" aria-live="polite">
        <span className={`big ${count.error ? "stale" : ""}`}>{count.data ? full(count.data.count) : "…"}</span>
        <span className="muted">
          {count.loading ? " counting…" : count.data && !count.error ? ` in ${count.data.ms} ms` : ""}
        </span>
        {count.error && <p className="error">{count.error.message}{count.data ? " (showing the last valid count)" : ""}</p>}
        {count.data && <p className="description" title={count.data.description}>{description}</p>}
        {count.data && !count.error && count.data.count > 0 && count.data.count < 200 && (
          <p className="hint">
            Small audience. Try a wider location, put similar traits in the same group (any of), or add a
            decision-maker trait such as job level.
          </p>
        )}
      </div>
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

function Groups({ entity, groups, onChange, first }: { entity: Entity; groups: Group[]; onChange: (g: Group[]) => void; first?: boolean }) {
  const [picking, setPicking] = useState(false);
  const update = (id: string, patch: Partial<Group>) => onChange(groups.map((g) => (g.id === id ? { ...g, ...patch } : g)));
  const addTrait = (g: Group, t: TraitHit) =>
    !g.traits.some((x) => x.code === t.code) && update(g.id, { traits: [...g.traits, { code: t.code, label: t.label }] });
  const addPlace = (t: TraitHit) => {
    const loc = groups.find((g) => g.location && !g.exclude);
    if (loc) return addTrait(loc, t);
    const g = { ...newGroup(false, true), traits: [{ code: t.code, label: t.label }] };
    // Replace a single empty group rather than leaving it dangling.
    const rest = groups.filter((x) => x.traits.length || x.location || groups.length > 1);
    onChange([...rest, g]);
  };
  let firstInclude = true;
  return (
    <div className="groups">
      {groups.map((g) => {
        const head = g.exclude
          ? "Exclude anyone with any of"
          : g.location
            ? (firstInclude ? "In any of these places" : "And in any of these places")
            : (firstInclude ? "Must have any of" : "And any of");
        if (!g.exclude) firstInclude = false;
        return (
          <div key={g.id} className={`group ${g.exclude ? "exclude" : ""} ${g.location ? "location" : ""}`}>
            <div className="group-head">
              <span>{head}</span>
              <span className="spacer" />
              <label><input type="checkbox" checked={!!g.exclude} onChange={(e) => update(g.id, { exclude: e.target.checked })} /> Exclude</label>
              {groups.length > 1 && <button className="link" onClick={() => onChange(groups.filter((x) => x.id !== g.id))}>Remove</button>}
            </div>
            <div className="chips">
              {g.traits.map((t) => (
                <span key={t.code} className="chip" title={t.code}>
                  {t.label}
                  <button aria-label={`Remove ${t.label}`} onClick={() => update(g.id, { traits: g.traits.filter((x) => x.code !== t.code) })}>×</button>
                </span>
              ))}
            </div>
            <TraitSearch entity={entity} id={first && g === groups[0] ? "trait-search" : undefined} onPick={(t) => addTrait(g, t)}
                         placeholder={g.location ? "Type a place: state, county, ZIP…" : undefined} />
          </div>
        );
      })}
      <div className="row">
        <button className="link" onClick={() => onChange([...groups, newGroup()])}>+ Add a group</button>
        <button className="link" onClick={() => setPicking(!picking)} aria-expanded={picking}>
          {picking ? "Close the location picker" : "+ Add a location"}
        </button>
      </div>
      {picking && <LocationPicker entity={entity} chosen={new Set(groups.flatMap((g) => g.traits.map((t) => t.code)))} onPick={addPlace} />}
    </div>
  );
}

function TraitSearch({ entity, onPick, id, placeholder: ph }: { entity: Entity; onPick: (t: TraitHit) => void; id?: string; placeholder?: string }) {
  const [q, setQ] = useState("");
  const dq = useDebounced(q, 200);
  const [hits, setHits] = useState<TraitHit[]>([]);
  const [active, setActive] = useState(0);
  useEffect(() => {
    let live = true;
    if (dq.trim().length < 2) {
      setHits([]);
      return;
    }
    api.searchTraits(entity, dq, 12).then((h) => live && (setHits(h), setActive(0)), () => live && setHits([]));
    return () => {
      live = false;
    };
  }, [dq, entity]);
  const pick = (t: TraitHit) => {
    onPick(t);
    setQ("");
    setHits([]);
  };
  const placeholder = ph ?? (entity === "person" ? "Describe who you're looking for…" : "Describe the business…");
  return (
    <div className="search">
      <input id={id} placeholder={id ? `${placeholder}  (${modKey}K)` : placeholder} value={q}
             aria-label={entity === "person" ? "Search person traits" : "Search business traits"}
             onChange={(e) => setQ(e.target.value)}
             onBlur={() => setTimeout(() => setHits([]), 150)}
             onKeyDown={(e) => {
               if (e.key === "ArrowDown") setActive((a) => Math.min(a + 1, hits.length - 1));
               if (e.key === "ArrowUp") setActive((a) => Math.max(a - 1, 0));
               if (e.key === "Enter" && hits[active]) pick(hits[active]);
               if (e.key === "Escape") setHits([]);
             }} />
      {hits.length > 0 && (
        <ul className="dropdown" role="listbox">
          {hits.map((h, i) => (
            <li key={h.code} role="option" aria-selected={i === active} className={i === active ? "active" : ""}
                onMouseDown={() => pick(h)}>
              <span className="label">{h.label}</span>
              <span className="tag">{h.domain}</span>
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

  return (
    <div className="picker" role="region" aria-label="Location picker">
      <div className="row">
        <div className="modes small" role="tablist" aria-label="Place type">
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
        <p className="muted">Choose a state to list its {LEVELS.find((l) => l.id === level)!.label === "ZIP" ? "ZIP codes" : `${LEVELS.find((l) => l.id === level)!.label}s`}.</p>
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
