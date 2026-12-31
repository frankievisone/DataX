// Audience insight: who is in the audience compared with everyone on the drive.
// Breakdowns are ranked horizontal bars of the audience's share (one hue) with a tick for
// everyone's share as the reference; ordered categories (age, company size) keep their order.
// Every chart has a hover/focus readout and a table view. docs/app-api.md, `insight`.
import { useEffect, useState, type ReactNode } from "react";
import { api, type Audience, type Insight, type InsightBreakdown, type InsightTrait, type InsightValue, type TraitCategory } from "../api";
import { browseGroup, ladder } from "../lib/bands";
import { quote } from "../lib/builder";
import { full } from "../lib/format";
import { prettyName } from "./Browse";
import { SkelBars } from "../Loading";

/** Long breakdowns (state, industry) show this many values, then "Other". */
export const TOP_VALUES = 8;

const share = (c: number, t: number) => (t > 0 ? c / t : 0);
export const pctText = (c: number, t: number) => {
  if (t <= 0) return "0%";
  const p = (c / t) * 100;
  return p > 0 && p < 0.1 ? "<0.1%" : `${p.toFixed(p >= 10 ? 0 : 1)}%`;
};
/** Index: the audience's share over everyone's share, × 100 (100 = same as everyone). */
export const indexOf = (c: number, a: number, b: number, t: number) => (a > 0 && b > 0 ? Math.round((c / a) / (b / t) * 100) : null);

/** Keep the first TOP_VALUES values (Unknown stays last) and fold the rest into "Other". */
export function foldValues(b: InsightBreakdown, count: number, everyone: number): InsightValue[] {
  const known = b.values.filter((v) => v.value !== "Unknown");
  const unknown = b.values.filter((v) => v.value === "Unknown");
  if (known.length <= TOP_VALUES + 1) return b.values;
  const shown = [...known.slice(0, TOP_VALUES), ...unknown];
  const other: InsightValue = {
    value: `Other (${known.length - TOP_VALUES})`,
    count: count - shown.reduce((n, v) => n + v.count, 0),
    everyone: everyone - shown.reduce((n, v) => n + v.everyone, 0),
  };
  return [...known.slice(0, TOP_VALUES), other, ...unknown];
}

