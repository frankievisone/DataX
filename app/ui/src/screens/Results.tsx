import { useEffect, useState } from "react";
import { api, type Audience, type PreviewResult } from "../api";
import { full } from "../lib/format";

const PAGE = 100;

export function Results({ audience, onExport }: { audience: Audience; onExport: () => void }) {
  const [page, setPage] = useState(0);
  const [sort, setSort] = useState<{ col: string; desc: boolean } | null>(null);
  const [reveal, setReveal] = useState(false);
  const [data, setData] = useState<PreviewResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const key = JSON.stringify(audience);

  useEffect(() => {
    setPage(0);
  }, [key]);
  useEffect(() => () => setReveal(false), []); // reveal turns itself off when leaving

  useEffect(() => {
    let live = true;
    setError(null);
    api.preview(audience, { limit: PAGE, offset: page * PAGE, sort: sort?.col, desc: sort?.desc, reveal })
      .then((d) => live && setData(d), (e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [key, page, sort, reveal]); // eslint-disable-line react-hooks/exhaustive-deps

  if (error) return <section className="results"><p className="error">{error}</p></section>;
  if (!data) return <section className="results"><p className="muted">Loading…</p></section>;
  const from = data.total ? page * PAGE + 1 : 0;
  const to = Math.min((page + 1) * PAGE, data.total);
  const sortable = (c: string) => !c.startsWith("email_") && !c.startsWith("phone_") && c !== "employer";

  return (
    <section className="results">
      <div className="toolbar">
        <span>Showing {full(from)}–{full(to)} of {full(data.total)}</span>
        <span className="spacer" />
        <label title="Shows full emails and phone numbers on screen">
          <input type="checkbox" checked={reveal} onChange={(e) => setReveal(e.target.checked)} /> Reveal contacts
        </label>
        <button disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
        <button disabled={to >= data.total} onClick={() => setPage(page + 1)}>Next</button>
        <button className="primary" disabled={!data.total} onClick={onExport}>Export…</button>
      </div>
      {reveal && <p className="notice">Contacts are visible. Turn this off before sharing your screen.</p>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              {data.columns.map((c) => (
                <th key={c} className={sortable(c) ? "sortable" : ""}
                    onClick={() => sortable(c) && setSort(sort?.col === c ? { col: c, desc: !sort.desc } : { col: c, desc: false })}>
                  {c.replaceAll("_", " ")}{sort?.col === c ? (sort.desc ? " ▼" : " ▲") : ""}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.rows.map((r, i) => (
              <tr key={i}>{data.columns.map((c) => <td key={c}>{r[c] ?? ""}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
