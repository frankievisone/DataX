import { useVirtualizer } from "@tanstack/react-virtual";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { api, type Audience, type ColumnLayout, type Row } from "../api";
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
const CONTACT = "available_contact";
/** Which of the view's rules each record meets (from the core's "_matched"). */
const MATCHES = "matches";
const sortable = (c: string) => !isContact(c) && c !== "employer" && c !== CONTACT && c !== MATCHES;
const pretty = (c: string) => c === MATCHES ? "Matches"
  : c.replaceAll("_", " ").replace("zip5", "ZIP").replace(/\b(dma|cbsa)\b/, (m) => m.toUpperCase());
export interface MatchLabel { label: string; rule: number }
/** Chips shown in a Matches cell before "+N". */
const MATCH_CHIPS = 2;

type Tab = "preview" | "insight";

/** Column widths in pixels, as the core accepts them. */
export const MIN_W = 40, MAX_W = 800, DEFAULT_W = 160;
const clampW = (w: number) => Math.max(MIN_W, Math.min(MAX_W, Math.round(w)));

/** Table order: pinned columns first (in pin order), then the rest as they come. */
export function orderColumns(cols: string[], pinned: string[]): string[] {
  const pins = pinned.filter((c) => cols.includes(c));
  return [...pins, ...cols.filter((c) => !pins.includes(c))];
}

/** Left offsets of the pinned columns, from their widths. */
export function pinOffsets(cols: string[], pinned: string[], widths: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  let x = 0;
  for (const c of cols) {
    if (!pinned.includes(c)) break;
    out[c] = x;
    x += widths[c] ?? DEFAULT_W;
  }
  return out;
}

/** The audience's records (Preview) or who they are compared with everyone (Insight). */
export function Results({ audience, label, onAddTrait, rules, labels, layout, onLayout }: {
  audience: Audience; label: string; onAddTrait?: (code: string, label: string) => void;
  /** How many rules the view has (null: a hand-written expression). */
  rules?: number | null;
  /** Trait code -> its label and rule number, for the Matches column (codes show as they are without one). */
  labels?: Record<string, MatchLabel>;
  /** Hidden, pinned and sized columns; kept with the saved view, or in memory for an unsaved one. */
  layout?: ColumnLayout | null;
  onLayout?: (l: ColumnLayout) => void;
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
      {tab === "preview" ? <Preview audience={audience} tabs={tabs} labels={labels ?? {}} layout={layout ?? null} onLayout={onLayout} />
        : <InsightView audience={audience} label={label} tabs={tabs} onAddTrait={onAddTrait} />}
    </section>
  );
}

