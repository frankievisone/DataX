import { useEffect, useState } from "react";
import { api, type Audience, type Entity, type ExportResult, type OptOutEntry } from "../api";
import { full } from "../lib/format";

export function ExportDialog({ audience, count, onClose }: { audience: Audience; count: number; onClose: () => void }) {
  const [label, setLabel] = useState("audience");
  const [ids, setIds] = useState(3);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [result, setResult] = useState<ExportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setError(null);
    try {
      setResult(await api.export(audience, { label, maxIdentifiers: ids }, (done, total) => setProgress({ done, total })));
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div className="modal" role="dialog" aria-label="Export">
      <div className="card">
        <h2>Export {full(count)} {audience.entity === "person" ? "people" : "businesses"}</h2>
        {!result ? (
          <>
            <label>File name <input value={label} onChange={(e) => setLabel(e.target.value)} /></label>
            <label>Emails and phones per record
              <select value={ids} onChange={(e) => setIds(Number(e.target.value))}>
                {[1, 2, 3, 4, 5].map((n) => <option key={n}>{n}</option>)}
              </select>
            </label>
            <p className="muted">
              Do Not Call status isn't in this data. Check the registers and consent rules before calling or texting.
            </p>
            {progress && <progress max={progress.total || 1} value={progress.done} />}
            {error && <p className="error">{error}</p>}
            <div className="actions">
              <button onClick={onClose}>Cancel</button>
              <button className="primary" disabled={!!progress && !error} onClick={run}>Export CSV</button>
            </div>
          </>
        ) : (
          <>
            <p>Exported {full(result.rows)} rows in {result.seconds.toFixed(1)} s to:</p>
            <p><code>{result.path}</code></p>
            <p className="notice">This CSV is not encrypted. Delete it when you're done.</p>
            <div className="actions"><button className="primary" onClick={onClose}>Done</button></div>
          </>
        )}
      </div>
    </div>
  );
}

export function OptOuts({ onChanged }: { onChanged: () => void }) {
  const [entity, setEntity] = useState<Entity>("person");
  const [kind, setKind] = useState<"email" | "phone">("email");
  const [value, setValue] = useState("");
  const [entries, setEntries] = useState<OptOutEntry[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const load = () => api.optoutList().then((r) => setEntries(r.entries));
  useEffect(() => {
    load();
  }, []);
  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    const r = await api.optoutAdd(entity, kind, value);
    setMsg(r.matched ? `Opted out ${r.matched} matching record(s).` : "No matching record today. The request is kept on file.");
    setValue("");
    load();
    onChanged();
  };
  return (
    <section className="optouts">
      <h2>Opt-outs</h2>
      <p className="muted">Opted-out records are removed from every count, preview and export immediately.</p>
      <form onSubmit={add} className="row">
        <select value={entity} onChange={(e) => setEntity(e.target.value as Entity)}>
          <option value="person">Person</option><option value="business">Business</option>
        </select>
        <select value={kind} onChange={(e) => setKind(e.target.value as "email" | "phone")}>
          <option value="email">Email</option><option value="phone">Phone</option>
        </select>
        <input value={value} onChange={(e) => setValue(e.target.value)} placeholder={kind === "email" ? "name@example.com" : "(216) 555-1234"} />
        <button className="primary" disabled={!value.trim()}>Opt out</button>
      </form>
      {msg && <p className="notice">{msg}</p>}
      <table>
        <thead><tr><th>Type</th><th>Identifier</th><th>Added</th><th>Matched</th></tr></thead>
        <tbody>
          {entries.map((e, i) => (
            <tr key={i}><td>{e.entity} {e.kind}</td><td>{e.value_masked}</td><td>{e.added_at}</td><td>{e.matched ? "Yes" : "No"}</td></tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
