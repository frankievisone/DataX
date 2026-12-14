import { useEffect, useRef, useState } from "react";
import {
  api, BUSINESS_COLUMNS, isTauri, PERSON_COLUMNS,
  type Audience, type Entity, type ExportLogEntry, type ExportResult, type Info, type OptOutEntry,
} from "../api";
import { full } from "../lib/format";
import { isMac } from "../state";

const pretty = (c: string) => c.replaceAll("_", " ").replace("zip5", "ZIP").replace(/\b(dma|cbsa)\b/, (m) => m.toUpperCase());

/** Close on Escape and keep focus inside the dialog's first field. */
function useDialog<E extends HTMLElement = HTMLDivElement>(onClose: () => void, busy = false) {
  const ref = useRef<E>(null);
  useEffect(() => {
    const f = (e: KeyboardEvent) => e.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", f);
    ref.current?.querySelector<HTMLElement>("input, select, button")?.focus();
    return () => window.removeEventListener("keydown", f);
  }, [onClose, busy]);
  return ref;
}

export function ExportDialog({ audience, count, defaultLabel, onClose }: {
  audience: Audience; count: number; defaultLabel?: string; onClose: () => void;
}) {
  const person = audience.entity === "person";
  const base = person ? PERSON_COLUMNS : BUSINESS_COLUMNS;
  const all = [...base, "emails", "phones", ...(person ? ["employer"] : [])];
  const [chosen, setChosen] = useState<Set<string>>(() => new Set(all.filter((c) => c !== "employer" || audience.employer_expr)));
  const [label, setLabel] = useState(defaultLabel || "audience");
  const [ids, setIds] = useState(3);
  const [path, setPath] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ExportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ref = useDialog(onClose, running);

  const columns = all.filter((c) => chosen.has(c));
  // The core's default columns: every base column, emails, phones, and the employer only
  // with an employer filter. Send the list only when it differs, so the file is the default one.
  const defaults = all.filter((c) => c !== "employer" || audience.employer_expr);
  const everything = columns.length === defaults.length && defaults.every((c) => chosen.has(c));
  const contacts = chosen.has("emails") || chosen.has("phones");

  const run = async () => {
    setError(null);
    setRunning(true);
    setProgress({ done: 0, total: count });
    try {
      setResult(await api.export(audience,
        { label, maxIdentifiers: ids, path: path ?? undefined, columns: everything ? undefined : columns },
        (done, total) => setProgress({ done, total })));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRunning(false);
    }
  };
  const choose = async () => {
    const p = await api.pickExportPath(`${label.replace(/[^A-Za-z0-9 ._-]+/g, "").trim().replace(/ /g, "-") || "audience"}.csv`);
    if (p) setPath(p);
  };
  const toggle = (c: string, on: boolean) => setChosen((s) => { const n = new Set(s); if (on) n.add(c); else n.delete(c); return n; });

  return (
    <div className="modal" role="dialog" aria-modal="true" aria-label="Export">
      <div className="card wide" ref={ref}>
        <h2>Export {full(count)} {person ? "people" : "businesses"}</h2>
        {!result ? (
          <>
            <label>File label <input value={label} onChange={(e) => setLabel(e.target.value)} disabled={running}
              onKeyDown={(e) => { if (e.key === "Enter" && !running && columns.length > 0) { e.preventDefault(); run(); } }} /></label>
            <fieldset disabled={running}>
              <legend>Columns</legend>
              <div className="checks">
                {all.map((c) => (
                  <label key={c}><input type="checkbox" checked={chosen.has(c)} onChange={(e) => toggle(c, e.target.checked)} /> {pretty(c)}</label>
                ))}
              </div>
              <div className="row small">
                <button type="button" className="link" onClick={() => setChosen(new Set(all))}>All</button>
                <button type="button" className="link" onClick={() => setChosen(new Set())}>None</button>
              </div>
            </fieldset>
            {contacts && (
              <label>Emails and phones per record
                <select value={ids} onChange={(e) => setIds(Number(e.target.value))} disabled={running}>
                  {[1, 2, 3, 4, 5].map((n) => <option key={n}>{n}</option>)}
                </select>
              </label>
            )}
            <div className="dest">
              <span>Save to: <code>{path ?? `exports/${label.replace(/[^A-Za-z0-9 ._-]+/g, "").trim().replace(/ /g, "-") || "audience"}-<date>.csv`}</code>
                {!path && <span className="muted"> on the drive</span>}</span>
              <span className="spacer" />
              <button type="button" onClick={choose} disabled={running}>Choose…</button>
              {path && <button type="button" className="link" onClick={() => setPath(null)} disabled={running}>Use the drive</button>}
            </div>
            {chosen.has("phones") && (
              <p className="muted small">
                Do Not Call status isn't in this data. Check the registers and consent rules before calling or texting.
              </p>
            )}
            <p className="muted small">
              Don't use exports to choose or exclude people for housing, credit, job or insurance offers by protected traits.
            </p>
            {progress && running && (
              <>
                <progress max={progress.total || 1} value={progress.done} />
                <p className="muted small">{full(progress.done)} of {full(progress.total)}</p>
              </>
            )}
            {error && <p className="error" role="alert">{error}</p>}
            <div className="actions">
              <button onClick={onClose} disabled={running}>Cancel</button>
              <button className="primary" disabled={running || columns.length === 0} onClick={run}>
                {running ? "Exporting…" : `Export ${full(count)} rows`}
              </button>
            </div>
          </>
        ) : (
          <>
            <p>Exported {full(result.rows)} rows in {result.seconds.toFixed(1)} s to:</p>
            <p><code className="path">{result.path}</code></p>
            <p className="notice">This CSV is not encrypted. Delete it when you're done.</p>
            <div className="actions">
              <button onClick={() => api.revealExport(result.path).catch((e: Error) => setError(e.message))}>
                {isMac ? "Show in Finder" : "Show in folder"}
              </button>
              <button className="primary" onClick={onClose}>Done</button>
            </div>
            {error && <p className="error" role="alert">{error}</p>}
          </>
        )}
      </div>
    </div>
  );
}

