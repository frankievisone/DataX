// Compare views: how two views overlap. Three counts made from the views' own expressions
// with AND, NOT and brackets, so the core counts them exactly as it counts any view.
import { useEffect, useMemo, useRef, useState } from "react";
import { api, type Audience, type SavedAudience } from "../api";
import { full } from "../lib/format";
import { SkelLines } from "../Loading";

type Choice = { name: string; audience: Audience };

/** The three expressions: in both, only in A, only in B. null = everyone; "none" = nobody. */
export function overlapExprs(a: string | null, b: string | null): { both: string | null; onlyA: string | null | "none"; onlyB: string | null | "none" } {
  const g = (e: string) => `(${e})`;
  return {
    both: a && b ? `${g(a)} AND ${g(b)}` : a ?? b,
    onlyA: b ? (a ? `${g(a)} AND NOT ${g(b)}` : `NOT ${g(b)}`) : "none",
    onlyB: a ? (b ? `${g(b)} AND NOT ${g(a)}` : `NOT ${g(a)}`) : "none",
  };
}

const ENTITY_WORD = { person: "people", business: "businesses" } as const;

export function Compare({ saved, current, onOpen, onExport }: {
  saved: SavedAudience[];
  current: Choice;
  /** Open one part (both, only A, only B) in the builder. */
  onOpen?: (name: string, a: Audience) => void;
  /** Export one part, with its count. */
  onExport?: (label: string, a: Audience, count: number) => void;
}) {
  const choices: Choice[] = useMemo(() => [current, ...saved.map((s) => ({ name: s.name, audience: { entity: s.entity, expr: s.expr, employer_expr: s.employer_expr } }))],
    [current, saved]);
  const [ai, setAi] = useState(0);
  const [bi, setBi] = useState(choices.length > 1 ? 1 : 0);
  const A = choices[ai] ?? choices[0];
  const B = choices[bi] ?? choices[0];
  const problem = A.audience.employer_expr || B.audience.employer_expr
    ? "Views of people at businesses can't be compared yet. Pick views of people or of businesses."
    : A.audience.entity !== B.audience.entity
      ? `One view is of ${ENTITY_WORD[A.audience.entity]} and the other of ${ENTITY_WORD[B.audience.entity]}: pick two of the same kind.`
      : ai === bi ? (saved.length ? "Pick two different views." : "") : null;

  const [res, setRes] = useState<{ a: number; b: number; both: number; onlyA: number; onlyB: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const ex = overlapExprs(A.audience.expr, B.audience.expr);
  const entity = A.audience.entity;
  useEffect(() => {
    setRes(null);
    setError(null);
    if (problem) return;
    const id = ++seq.current;
    const n = (expr: string | null | "none") => expr === "none" ? Promise.resolve(0)
      : api.count({ entity, expr, employer_expr: null }).then((c) => c.count);
    Promise.all([n(A.audience.expr), n(B.audience.expr), n(ex.both), n(ex.onlyA), n(ex.onlyB)])
      .then(([a, b, both, onlyA, onlyB]) => id === seq.current && setRes({ a, b, both, onlyA, onlyB }),
            (e: Error) => id === seq.current && setError(e.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [problem, entity, A.audience.expr, B.audience.expr]);

  const pct = (n: number, of: number) => (of ? `${((100 * n) / of).toFixed(n && n < of ? 1 : 0)}%` : "—");
  const union = res ? res.onlyA + res.both + res.onlyB : 0;
  const parts = res ? [
    { key: "onlyA", label: `Only in ${A.name}`, n: res.onlyA, expr: ex.onlyA },
    { key: "both", label: "In both", n: res.both, expr: ex.both },
    { key: "onlyB", label: `Only in ${B.name}`, n: res.onlyB, expr: ex.onlyB },
  ] : [];

  const pick = (label: string, value: number, set: (i: number) => void) => (
    <label className="cmp-pick">
      <span>{label}</span>
      <select value={value} onChange={(e) => set(Number(e.target.value))} aria-label={label}>
        {choices.map((c, i) => <option key={`${i}-${c.name}`} value={i}>{c.name}{i === 0 ? "" : ` · ${ENTITY_WORD[c.audience.entity]}`}</option>)}
      </select>
    </label>
  );

  return (
    <section className="panel compare" aria-label="Compare views">
      <h1>Compare views</h1>
      <p className="muted">How two views overlap: who is in both, and who is only in one. Opt-outs are left out, as everywhere.</p>
      <div className="cmp-picks">
        {pick("View A", ai, setAi)}
        <span className="cmp-vs" aria-hidden="true">vs</span>
        {pick("View B", bi, setBi)}
      </div>
      {saved.length === 0 && <p className="muted small">Save a view (⌘/Ctrl S in the builder) to compare it with the current one.</p>}
      {problem ? <p className="notice">{problem}</p> : null}
      {error && <p className="error" role="alert">{error}</p>}
      {!problem && !error && !res && <SkelLines n={3} className="cmp-sk" />}
      {res && (
        <>
          <div className="cmp-bar" role="img"
               aria-label={`Only in ${A.name}: ${full(res.onlyA)}; in both: ${full(res.both)}; only in ${B.name}: ${full(res.onlyB)}`}>
            {parts.map((p) => p.n > 0 && (
              <span key={p.key} className={`seg ${p.key}`} style={{ flexGrow: p.n }} title={`${p.label}: ${full(p.n)}`} />
            ))}
            {union === 0 && <span className="seg empty" style={{ flexGrow: 1 }} />}
          </div>
          <div className="x-scroll"><table className="cmp-table">
            <thead><tr><th>Part</th><th className="num">{ENTITY_WORD[entity][0].toUpperCase() + ENTITY_WORD[entity].slice(1)}</th>
              <th className="num">Of {A.name}</th><th className="num">Of {B.name}</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {parts.map((p) => (
                <tr key={p.key}>
                  <th scope="row"><span className={`swatch ${p.key}`} aria-hidden="true" />{p.label}</th>
                  <td className="num" data-label={ENTITY_WORD[entity]}>{full(p.n)}</td>
                  <td className={`num ${p.key === "onlyB" ? "na" : ""}`} data-label={`of ${A.name}`}>{p.key === "onlyB" ? "—" : pct(p.n, res.a)}</td>
                  <td className={`num ${p.key === "onlyA" ? "na" : ""}`} data-label={`of ${B.name}`}>{p.key === "onlyA" ? "—" : pct(p.n, res.b)}</td>
                  <td className="row-actions">
                    {onOpen && p.expr !== "none" && p.n > 0 && (
                      <button className="quiet" onClick={() => onOpen(p.label, { entity, expr: p.expr as string | null, employer_expr: null })}>Open in builder</button>
                    )}
                    {onExport && p.expr !== "none" && p.n > 0 && (
                      <button className="quiet" aria-label={`Export ${p.label}`}
                              onClick={() => onExport(p.label, { entity, expr: p.expr as string | null, employer_expr: null }, p.n)}>Export</button>
                    )}
                  </td>
                </tr>
              ))}
              <tr className="total"><th scope="row">In either</th><td className="num" data-label={ENTITY_WORD[entity]}>{full(union)}</td><td className="na" /><td className="na" /><td className="na" /></tr>
            </tbody>
          </table></div>
        </>
      )}
    </section>
  );
}
