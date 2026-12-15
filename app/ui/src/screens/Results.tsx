import { useVirtualizer } from "@tanstack/react-virtual";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, type Audience, type Row } from "../api";
import { full } from "../lib/format";
import { InsightView } from "./Insight";
import { SkelRows } from "../Loading";

const PAGE = 100;
/** Scrolling stops here; the whole audience is always available through Export. Keeps
 *  the scroll height inside what every web view can draw and avoids deep sorted pages. */
export const MAX_SCROLL_ROWS = 100_000;
/** Pages kept around the visible rows; the rest are dropped (revealed contacts included). */
const KEEP_PAGES = 2;
const ROW_H = 32;

const isContact = (c: string) => c.startsWith("email_") || c.startsWith("phone_");
const sortable = (c: string) => !isContact(c) && c !== "employer" && c !== "available_contact";
const CONTACT = "available_contact";
const pretty = (c: string) => c.replaceAll("_", " ").replace("zip5", "ZIP").replace(/\b(dma|cbsa)\b/, (m) => m.toUpperCase());

type Tab = "preview" | "insight";

/** The audience's records (Preview) or who they are compared with everyone (Insight). */
export function Results({ audience, label, onAddTrait, rules }: {
  audience: Audience; label: string; onAddTrait?: (code: string, label: string) => void;
  /** How many rules the view has (null: a hand-written expression). */
  rules?: number | null;
}) {
  const [tab, setTab] = useState<Tab>("preview");
  const tabs = (
    <div className="tabs small" role="tablist" aria-label="Results">
      {(["preview", "insight"] as Tab[]).map((t) => (
        <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>
          {t === "preview" ? "Preview" : "Insight"}
        </button>
      ))}
    </div>
  );
  const why = rules === null
    ? "Every record here matches the expression."
    : !rules
      ? "Sample records from everyone on the drive. Add a rule to narrow the view."
      : rules === 1
        ? "Every record here matches the rule."
        : `Every record here matches all ${rules} rules, and none of the excluded ones.`;
  return (
    <section className="results" aria-label={tab === "preview" ? "Preview" : "Insight"}>
      <div className="card-head">
        <div>
          <h2>{tab === "preview" ? "Match preview" : "Match insight"}</h2>
          <p className="sub">{tab === "preview" ? why : "Who this view is, compared with everyone on the drive."}</p>
        </div>
      </div>
      {tab === "preview" ? <Preview audience={audience} tabs={tabs} />
        : <InsightView audience={audience} label={label} tabs={tabs} onAddTrait={onAddTrait} />}
    </section>
  );
}