function Preview({ audience, tabs, labels, layout, onLayout }: {
  audience: Audience; tabs: ReactNode; labels: Record<string, MatchLabel>; layout: ColumnLayout | null; onLayout?: (l: ColumnLayout) => void;
}) {
  // Only views with rules have anything to match; "everyone" leaves the column out.
  const withMatches = !!audience.expr;
  const [sort, setSort] = useState<{ col: string; desc: boolean } | null>(null);
  const [reveal, setReveal] = useState(false);
  const [total, setTotal] = useState<number | null>(null);
  const [columns, setColumns] = useState<string[]>([]);
  // The layout lives with the view (see onLayout); a drag shows its width here until it is let go.
  const [drag, setDrag] = useState<{ col: string; w: number } | null>(null);
  const hidden = new Set(layout?.columns ?? []);
  const pinned = layout?.pinned ?? [];
  const widths: Record<string, number> = { ...(layout?.widths ?? {}), ...(drag ? { [drag.col]: drag.w } : {}) };
  const commit = (patch: ColumnLayout) => onLayout?.({ columns: [...hidden], pinned, widths: layout?.widths ?? {}, ...patch });
  const setHidden = (f: (h: Set<string>) => Set<string>) => commit({ columns: [...f(hidden)] });
  const togglePin = (c: string) => commit({ pinned: pinned.includes(c) ? pinned.filter((x) => x !== c) : [...pinned, c] });
  const setWidth = (c: string, w: number | null) => {
    const n = { ...(layout?.widths ?? {}) };
    if (w === null) delete n[c]; else n[c] = clampW(w);
    commit({ widths: n });
  };
  const startResize = (c: string, e: React.PointerEvent<HTMLSpanElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const th = (e.currentTarget.parentElement as HTMLElement);
    const x0 = e.clientX, w0 = th.getBoundingClientRect().width;
    let w = w0;
    const move = (ev: PointerEvent) => { w = clampW(w0 + ev.clientX - x0); setDrag({ col: c, w }); };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setDrag(null);
      if (Math.round(w) !== Math.round(w0) || widths[c] !== undefined) setWidth(c, w);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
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
    api.preview(audience, { limit: PAGE, offset: p * PAGE, sort: sort?.col, desc: sort?.desc, reveal, matched: withMatches }).then(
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
  const shownCols = [...(withMatches && columns.length ? [MATCHES] : []),
    ...(reveal || !hasContacts ? columns : [...columns.filter((c) => !isContact(c)), CONTACT])];
  const visibleCols = orderColumns(shownCols.filter((c) => !hidden.has(c)), pinned);
  const lefts = pinOffsets(visibleCols, pinned, widths);
  const lastPin = visibleCols.filter((c) => c in lefts).pop();
  const colStyle = (c: string): React.CSSProperties | undefined => {
    const w = widths[c] ?? (c in lefts ? DEFAULT_W : undefined);
    const st: React.CSSProperties = w ? { width: w, minWidth: w, maxWidth: w } : {};
    if (c in lefts) st.left = lefts[c];
    return w || c in lefts ? st : undefined;
  };
  // Drawn widths, so each resize handle can say how wide its column is.
  const headRow = useRef<HTMLTableRowElement>(null);
  const [drawn, setDrawn] = useState<Record<string, number>>({});
  useLayoutEffect(() => {
    const ths = headRow.current?.querySelectorAll("th");
    if (!ths) return;
    const next: Record<string, number> = {};
    visibleCols.forEach((c, i) => { const w = (ths[i] as HTMLElement | undefined)?.offsetWidth; if (w) next[c] = w; });
    if (Object.keys(next).some((k) => next[k] !== drawn[k]) || Object.keys(next).length !== Object.keys(drawn).length) setDrawn(next);
  });
  const colClass = (c: string) => [c in lefts ? "pinned" : "", c === lastPin ? "pin-edge" : "", widths[c] ? "sized" : ""].filter(Boolean).join(" ");
  const cell = (r: Row, c: string) => {
    if (c === MATCHES) {
      // In rule order, as the rows above number them; hand-written expressions have no numbers.
      const m = (r._matched ?? []).map((code) => labels[code] ?? { label: code, rule: 0 })
        .sort((a, b) => (a.rule || 99) - (b.rule || 99) || a.label.localeCompare(b.label));
      if (!m.length) return <span className="muted">—</span>;
      const names = m.map((x) => x.label);
      return (
        <span className="matches" title={names.join(" · ")}>
          {m.slice(0, MATCH_CHIPS).map((x) => (
            <span key={x.label} className="mchip">
              {x.rule > 0 && <span className="mi" aria-hidden="true">{String(x.rule).padStart(2, "0")}</span>}{x.label}
            </span>
          ))}
          {m.length > MATCH_CHIPS && <span className="mchip more" aria-hidden="true">+{m.length - MATCH_CHIPS}</span>}
          {m.length > MATCH_CHIPS && <span className="sr-only">, and {names.slice(MATCH_CHIPS).join(", ")}</span>}
        </span>
      );
    }
    if (c !== CONTACT) return (r[c] as string | number | null) ?? "";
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
                <div className="col-row" key={c}>
                  <label>
                    <input type="checkbox" checked={!hidden.has(c)}
                           onChange={(e) => setHidden((h) => { const n = new Set(h); if (e.target.checked) n.delete(c); else n.add(c); return n; })} />
                    {pretty(c)}
                  </label>
                  <button type="button" className={`pin ${pinned.includes(c) ? "on" : ""}`} aria-pressed={pinned.includes(c)}
                          aria-label={`Pin ${pretty(c)} to the left`} title={pinned.includes(c) ? "Unpin" : "Pin to the left"}
                          onClick={() => togglePin(c)} disabled={hidden.has(c)}>
                    <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 3h6l-1 6 3 3v2H7v-2l3-3zM12 14v7" /></svg>
                  </button>
                </div>
              ))}
              {(hidden.size > 0 || pinned.length > 0 || Object.keys(layout?.widths ?? {}).length > 0) && (
                <button type="button" className="quiet reset-cols" onClick={() => onLayout?.({ columns: [], pinned: [], widths: {} })}>Reset columns</button>
              )}
              <p className="muted small col-note">Drag a column's right edge to resize it; double-click the edge to reset.</p>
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
            <tr ref={headRow}>
              {visibleCols.map((c) => (
                <th key={c} className={`${sortable(c) ? "sortable" : ""}${c === MATCHES ? " mcol" : ""} ${colClass(c)}`} onClick={() => clickSort(c)}
                    style={colStyle(c)} aria-label={pretty(c)}
                    title={c === MATCHES ? "The view's rules this record meets" : undefined}
                    aria-sort={sort?.col === c ? (sort.desc ? "descending" : "ascending") : undefined}>
                  <span className="th-text">{pretty(c)}{sort?.col === c ? (sort.desc ? " ▼" : " ▲") : ""}</span>
                  {onLayout && (
                    <span className="col-resize" role="separator" aria-orientation="vertical" tabIndex={0}
                          aria-label={`Resize ${pretty(c)}`} aria-valuemin={MIN_W} aria-valuemax={MAX_W} aria-valuenow={widths[c] ?? (c in lefts ? DEFAULT_W : clampW(drawn[c] || DEFAULT_W))}
                          onPointerDown={(e) => startResize(c, e)} onClick={(e) => e.stopPropagation()}
                          onDoubleClick={(e) => { e.stopPropagation(); setWidth(c, null); }}
                          onKeyDown={(e) => {
                            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                            e.preventDefault();
                            e.stopPropagation();
                            const now = widths[c] ?? (c in lefts ? DEFAULT_W : drawn[c] || DEFAULT_W);
                            setWidth(c, now + (e.key === "ArrowRight" ? 16 : -16));
                          }} />
                  )}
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
                    <td key={c} className={`${c === MATCHES ? "mcell" : ""} ${colClass(c)}`.trim() || undefined} style={colStyle(c)}>{r ? cell(r, c) : <span className="sk" style={{ width: `${40 + ((it.index * 7 + ci * 13) % 40)}%`, ["--d" as string]: `${(it.index % 12 + ci) * 50}ms` }} />}</td>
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