export function InsightView({ audience, label, tabs, onAddTrait }: {
  audience: Audience; label: string; tabs: ReactNode;
  onAddTrait?: (code: string, label: string) => void;
}) {
  const [data, setData] = useState<Insight | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [table, setTable] = useState(false);
  const [saved, setSaved] = useState<{ path: string; rows: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const key = JSON.stringify(audience);

  useEffect(() => {
    let live = true;
    setData(null);
    setError(null);
    setSaved(null);
    api.insight(audience).then((d) => live && setData(d), (e: Error) => live && setError(e.message));
    return () => { live = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  const exportCsv = async () => {
    setSaving(true);
    setError(null);
    try {
      setSaved(await api.insightExport(audience, label));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const who = audience.entity === "business" ? "businesses" : "people";
  return (
    <>
      <div className="toolbar">
        {tabs}
        {data && <span className="muted">Compared with all {full(data.everyone)} {who} on the drive</span>}
        <span className="spacer" />
        <label className="inline" title="Show every chart as a table">
          <input type="checkbox" checked={table} onChange={(e) => setTable(e.target.checked)} /> Table view
        </label>
        <button onClick={exportCsv} disabled={!data || saving}>{saving ? "Saving…" : "Export insight (CSV)"}</button>
      </div>
      {saved && (
        <p className="inset done-line" role="status">
          Saved {full(saved.rows)} rows to <span className="path">{saved.path}</span>{" "}
          <button className="link" onClick={() => api.revealExport(saved.path)}>Show in folder</button>
        </p>
      )}
      {error && <p className="error inset" role="alert">{error}</p>}
      {!data && !error && (
        <div className="insight" role="status" aria-label="Working out who is in this view">
          <SkelBars groups={3} bars={5} />
        </div>
      )}
      {data && data.count === 0 && <p className="muted pad">No matching records.</p>}
      {data && data.count > 0 && (
        <div className="insight">
          <div className="legend" aria-hidden="true">
            <span><i className="swatch" /> This view</span>
            <span><i className="tick-key" /> Everyone</span>
          </div>
          <div className="breakdowns">
            {data.breakdowns.map((b) => (
              <Breakdown key={b.dimension} b={b} count={data.count} everyone={data.everyone} table={table} />
            ))}
          </div>
          <ByCategory key={audience.entity} audience={audience} data={data} table={table} />
          <Profile data={data} onAddTrait={onAddTrait} />
        </div>
      )}
    </>
  );
}

const MOST = 15; // values counted for a chosen category, most common first

/** Break the view down by any group of traits on the drive, counted on every record. */
function ByCategory({ audience, data, table }: { audience: Audience; data: Insight; table: boolean }) {
  const [cats, setCats] = useState<TraitCategory[]>([]);
  const [picked, setPicked] = useState("");
  const [got, setGot] = useState<{ b: InsightBreakdown; note: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const entity = audience.entity;
  const key = JSON.stringify(audience);
  useEffect(() => {
    let live = true;
    api.traitCategories(entity).then((c) => live && setCats(c), () => {});
    return () => { live = false; };
  }, [entity]);
  useEffect(() => {
    setGot(null);
    setProblem(null);
    if (!picked) return;
    let live = true;
    (async () => {
      const { items, total } = await browseGroup({ browse: api.browseTraits }, entity, picked);
      // As in the trait list below: traits withheld for some people would compare unfairly.
      const open = items.filter((t) => !t.availability_note);
      const steps = ladder(open);
      const list = steps ? steps.bands.map((b) => b.trait) : open.slice(0, MOST);
      const values: InsightValue[] = [];
      for (const t of list) {
        const code = quote(t.code);
        const mine = await api.count({ ...audience, expr: audience.expr ? `(${audience.expr}) AND ${code}` : code });
        const all = await api.count({ entity, employer_expr: null, expr: code });
        if (!live) return;
        const at = t.label.indexOf(": ");
        values.push({ value: at > 0 ? t.label.slice(at + 2) : t.label, count: mine.count, everyone: all.count });
      }
      const label = prettyName(picked.slice(picked.indexOf(".") + 1));
      const note = !list.length ? "Its traits are withheld for some people, so they aren't compared here."
        : list.length < total ? `The ${full(list.length)} most common of ${full(total)}. A record can have several, or none.` : "A record can have none of these, so the shares may not add up to 100%.";
      setGot({ b: { dimension: picked, label, values }, note });
    })().catch((e: Error) => live && setProblem(e.message));
    return () => { live = false; };
  }, [picked, key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!cats.length) return null;
  return (
    <section className="by-category" aria-label="Break down by any category">
      <label><span>Break down by</span>
        <select value={picked} onChange={(e) => setPicked(e.target.value)}>
          <option value="">Choose any category…</option>
          {cats.map((c) => (
            <optgroup key={c.domain} label={prettyName(c.domain)}>
              {c.names.map((n) => <option key={n.name} value={`${c.domain}.${n.name}`}>{prettyName(n.name)}</option>)}
            </optgroup>
          ))}
        </select>
      </label>
      {problem && <p className="error" role="alert">{problem}</p>}
      {picked && !got && !problem && <SkelBars groups={1} bars={5} />}
      {got && got.b.values.length > 0 && <Breakdown b={got.b} count={data.count} everyone={data.everyone} table={table} all />}
      {got && <p className="muted small">{got.note}</p>}
    </section>
  );
}

function Breakdown({ b, count, everyone, table, all }: {
  b: InsightBreakdown; count: number; everyone: number; table: boolean;
  /** Show every value, with no "Other". */
  all?: boolean;
}) {
  const [focus, setFocus] = useState<number | null>(null);
  const values = all ? b.values : foldValues(b, count, everyone);
  const max = Math.max(...values.map((v) => Math.max(share(v.count, count), share(v.everyone, everyone))), 0.0001);
  const f = focus !== null ? values[focus] : null;
  const idx = f ? indexOf(f.count, count, f.everyone, everyone) : null;
  return (
    <section className="breakdown" aria-label={b.label}>
      <h2>{b.label}</h2>
      {table ? (
        <table className="insight-table">
          <thead><tr><th>{b.label}</th><th>This view</th><th>%</th><th>Everyone</th><th>%</th><th>Index</th></tr></thead>
          <tbody>
            {values.map((v) => (
              <tr key={v.value}>
                <td>{v.value}</td><td className="num">{full(v.count)}</td><td className="num">{pctText(v.count, count)}</td>
                <td className="num">{full(v.everyone)}</td><td className="num">{pctText(v.everyone, everyone)}</td>
                <td className="num">{indexOf(v.count, count, v.everyone, everyone) ?? "–"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <>
          <ul className="bars" onMouseLeave={() => setFocus(null)}>
            {values.map((v, i) => (
              <li key={v.value} tabIndex={0} className={focus === i ? "on" : ""}
                  aria-label={`${v.value}: ${pctText(v.count, count)} of this view, ${pctText(v.everyone, everyone)} of everyone`}
                  onMouseEnter={() => setFocus(i)} onFocus={() => setFocus(i)} onBlur={() => setFocus(null)}>
                <span className="bar-label">{v.value}</span>
                <span className="track">
                  <span className="bar" style={{ width: `${(share(v.count, count) / max) * 100}%` }} />
                  <span className="ref" style={{ left: `${(share(v.everyone, everyone) / max) * 100}%` }} />
                </span>
                <span className="bar-value">{pctText(v.count, count)}</span>
              </li>
            ))}
          </ul>
          <p className="readout small" aria-live="polite">
            {f ? (
              <><strong>{f.value}</strong>: {full(f.count)} in this view ({pctText(f.count, count)}) · {pctText(f.everyone, everyone)} of everyone
                {idx !== null && <> · index {full(idx)}</>}</>
            ) : <span className="muted">Point at a bar for details. The tick mark is everyone's share.</span>}
          </p>
        </>
      )}
    </section>
  );
}

function Profile({ data, onAddTrait }: { data: Insight; onAddTrait?: (code: string, label: string) => void }) {
  const p = data.profile;
  const [added, setAdded] = useState<Set<string>>(new Set());
  const who = data.entity === "business" ? "business" : "person";
  const sampleNote = p.sample_every > 1
    ? `Traits are counted on a sample of every ${ordinal(p.sample_every)} ${who}: ${full(p.audience)} of this view, ${full(p.everyone)} of everyone.`
    : null;
  if (p.too_small) {
    return (
      <section className="profile" aria-label="Traits">
        <h2>Traits</h2>
        <p className="muted">
          Too few to profile traits reliably: it needs at least 100 in {p.sample_every > 1 ? "the sample" : "the view"}
          {p.sample_every > 1 ? ` (about ${full(100 * p.sample_every)} in the view)` : ""}. Widen the view to see which traits stand out.
        </p>
        {sampleNote && <p className="muted small">{sampleNote}</p>}
      </section>
    );
  }
  const row = (t: InsightTrait, standout: boolean) => {
    const idx = indexOf(t.count, p.audience, t.everyone, p.everyone);
    return (
      <tr key={t.code}>
        <td>
          {t.label}
          {t.in_definition && <span className="in-def">in the definition</span>}
        </td>
        <td className="num">{pctText(t.count, p.audience)}</td>
        <td className="num muted">{pctText(t.everyone, p.everyone)}</td>
        <td className="num">{idx === null ? "–" : <span className={idx >= 150 ? "index hi" : "index"}>{full(idx)}</span>}</td>
        {standout && onAddTrait && (
          <td className="act">
            {added.has(t.code) ? <span className="muted small">Added</span> : (
              <button className="link" aria-label={`Add ${t.label} to the view`}
                      onClick={() => { onAddTrait(t.code, t.label); setAdded((s) => new Set(s).add(t.code)); }}>+ Add</button>
            )}
          </td>
        )}
      </tr>
    );
  };
  const head = (standout: boolean) => (
    <thead><tr><th>Trait</th><th>This view</th><th>Everyone</th><th title="This view's share ÷ everyone's share × 100">Index</th>
      {standout && onAddTrait && <th><span className="sr-only">Add</span></th>}</tr></thead>
  );
  return (
    <section className="profile" aria-label="Traits">
      <div className="profile-cols">
        <div>
          <h2>Stands out</h2>
          <p className="muted small">Traits this view has more often than everyone (index above 100). 200 means twice as common.</p>
          {p.standouts.length ? <table className="insight-table">{head(true)}<tbody>{p.standouts.map((t) => row(t, true))}</tbody></table>
            : <p className="muted">Nothing stands out: this view looks like everyone else.</p>}
        </div>
        <div>
          <h2>Most common</h2>
          <p className="muted small">The traits most of this view has.</p>
          {p.common.length ? <table className="insight-table">{head(false)}<tbody>{p.common.map((t) => row(t, false))}</tbody></table>
            : <p className="muted">No trait is held by at least {full(p.min_count)} of them.</p>}
        </div>
      </div>
      <p className="muted small">
        Only traits held by at least {full(p.min_count)} {p.sample_every > 1 ? "in the sample" : "of this view"} are shown.
        {sampleNote && <> {sampleNote}</>}
      </p>
    </section>
  );
}

function ordinal(n: number): string {
  const s = n % 100 >= 11 && n % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th";
  return `${full(n)}${s}`;
}