function Preview({ audience, tabs }: { audience: Audience; tabs: ReactNode }) {
  const [sort, setSort] = useState<{ col: string; desc: boolean } | null>(null);
  const [reveal, setReveal] = useState(false);
  const [total, setTotal] = useState<number | null>(null);
  const [columns, setColumns] = useState<string[]>([]);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [pickCols, setPickCols] = useState(false);
  const [pages, setPages] = useState<Map<number, Row[]>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [ms, setMs] = useState<number | null>(null);
  const loading = useRef(new Set<number>());
  const gen = useRef(0);
  const scroller = useRef<HTMLDivElement>(null);
  // Rows of a new answer settle in one after another, briefly; later scrolling stays plain.
  const [fresh, setFresh] = useState(false);
  useEffect(() => {
    if (!fresh) return;
    const t = setTimeout(() => setFresh(false), 900);
    return () => clearTimeout(t);
  }, [fresh]);
  const key = JSON.stringify(audience);

  // A new audience, sort or reveal state starts over from the first page.
  useEffect(() => {
    gen.current++;
    loading.current = new Set();
    setPages(new Map());
    setTotal(null);
    setError(null);
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [key, sort, reveal]);
  useEffect(() => () => setReveal(false), []); // reveal turns itself off when leaving

  const fetchPage = useCallback((p: number) => {
    if (loading.current.has(p)) return;
    loading.current.add(p);
    const g = gen.current;
    api.preview(audience, { limit: PAGE, offset: p * PAGE, sort: sort?.col, desc: sort?.desc, reveal }).then(
      (d) => {
        if (g !== gen.current) return;
        setTotal(d.total);
        setMs(d.ms);
        if (d.columns.length) setColumns((c) => (c.join() === d.columns.join() ? c : d.columns));
        setPages((m) => new Map(m).set(p, d.rows));
        if (p === 0) setFresh(true);
      },
      (e: Error) => {
        if (g !== gen.current) return;
        loading.current.delete(p);
        setError(e.message);
      },
    );
  }, [key, sort, reveal]); // eslint-disable-line react-hooks/exhaustive-deps

  const rowCount = Math.min(total ?? 0, MAX_SCROLL_ROWS);
  const virt = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_H,
    overscan: 20,
    initialRect: { width: 1000, height: 600 },
  });
  const items = virt.getVirtualItems();
  const firstIdx = items[0]?.index ?? 0;
  const lastIdx = items[items.length - 1]?.index ?? 0;

  // Load the pages under the visible rows; drop pages far from them.
  useEffect(() => {
    if (total === null) {
      fetchPage(0);
      return;
    }
    const lo = Math.floor(firstIdx / PAGE);
    const hi = Math.floor(lastIdx / PAGE);
    for (let p = lo; p <= hi; p++) if (!pages.has(p)) fetchPage(p);
    const far = [...pages.keys()].filter((p) => p < lo - KEEP_PAGES || p > hi + KEEP_PAGES);
    if (far.length) {
      far.forEach((p) => loading.current.delete(p));
      setPages((m) => {
        const n = new Map(m);
        far.forEach((p) => n.delete(p));
        return n;
      });
    }
  }, [firstIdx, lastIdx, total, pages, fetchPage]);

  // Contact values stay off screen unless the user reveals them: by default the preview only
  // says which kinds of contact a record has (the values come masked from the core anyway).
  const hasContacts = columns.some(isContact);
  const shownCols = reveal || !hasContacts ? columns : [...columns.filter((c) => !isContact(c)), CONTACT];
  const visibleCols = shownCols.filter((c) => !hidden.has(c));
  const cell = (r: Row, c: string) => {
    if (c !== CONTACT) return r[c] ?? "";
    const kinds = [["email_", "Email"], ["phone_", "Phone"]].filter(([p]) => columns.some((k) => k.startsWith(p) && r[k]));
    return kinds.length ? kinds.map(([, l]) => <span key={l} className="flag">{l}</span>) : <span className="muted">None</span>;
  };
  const rowAt = (i: number): Row | undefined => pages.get(Math.floor(i / PAGE))?.[i % PAGE];
  const clickSort = (c: string) =>
    sortable(c) && setSort(sort?.col === c ? (sort.desc ? null : { col: c, desc: true }) : { col: c, desc: false });

  if (error) return <><div className="toolbar">{tabs}</div><p className="error pad" role="alert">{error}</p></>;
  if (total === null) {
    // Data lines in the shape of the table to come; the header keeps the columns already known.
    const cols = visibleCols.length || 7;
    return (
      <>
        <div className="toolbar">{tabs}<span className="muted" role="status">Loading records…</span></div>
        <div className="table-wrap" style={{ height: 42 + 8 * 37 }}>
          <table>
            <thead><tr>{(visibleCols.length ? visibleCols : Array.from({ length: cols }, () => "")).map((c, i) => <th key={i}>{c ? pretty(c) : "\u00a0"}</th>)}</tr></thead>
            <SkelRows cols={cols} rows={8} label="Loading records" />
          </table>
        </div>
      </>
    );
  }
  const padTop = items.length ? items[0].start : 0;
  const padBottom = items.length ? virt.getTotalSize() - items[items.length - 1].end : 0;

  return (
    <>
      <div className="toolbar">
        {tabs}
        <span className="muted">
          {total === 0 ? "No matching records" : `Showing ${full(firstIdx + 1)}–${full(Math.min(lastIdx + 1, total))} of ${full(total)}`}
          {sort && ` · sorted by ${pretty(sort.col)}${sort.desc ? ", descending" : ""}`}
          {ms !== null && <span className="small"> · page in {ms} ms</span>}
        </span>
        <span className="spacer" />
        <div className="colpick">
          <button onClick={() => setPickCols(!pickCols)} aria-expanded={pickCols}>Columns</button>
          {pickCols && (
            <div className="menu" role="group" aria-label="Columns to show">
              {shownCols.map((c) => (
                <label key={c}>
                  <input type="checkbox" checked={!hidden.has(c)}
                         onChange={(e) => setHidden((h) => { const n = new Set(h); if (e.target.checked) n.delete(c); else n.add(c); return n; })} />
                  {pretty(c)}
                </label>
              ))}
            </div>
          )}
        </div>
        <label title="Shows full emails and phone numbers on screen">
          <input type="checkbox" checked={reveal} onChange={(e) => setReveal(e.target.checked)} /> Reveal contacts
        </label>
      </div>
      {reveal && <p className="notice inset">Contacts are visible. Turn this off before sharing your screen.</p>}
      {total > MAX_SCROLL_ROWS && (
        <p className="muted small inset">Scrolling shows the first {full(MAX_SCROLL_ROWS)} rows. Export includes all {full(total)}.</p>
      )}
      {/* A short audience gets a table its own height; a long one scrolls in a fixed window. */}
      <div className="table-wrap" ref={scroller} tabIndex={0} role="region" aria-label="Preview rows"
           style={rowCount < 14 ? { height: 42 + Math.max(rowCount, 1) * 37 } : undefined}>
        <table>
          <thead>
            <tr>
              {visibleCols.map((c) => (
                <th key={c} className={sortable(c) ? "sortable" : ""} onClick={() => clickSort(c)}
                    aria-sort={sort?.col === c ? (sort.desc ? "descending" : "ascending") : undefined}>
                  {pretty(c)}{sort?.col === c ? (sort.desc ? " ▼" : " ▲") : ""}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className={fresh ? "fresh" : ""}>
            {padTop > 0 && <tr className="pad" style={{ height: padTop }} aria-hidden />}
            {items.map((it) => {
              const r = rowAt(it.index);
              return (
                <tr key={it.index} style={{ height: ROW_H, ["--r" as string]: Math.min(it.index - firstIdx, 16) }} className={r ? "" : "placeholder"}>
                  {visibleCols.map((c, ci) => (
                    <td key={c}>{r ? cell(r, c) : <span className="sk" style={{ width: `${40 + ((it.index * 7 + ci * 13) % 40)}%`, ["--d" as string]: `${(it.index % 12 + ci) * 50}ms` }} />}</td>
                  ))}
                </tr>
              );
            })}
            {padBottom > 0 && <tr className="pad" style={{ height: padBottom }} aria-hidden />}
          </tbody>
        </table>
      </div>
    </>
  );
}

/** The preview card before the first count is in: the same frame, holding data lines. */
export function ResultsSkeleton() {
  return (
    <section className="results" aria-label="Preview" aria-busy="true">
      <div className="card-head"><div><h2>Match preview</h2><p className="sub">Loading records…</p></div></div>
      <div className="toolbar" />
      <div className="table-wrap" style={{ height: 42 + 8 * 37 }}>
        <table>
          <thead><tr>{Array.from({ length: 7 }, (_, i) => <th key={i}>{" "}</th>)}</tr></thead>
          <SkelRows cols={7} rows={8} label="Loading records" />
        </table>
      </div>
    </section>
  );
}