export function SaveDialog({ existing, onSave, onClose }: { existing: string[]; onSave: (name: string) => Promise<void>; onClose: () => void }) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const ref = useDialog<HTMLFormElement>(onClose);
  const taken = existing.includes(name.trim());
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await onSave(name.trim());
      onClose();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <div className="modal" role="dialog" aria-modal="true" aria-label="Save audience">
      <form className="card" ref={ref} onSubmit={submit}>
        <h2>Save this audience</h2>
        <p className="muted small">Saves the traits and logic only, never the people, so it can be re-run later.</p>
        <label>Name <input value={name} onChange={(e) => setName(e.target.value)} /></label>
        {taken && <p className="notice">Replaces the saved audience with this name.</p>}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions">
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!name.trim()}>Save</button>
        </div>
      </form>
    </div>
  );
}

export function OptOuts({ onChanged }: { onChanged: () => void }) {
  const [entity, setEntity] = useState<Entity>("person");
  const [kind, setKind] = useState<"email" | "phone" | "name">("email");
  const [value, setValue] = useState("");
  const [first, setFirst] = useState("");
  const [last, setLast] = useState("");
  const [zip, setZip] = useState("");
  const [entries, setEntries] = useState<OptOutEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => api.optoutList().then((r) => { setEntries(r.entries); setTotal(r.total); });
  useEffect(() => {
    load();
  }, []);

  const done = (matched: number, extra = "") => {
    setMsg(`${extra}${matched ? `Opted out ${full(matched)} matching record(s).` : "No matching record today. The request is kept on file."}`);
    load();
    onChanged();
  };
  const guard = async (f: () => Promise<void>) => {
    setError(null);
    setMsg(null);
    setBusy(true);
    try {
      await f();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const add = (e: React.FormEvent) => {
    e.preventDefault();
    guard(async () => {
      if (kind === "name") {
        done((await api.optoutAddPerson(first, last, zip)).matched);
        setFirst(""); setLast(""); setZip("");
      } else {
        done((await api.optoutAdd(entity, kind, value)).matched);
        setValue("");
      }
    });
  };
  const importCsv = () => guard(async () => {
    const path = await api.pickCsvFile();
    if (!path) return;
    const r = await api.optoutImport(entity, path);
    done(r.matched, `Read ${full(r.rows)} row(s). `);
  });
  const ready = kind === "name" ? !!(first.trim() && last.trim() && zip.trim()) : !!value.trim();

  return (
    <section className="panel optouts">
      <h1>Opt-outs</h1>
      <p className="muted">Opted-out records are removed from every count, preview and export immediately.</p>
      <form onSubmit={add} className="row wrap">
        <select aria-label="Record type" value={kind === "name" ? "person" : entity} disabled={kind === "name"}
                onChange={(e) => setEntity(e.target.value as Entity)}>
          <option value="person">Person</option><option value="business">Business</option>
        </select>
        <select aria-label="Identify by" value={kind} onChange={(e) => setKind(e.target.value as "email" | "phone" | "name")}>
          <option value="email">Email</option><option value="phone">Phone</option><option value="name">Name and ZIP</option>
        </select>
        {kind === "name" ? (
          <>
            <input aria-label="First name" placeholder="First name" value={first} onChange={(e) => setFirst(e.target.value)} />
            <input aria-label="Last name" placeholder="Last name" value={last} onChange={(e) => setLast(e.target.value)} />
            <input aria-label="ZIP" placeholder="ZIP" className="zip" inputMode="numeric" maxLength={5} value={zip}
                   onChange={(e) => setZip(e.target.value.replace(/\D/g, ""))} />
          </>
        ) : (
          <input className="grow" aria-label={kind === "email" ? "Email" : "Phone"} value={value} onChange={(e) => setValue(e.target.value)}
                 placeholder={kind === "email" ? "name@example.com" : "(216) 555-1234"} />
        )}
        <button className="primary" disabled={!ready || busy}>Opt out</button>
      </form>
      <div className="row">
        <button onClick={importCsv} disabled={busy}>Import a CSV…</button>
        <span className="muted small">
          A header row and the columns <code>kind,value</code>; kind is <code>email</code> or <code>phone</code>.
          Imported as {entity === "person" ? "people" : "businesses"}.
          {!isTauri && " (The browser preview pretends to read a file.)"}
        </span>
      </div>
      {msg && <p className="notice" role="status">{msg}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <table>
        <thead><tr><th>Type</th><th>Identifier</th><th>Added</th><th>Matched</th></tr></thead>
        <tbody>
          {entries.map((e, i) => (
            <tr key={i}><td>{e.entity} {e.kind}</td><td>{e.value_masked}</td><td>{e.added_at}</td><td>{e.matched ? "Yes" : "No"}</td></tr>
          ))}
          {entries.length === 0 && <tr><td colSpan={4} className="empty">
            <strong>No opt-outs yet.</strong>
            <span>When someone asks to be removed, add their email, phone or name above. They disappear from every count, preview and export at once, and stay removed after the drive is locked.</span>
          </td></tr>}
        </tbody>
      </table>
      {total > entries.length && <p className="muted small">Showing {full(entries.length)} of {full(total)}.</p>}
    </section>
  );
}

export function ExportLog() {
  const [entries, setEntries] = useState<ExportLogEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.exportLog(500).then(setEntries, (e: Error) => setError(e.message));
  }, []);
  return (
    <section className="panel">
      <h1>Export history</h1>
      <p className="muted">Every export from this drive, newest first (<code>logs/exports.log</code>). Exported files are not encrypted: delete them once used.</p>
      {error && <p className="error">{error}</p>}
      {entries === null ? <p className="muted">Loading…</p> : (
        <table>
          <thead><tr><th>Date</th><th>Audience</th><th className="num">Rows</th><th>File</th></tr></thead>
          <tbody>
            {entries.map((e, i) => (
              <tr key={i}>
                <td>{e.time.replace("T", " ").replace(/Z$/, " UTC")}</td>
                <td className="wrap-cell" title={[e.expr, e.employer_expr].filter(Boolean).join(" | ")}>{e.audience}</td>
                <td className="num">{full(e.rows)}</td>
                <td>{e.file}</td>
              </tr>
            ))}
            {entries.length === 0 && <tr><td colSpan={4} className="empty">
              <strong>No exports yet.</strong>
              <span>Each export you make from this drive is listed here: when, which audience, how many rows and the file name.</span>
            </td></tr>}
          </tbody>
        </table>
      )}
    </section>
  );
}

// Drives built before the build wrote known_limits.
const FALLBACK_LIMITS = [
  "Nobody under 18 is included.",
  "Religion and other sensitive traits are withheld for residents of some states under state privacy laws, so their counts are lower than the trait's national size. Each such trait shows a note.",
  "Do Not Call status is not included. Check the registers before calling or texting anyone on an export.",
];

export function DataInfo({ info }: { info: Info }) {
  const rows: [string, string][] = [
    ["People", full(info.people)],
    ["Businesses", full(info.businesses)],
    ["Build date", info.build_date],
    ["Source snapshot", info.snapshot_id || "—"],
    ["Schema version", String(info.schema_version)],
    ["Active opt-outs", full(info.opt_outs)],
    ["Memory mode", info.low_memory_mode ? "Low-memory (this computer has under 30 GB of RAM; searches are a little slower)" : "Normal"],
    ["Data", info.synthetic ? "Synthetic test data, not real people" : "Real data"],
  ];
  return (
    <section className="panel">
      <h1>Data info</h1>
      <table className="kv"><tbody>{rows.map(([k, v]) => <tr key={k}><th>{k}</th><td>{v}</td></tr>)}</tbody></table>
      <h2 className="sub">Known limits of the data</h2>
      <ul className="limits">
        {(info.known_limits?.length ? info.known_limits : FALLBACK_LIMITS).map((l) => <li key={l}>{l}</li>)}
      </ul>
    </section>
  );
}
