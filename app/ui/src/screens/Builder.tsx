import { useEffect, useState } from "react";
import { api, type CountResult, type Entity, type TraitHit } from "../api";
import { compileGroups, describeGroups, type Group } from "../lib/builder";
import { parse } from "../lib/expr";
import { compact, full } from "../lib/format";
import { newGroup, toAudience, useDebounced, type BuilderState, type Mode } from "../state";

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
  const [advanced, setAdvanced] = useState(state.rawExpr !== null);
  const set = (patch: Partial<BuilderState>) => setState({ ...state, ...patch });
  const mainEntity: Entity = state.mode === "business" ? "business" : "person";

  return (
    <section className="builder">
      <div className="modes" role="tablist">
        {MODES.map((m) => (
          <button key={m.id} role="tab" aria-selected={state.mode === m.id} className={state.mode === m.id ? "on" : ""}
                  onClick={() => set({ mode: m.id, rawExpr: null, rawEmployerExpr: null })}>
            {m.label}
          </button>
        ))}
      </div>

      {state.mode === "people_at_business" && (
        <>
          <h3>The business</h3>
          <Groups entity="business" groups={state.employerGroups} onChange={(g) => set({ employerGroups: g })} />
          <h3>The person</h3>
        </>
      )}
      {!advanced && <Groups entity={mainEntity} groups={state.groups} onChange={(g) => set({ groups: g })} />}

      <label className="advanced-toggle">
        <input type="checkbox" checked={advanced} onChange={(e) => {
          setAdvanced(e.target.checked);
          set({ rawExpr: e.target.checked ? compileGroups(state.groups) ?? "" : null });
        }} />
        Advanced: edit the expression
      </label>
      {advanced && <RawEditor value={state.rawExpr ?? ""} onChange={(v) => set({ rawExpr: v || null })} />}

      <div className="count" aria-live="polite">
        {count.error ? (
          <span className="error">{count.error.message}</span>
        ) : (
          <>
            <span className="big">{count.data ? full(count.data.count) : "…"}</span>
            <span className="muted">
              {count.loading ? " counting…" : count.data ? ` in ${count.data.ms} ms` : ""}
            </span>
            {count.data && (
              <p className="description" title={count.data.description}>
                {state.rawExpr !== null
                  ? count.data.description
                  : state.mode === "people_at_business"
                    ? `${describeGroups(state.groups)}, working at a business with ${describeGroups(state.employerGroups)}`
                    : describeGroups(state.groups)}
              </p>
            )}
            {count.data && count.data.count > 0 && count.data.count < 200 && (
              <p className="hint">
                Small audience. Try a wider location, put similar traits in the same group (any of), or add a
                decision-maker trait such as job level.
              </p>
            )}
          </>
        )}
      </div>
    </section>
  );
}

function RawEditor({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  let problem: string | null = null;
  if (value.trim()) {
    try {
      parse(value);
    } catch (e) {
      problem = (e as Error).message;
    }
  }
  return (
    <div className="raw">
      <textarea rows={3} value={value} onChange={(e) => onChange(e.target.value)} spellCheck={false} />
      {problem && <p className="error">{problem}</p>}
    </div>
  );
}

function Groups({ entity, groups, onChange }: { entity: Entity; groups: Group[]; onChange: (g: Group[]) => void }) {
  const update = (id: string, patch: Partial<Group>) => onChange(groups.map((g) => (g.id === id ? { ...g, ...patch } : g)));
  return (
    <div className="groups">
      {groups.map((g, i) => (
        <div key={g.id} className={`group ${g.exclude ? "exclude" : ""}`}>
          <div className="group-head">
            <span>{g.exclude ? "Exclude anyone with any of" : i === 0 ? "Must have any of" : "And any of"}</span>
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
          <TraitSearch entity={entity} onPick={(t) => !g.traits.some((x) => x.code === t.code) && update(g.id, { traits: [...g.traits, { code: t.code, label: t.label }] })} />
        </div>
      ))}
      <button className="link" onClick={() => onChange([...groups, newGroup()])}>+ Add a group</button>
    </div>
  );
}

function TraitSearch({ entity, onPick }: { entity: Entity; onPick: (t: TraitHit) => void }) {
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
    api.searchTraits(entity, dq, 12).then((h) => live && (setHits(h), setActive(0)));
    return () => {
      live = false;
    };
  }, [dq, entity]);
  const pick = (t: TraitHit) => {
    onPick(t);
    setQ("");
    setHits([]);
  };
  return (
    <div className="search">
      <input placeholder={entity === "person" ? "Describe who you're looking for…" : "Describe the business…"} value={q}
             onChange={(e) => setQ(e.target.value)}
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

export { toAudience };
