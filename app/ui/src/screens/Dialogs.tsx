import { Fragment, useEffect, useRef, useState } from "react";
import {
  api, BUSINESS_COLUMNS, isTauri, PERSON_COLUMNS,
  type ApiError, type Audience, type Entity, type ExportLayout, type ExportPreset, type PresetSettings, type ExportLogEntry, type ExportResult, STANDARD_LAYOUT, type Info, type OptOutEntry, type OptOutLogEntry, type SavedAudience,
} from "../api";
import { full } from "../lib/format";
import { isMac } from "../state";
import { remaining, SkelLines, SkelRows, TileLoader, useElapsed, clock } from "../Loading";

const pretty = (c: string) => c.replaceAll("_", " ").replace("zip5", "ZIP").replace(/\b(dma|cbsa)\b/, (m) => m.toUpperCase());

/** A dialog: Escape closes it, Tab stays inside it, focus starts on its first field and goes
 *  back to whatever opened it when it closes. */
function useDialog<E extends HTMLElement = HTMLDivElement>(onClose: () => void, busy = false) {
  const ref = useRef<E>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    (ref.current?.querySelector<HTMLElement>("[data-autofocus]") ?? ref.current?.querySelector<HTMLElement>("input, select, button"))?.focus();
    const f = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busyRef.current) close.current();
      if (e.key !== "Tab" || !ref.current) return;
      const items = [...ref.current.querySelectorAll<HTMLElement>("button, input, select, textarea, [tabindex]:not([tabindex='-1'])")]
        .filter((el) => !el.hasAttribute("disabled") && el.offsetParent !== null);
      if (!items.length) return;
      const first = items[0], last = items[items.length - 1];
      if (!ref.current.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
      else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", f);
    return () => {
      window.removeEventListener("keydown", f);
      if (opener?.isConnected) opener.focus();
    };
  }, []);
  return ref;
}

const SPLIT_DEFAULT = 50_000;
const HASHED = new Set(["meta", "google"]);
/** How each format reads in the picker: grouped, a short title and what it holds. */
const FORMAT_GROUPS = ["Lists", "Ad platforms"] as const;
const FORMAT_FACE: Record<string, { group: (typeof FORMAT_GROUPS)[number]; title: string; sub: string }> = {
  standard: { group: "Lists", title: "Full records", sub: "Columns you choose" },
  emails: { group: "Lists", title: "Email list", sub: "One row per address" },
  phones: { group: "Lists", title: "Phone list", sub: "One row per number" },
  mailing: { group: "Lists", title: "Mailing list", sub: "One per household" },
  meta: { group: "Ad platforms", title: "Meta", sub: "Contacts, hashed" },
  google: { group: "Ad platforms", title: "Google Ads", sub: "Contacts, hashed" },
  maids_meta: { group: "Ad platforms", title: "Meta", sub: "Mobile ad IDs" },
  maids_google: { group: "Ad platforms", title: "Google Ads", sub: "Mobile ad IDs" },
};
const PER_RECORD = new Set(["emails", "phones", "maids_meta", "maids_google"]);

/** The formats this audience can use: right entity, and any contact kind they need is on the drive. */
export function formatsFor(layouts: ExportLayout[] | undefined, entity: string, kinds?: string[] | null): ExportLayout[] {
  const ok = (layouts ?? []).filter((l) => (!l.entities || l.entities.includes(entity)) && (!l.needs || (kinds ?? []).includes(l.needs)));
  return ok.length ? ok : [STANDARD_LAYOUT];
}

/** Settings of an earlier export, to run it again (from Export history). */
/** What "Export again" fills in from an export history row. */
export type ExportPrefill = { layout?: string; columns?: string[] | null; dataSheet?: boolean };

export function ExportDialog({ audience, count, defaultLabel, layouts, kinds, onClose, preset }: {
  audience: Audience; count: number; defaultLabel?: string; layouts?: ExportLayout[]; kinds?: string[] | null; onClose: () => void;
  preset?: ExportPrefill;
}) {
  const person = audience.entity === "person";
  const base = person ? PERSON_COLUMNS : BUSINESS_COLUMNS;
  const all = [...base, "emails", "phones", ...(person ? ["employer"] : [])];
  const formats = formatsFor(layouts, audience.entity, kinds);
  const [layout, setLayout] = useState(formats.find((f) => f.name === preset?.layout)?.name ?? formats[0].name);
  const [chosen, setChosen] = useState<Set<string>>(() => {
    const again = preset?.columns?.filter((c) => all.includes(c));
    return new Set(again?.length ? again : all.filter((c) => c !== "employer" || audience.employer_expr));
  });
  const [label, setLabel] = useState(defaultLabel || "audience");
  const [ids, setIds] = useState(3);
  const [path, setPath] = useState<string | null>(null);
  const [split, setSplit] = useState(false);
  const [splitRows, setSplitRows] = useState(String(SPLIT_DEFAULT));
  const [sheet, setSheet] = useState(preset?.dataSheet ?? true);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [running, setRunning] = useState(false);
  // Stop pressed, waiting for the core to reach the next batch; then "stopped" until the next run.
  const [stopping, setStopping] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [result, setResult] = useState<ExportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ref = useDialog(onClose, running);
  const elapsed = useElapsed(running);
  // Export presets: saved settings, kept encrypted on the drive with the saved views.
  const [presets, setPresets] = useState<ExportPreset[]>([]);
  const [presetName, setPresetName] = useState("");
  const [naming, setNaming] = useState<string | null>(null);
  const [confirmDrop, setConfirmDrop] = useState(false);
  const [presetMsg, setPresetMsg] = useState<string | null>(null);
  const loadPresets = () => api.presetList().then((l) => setPresets(l.filter((p) => p.entity === audience.entity))).catch(() => setPresets([]));
  useEffect(() => { loadPresets(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const standard = layout === "standard";
  const hashed = HASHED.has(layout);
  const columns = all.filter((c) => chosen.has(c));
  // The core's default columns: every base column, emails, phones, and the employer only
  // with an employer filter. Send the list only when it differs, so the file is the default one.
  const defaults = all.filter((c) => c !== "employer" || audience.employer_expr);
  const everything = columns.length === defaults.length && defaults.every((c) => chosen.has(c));
  const perRecord = standard ? chosen.has("emails") || chosen.has("phones") : PER_RECORD.has(layout);
  const phonesOut = (standard && chosen.has("phones")) || layout === "phones";
  const rowsPerFile = Number(splitRows);
  const splitOk = !split || (Number.isInteger(rowsPerFile) && rowsPerFile >= 1000);
  const canRun = !running && splitOk && (!standard || columns.length > 0);
  const current = formats.find((f) => f.name === layout) ?? formats[0];
  const fileStem = label.replace(/[^A-Za-z0-9 ._-]+/g, "").trim().replace(/ /g, "-") || "audience";
  const what = person ? "people" : "businesses";

  const run = async () => {
    if (!canRun) return;
    setError(null);
    setStopped(false);
    setStopping(false);
    setRunning(true);
    setProgress({ done: 0, total: count });
    try {
      setResult(await api.export(audience, {
        label, maxIdentifiers: ids, path: path ?? undefined, layout,
        columns: standard && !everything ? columns : undefined,
        splitRows: split ? rowsPerFile : undefined, dataSheet: sheet,
      }, (done, total) => setProgress({ done, total })));
    } catch (e) {
      if ((e as ApiError).code === "CANCELLED") setStopped(true);
      else setError((e as Error).message);
    } finally {
      setRunning(false);
      setStopping(false);
    }
  };
  const stop = () => {
    setStopping(true);
    api.cancelExport().catch(() => setStopping(false));
  };
  const choose = async () => {
    const p = await api.pickExportPath(`${fileStem}.csv`);
    if (p) setPath(p);
  };
  const settingsNow = (): PresetSettings => ({
    layout, columns: standard ? columns : undefined, maxIdentifiers: ids,
    splitRows: split ? rowsPerFile : undefined, dataSheet: sheet,
  });
  const applyPreset = (n: string) => {
    setPresetName(n);
    setConfirmDrop(false);
    setPresetMsg(null);
    const p = presets.find((x) => x.name === n);
    if (!p) return;
    const st = p.settings;
    const f = formats.find((x) => x.name === st.layout);
    if (f) setLayout(f.name);
    const cols = st.columns?.filter((c) => all.includes(c));
    if (cols?.length) setChosen(new Set(cols));
    if (typeof st.maxIdentifiers === "number" && st.maxIdentifiers >= 1) setIds(Math.min(10, Math.round(st.maxIdentifiers)));
    setSplit(!!st.splitRows);
    if (st.splitRows) setSplitRows(String(st.splitRows));
    if (typeof st.dataSheet === "boolean") setSheet(st.dataSheet);
    setPresetMsg(f || !st.layout ? `Applied "${p.name}".` : `Applied "${p.name}"; its format isn't available for this view.`);
  };
  const savePreset = async () => {
    const n = (naming ?? "").replace(/\s+/g, " ").trim();
    if (!n) return;
    try {
      await api.presetPut(n, audience.entity, settingsNow());
      setNaming(null);
      await loadPresets();
      setPresetName(n);
      setPresetMsg(`Saved preset "${n}".`);
    } catch (e) { setPresetMsg((e as Error).message); }
  };
  const dropPreset = async () => {
    if (!confirmDrop) { setConfirmDrop(true); return; }
    try {
      await api.presetDelete(presetName);
      await loadPresets();
      setPresetMsg(`Deleted preset "${presetName}".`);
      setPresetName("");
      setConfirmDrop(false);
    } catch (e) { setPresetMsg((e as Error).message); }
  };
  const toggle = (c: string, on: boolean) => setChosen((s) => { const n = new Set(s); if (on) n.add(c); else n.delete(c); return n; });
  const name = (p: string) => p.split(/[\\/]/).pop() ?? p;

  // What the file will hold, for the summary. Exact rows only where one record is one row.
  const face = FORMAT_FACE[current.name] ?? { title: current.label, sub: "" };
  const fields = standard
    ? `${columns.length} column${columns.length === 1 ? "" : "s"}`
    : layout === "emails" ? "Email addresses" : layout === "phones" ? "Phone numbers" : layout === "mailing" ? "Name and postal address"
    : layout.startsWith("maids") ? "Mobile ad IDs" : hashed ? "Hashed contacts, name, place" : current.label;
  const rowsText = standard
    ? `${full(count)} (one per record)`
    : layout === "mailing" ? "One per household" : PER_RECORD.has(layout) ? `Up to ${ids} per record` : "Depends on eligible contacts";
  const close = (
    <button type="button" className="icon-btn" aria-label="Close" onClick={onClose} disabled={running}>
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
    </button>
  );
  const download = <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 4v11M7 10l5 5 5-5" /><path d="M5 20h14" /></svg>;

  return (
    <div className="modal" role="dialog" aria-modal="true" aria-label="Export">
      <div className="card wide export" ref={ref}>
        <header className="dialog-head">
          <div>
            <p className="eyebrow"><span className="dot" aria-hidden="true" />{result ? "Export / Done" : "Export / Review"}</p>
            <h2>Export {full(count)} {what}</h2>
            {!result && <p className="sub">Choose what goes into this file before exporting.</p>}
          </div>
          {close}
        </header>
        {!result ? (
          <>
            <div className="dialog-body">
              <div className="dialog-main">
                <label>File label <input data-autofocus value={label} onChange={(e) => setLabel(e.target.value)} disabled={running}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); run(); } }} /></label>
                <div className="presets" role="group" aria-label="Presets">
                  {naming === null ? (
                    <>
                      <label className="inline">Preset
                        <select value={presetName} onChange={(e) => applyPreset(e.target.value)} disabled={running || !presets.length}>
                          <option value="">{presets.length ? "Choose a preset…" : "No presets yet"}</option>
                          {presets.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
                        </select>
                      </label>
                      <button type="button" className="quiet" onClick={() => { setNaming(presetName); setPresetMsg(null); }} disabled={running}>Save as preset…</button>
                      {presetName && (
                        <button type="button" className={`quiet ${confirmDrop ? "danger-text" : ""}`} onClick={dropPreset} disabled={running}
                          onBlur={() => setConfirmDrop(false)}>{confirmDrop ? "Click again to delete" : "Delete preset"}</button>
                      )}
                    </>
                  ) : (
                    <>
                      <label className="inline">Preset name
                        <input autoFocus value={naming} maxLength={80} onChange={(e) => setNaming(e.target.value)}
                          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); savePreset(); } if (e.key === "Escape") { e.stopPropagation(); setNaming(null); } }} />
                      </label>
                      <button type="button" onClick={savePreset} disabled={!naming.trim()}>Save preset</button>
                      <button type="button" className="quiet" onClick={() => setNaming(null)}>Cancel</button>
                    </>
                  )}
                  {presetMsg && <span className="preset-msg" role="status">{presetMsg}</span>}
                </div>
                {formats.length > 1 && (
                  <fieldset disabled={running}>
                    <legend>Format</legend>
                    <div className="formats" role="radiogroup" aria-label="Format">
                      {FORMAT_GROUPS.map((g) => {
                        const items = formats.filter((f) => (FORMAT_FACE[f.name]?.group ?? "Lists") === g);
                        if (!items.length) return null;
                        return (
                          <div className="format-group" key={g}>
                            <span className="format-group-name" aria-hidden="true">{g}</span>
                            <div className="format-grid">
                              {items.map((f) => {
                                const fc = FORMAT_FACE[f.name] ?? { title: f.label, sub: "" };
                                return (
                                  <label key={f.name} className={`format ${layout === f.name ? "on" : ""}`}>
                                    <input type="radio" name="format" value={f.name} checked={layout === f.name}
                                           aria-label={f.label} onChange={() => setLayout(f.name)} />
                                    <span className="format-title">{fc.title}</span>
                                    {fc.sub && <span className="format-sub">{fc.sub}</span>}
                                  </label>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    <p className="muted small format-summary">{current.summary.replace("{k}", String(ids))}</p>
                  </fieldset>
                )}
                {standard && (
                  <fieldset disabled={running}>
                    <legend>Columns</legend>
                    <div className="legend-actions">
                      <button type="button" className="link" onClick={() => setChosen(new Set(all))}>All</button>
                      <button type="button" className="link" onClick={() => setChosen(new Set())}>None</button>
                    </div>
                    <div className="checks">
                      {all.map((c) => (
                        <label key={c}><input type="checkbox" checked={chosen.has(c)} onChange={(e) => toggle(c, e.target.checked)} /> {pretty(c)}</label>
                      ))}
                    </div>
                    {columns.length === 0 && <p className="error small" role="alert">Choose at least one column.</p>}
                  </fieldset>
                )}
                <div className="dest">
                  <span className="dest-label">Save to</span>
                  <code className="path">{path ?? `exports/${fileStem}-<date>${split ? "-001" : ""}.csv`}</code>
                  {!path && <span className="muted small">on the drive</span>}
                  <span className="spacer" />
                  <button type="button" onClick={choose} disabled={running}>Choose…</button>
                  {path && <button type="button" className="link" onClick={() => setPath(null)} disabled={running}>Use the drive</button>}
                </div>
                <details className="advanced" open={!splitOk || undefined}>
                  <summary>
                    <svg aria-hidden="true" width="10" height="10" viewBox="0 0 10 10"><path d="M3 1.5L7 5 3 8.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
                    Advanced options
                  </summary>
                  <div className="export-options">
                    {perRecord && (
                      <label className="inline">{layout === "emails" ? "Emails" : layout === "phones" ? "Phones" : layout.startsWith("maids") ? "Ad IDs" : "Emails and phones"} per record
                        <select value={ids} onChange={(e) => setIds(Number(e.target.value))} disabled={running}>
                          {[1, 2, 3, 4, 5].map((n) => <option key={n}>{n}</option>)}
                        </select>
                      </label>
                    )}
                    <label className="inline check">
                      <input type="checkbox" checked={split} onChange={(e) => setSplit(e.target.checked)} disabled={running} />
                      Split into files of
                      <input type="number" min={1000} step={1000} className="num" aria-label="Rows per file" value={splitRows}
                        onChange={(e) => { setSplitRows(e.target.value); setSplit(true); }} disabled={running} />
                      rows
                    </label>
                    <label className="inline check">
                      <input type="checkbox" checked={sheet} onChange={(e) => setSheet(e.target.checked)} disabled={running} />
                      Data sheet (what's in the file, counts, limits, handling)
                    </label>
                  </div>
                </details>
                {!splitOk && <p className="error small" role="alert">Rows per file must be a whole number of at least 1,000.</p>}
                {phonesOut && (
                  <p className="muted small">
                    Check the Do Not Call registers and consent rules before calling or texting anyone on this list.
                  </p>
                )}
                {hashed && (
                  <p className="notice small">
                    Hashed values still identify people to the ad platform. Upload only under your agreement with it,
                    and never audiences built on sensitive traits (health, religion, ethnicity and the like).
                  </p>
                )}
                {layout.startsWith("maids") && (
                  <p className="notice small">
                    Mobile ad IDs identify people's devices to the ad platform. Upload only under your agreement with it,
                    and never audiences built on sensitive traits (health, religion, ethnicity and the like).
                  </p>
                )}
                <p className="muted small">
                  Don't use exports to choose or exclude people for housing, credit, job or insurance offers by protected traits.
                </p>
              </div>
              <section className="out-summary" aria-label="Output summary">
                <p className="eyebrow">Output summary</p>
                <dl>
                  <div><dt>Selected {what}</dt><dd>{full(count)}</dd></div>
                  <div><dt>Format</dt><dd>{face.title}{face.sub && !standard ? <span className="muted"> · {face.sub}</span> : null}</dd></div>
                  <div><dt>{standard ? "Columns" : "Fields"}</dt><dd>{fields}</dd></div>
                  <div><dt>Rows</dt><dd>{rowsText}</dd></div>
                  <div><dt>Files</dt><dd>{split && splitOk ? `Split every ${full(rowsPerFile)} rows` : "One file"}{sheet ? " + data sheet" : ""}</dd></div>
                </dl>
                <p className="small muted">
                  {standard ? "One row per record." : "One record can give several rows, or none if it has no eligible contact."}
                  {" "}Opt-outs are already left out of these counts and of the file.
                </p>
                <p className="small muted local">
                  <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg>
                  Saved as a file only. Nothing is uploaded.
                </p>
              </section>
            </div>
            <footer className="dialog-foot">
              {progress && running ? (() => {
                // Full records: one row per record, so the share done is known. Other formats
                // write a varying number of rows per record: show rows written and the time only.
                const frac = standard && progress.total ? Math.min(1, progress.done / progress.total) : undefined;
                const eta = standard ? remaining(progress.done, progress.total, elapsed) : null;
                return (
                  <div className="export-wait" role="status" aria-live="polite">
                    <TileLoader size={34} progress={frac} />
                    <div className="meta">
                      <span><b>{standard ? `${full(progress.done)} of ${full(progress.total)}` : `${full(progress.done)} rows written`}</b></span>
                      <span className="t">{clock(elapsed)}{eta ? ` · ${eta}` : ""}</span>
                    </div>
                    <div className={`pline ${frac === undefined ? "unknown" : ""}`} role="progressbar" aria-label="Export progress"
                         aria-valuemin={0} aria-valuemax={standard ? progress.total : undefined} aria-valuenow={standard ? progress.done : undefined}>
                      <span style={frac === undefined ? undefined : { width: `${frac * 100}%` }} />
                    </div>
                  </div>
                );
              })() : error ? <p className="error small" role="alert">{error}</p>
                : stopped ? <p className="stopped-line small" role="status"><span className="dot" aria-hidden="true" />Export stopped. No file was kept.</p>
                : <span className="muted small">CSV, written to {path ? "the folder you chose" : "the drive's exports folder"}.</span>}
              <span className="spacer" />
              {running
                ? <button className="stop" onClick={stop} disabled={stopping} aria-busy={stopping}>
                    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor" /></svg>
                    {stopping ? "Stopping…" : "Stop export"}
                  </button>
                : <button onClick={onClose}>Cancel</button>}
              <button className="primary" disabled={!canRun} aria-busy={running} onClick={run}>
                {download}{running ? "Exporting…" : standard ? `Export ${full(count)} rows` : "Export file"}
              </button>
            </footer>
          </>
        ) : (
          <>
            <div className="dialog-body single">
              <div className="dialog-main">
                <p className="done-line"><TileLoader size={22} done />Exported {full(result.rows)} rows{result.rows !== result.records ? ` from ${full(result.records)} ${what}` : ""}
                  {" "}in {result.seconds.toFixed(1)} s{result.paths.length > 1 ? `, in ${result.paths.length} files` : ""}:</p>
                {result.paths.length > 1 ? (
                  <ul className="files">
                    {result.paths.slice(0, 6).map((p) => <li key={p}><code className="path">{name(p)}</code></li>)}
                    {result.paths.length > 6 && <li className="muted">and {result.paths.length - 6} more</li>}
                  </ul>
                ) : <p><code className="path">{result.path}</code></p>}
                {result.data_sheet && <p className="muted small">Data sheet: <code>{name(result.data_sheet)}</code></p>}
                <p className="notice">{result.paths.length > 1 ? "These CSV files are" : "This CSV is"} not encrypted. Delete {result.paths.length > 1 ? "them" : "it"} when you're done.</p>
                {error && <p className="error" role="alert">{error}</p>}
              </div>
            </div>
            <footer className="dialog-foot">
              <span className="spacer" />
              <button onClick={() => api.revealExport(result.path).catch((e: Error) => setError(e.message))}>
                {isMac ? "Show in Finder" : "Show in folder"}
              </button>
              <button className="primary" onClick={onClose}>Done</button>
            </footer>
          </>
        )}
      </div>
    </div>
  );
}

export function SaveDialog({ existing, initial, onSave, onClose }: { existing: string[]; initial?: string; onSave: (name: string) => Promise<void>; onClose: () => void }) {
  // An open saved view is offered under its own name, so saving updates it; type another to save a copy.
  const [name, setName] = useState(initial ?? "");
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
    <div className="modal" role="dialog" aria-modal="true" aria-label="Save view">
      <form className="card" ref={ref} onSubmit={submit}>
        <h2>Save this view</h2>
        <p className="muted small">Saves the traits and logic only, never the people, so it can be re-run later.</p>
        <label>Name <input value={name} onChange={(e) => setName(e.target.value)} /></label>
        {taken && <p className="notice">{name.trim() === initial ? "Updates this saved view. Type another name to save a copy." : "Replaces the saved view with this name."}</p>}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions">
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!name.trim()}>Save</button>
        </div>
      </form>
    </div>
  );
}

/** Folder and note of a saved view. Both are optional and stored encrypted with the view. */
export function ViewDetailsDialog({ view, folders, onSave, onClose }: {
  view: SavedAudience; folders: string[]; onSave: (note: string | null, folder: string | null) => Promise<void>; onClose: () => void;
}) {
  const [folder, setFolder] = useState(view.folder ?? "");
  const [note, setNote] = useState(view.note ?? "");
  const [error, setError] = useState<string | null>(null);
  const ref = useDialog<HTMLFormElement>(onClose);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await onSave(note.trim() || null, folder.replace(/\s+/g, " ").trim() || null);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <div className="modal" role="dialog" aria-modal="true" aria-label="View details">
      <form className="card" ref={ref} onSubmit={submit}>
        <h2>{view.name}</h2>
        <p className="muted small">A folder groups views in the side panel. The note is for whoever runs this view next: what it's for, who asked.
          Leave out anyone's personal details.</p>
        <label>Folder <input data-autofocus list="view-folders" value={folder} maxLength={60} placeholder="No folder"
                             onChange={(e) => setFolder(e.target.value)} /></label>
        <datalist id="view-folders">{folders.map((f) => <option key={f} value={f} />)}</datalist>
        <label>Note <textarea rows={4} value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)}
                              placeholder="Spring mailer for the Ohio solar client" /></label>
        <p className="muted small count-hint">{note.length} / 1000</p>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions">
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="primary">Save details</button>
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
  // Taking back an opt-out added by mistake: one row at a time, with a reason that is logged.
  const [removing, setRemoving] = useState<OptOutEntry | null>(null);
  const [reason, setReason] = useState("");
  const remove = (e: React.FormEvent) => {
    e.preventDefault();
    const target = removing;
    if (!target) return;
    guard(async () => {
      const r = await api.optoutRemove(target.index, target.added_at, reason);
      setRemoving(null);
      setReason("");
      setMsg(r.restored
        ? `Opt-out removed: ${full(r.restored)} record(s) are back in counts and exports.`
        : "Opt-out removed. No record came back (it matched nobody, or another opt-out still covers them).");
      load();
      onChanged();
    });
  };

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
      <table className="optout-list">
        <thead><tr><th>Type</th><th>Identifier</th><th>Added</th><th>Matched</th><th><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>
          {entries.map((e, i) => (
            <Fragment key={`${e.index}-${e.added_at}-${i}`}>
              <tr className={removing === e ? "removing" : ""}>
                <td>{e.entity} {e.kind}</td><td>{e.value_masked}</td><td>{e.added_at}</td><td>{e.matched ? "Yes" : "No"}</td>
                <td className="row-actions">
                  {removing !== e && (
                    <button className="quiet" onClick={() => { setRemoving(e); setReason(""); setError(null); setMsg(null); }}
                            aria-label={`Remove the opt-out for ${e.value_masked}, added ${e.added_at}`}>Remove…</button>
                  )}
                </td>
              </tr>
              {removing === e && (
                <tr className="remove-row"><td colSpan={5}>
                  <form className="remove-optout" onSubmit={remove} aria-label="Remove opt-out">
                    <p><strong>Take back this opt-out?</strong> Every record it matched comes back into counts, previews
                      and exports, unless another opt-out still covers them. Only do this for a request added by mistake.</p>
                    <label><span>Reason (kept in <code>logs/optouts.log</code>; leave out the person's details)</span>
                      <input autoFocus value={reason} maxLength={500} onChange={(x) => setReason(x.target.value)}
                             placeholder="Typed the wrong address" />
                    </label>
                    <div className="actions">
                      <button type="button" onClick={() => setRemoving(null)}>Cancel</button>
                      <button className="danger" disabled={!reason.trim() || busy}>Remove opt-out</button>
                    </div>
                  </form>
                </td></tr>
              )}
            </Fragment>
          ))}
          {entries.length === 0 && <tr><td colSpan={5} className="empty">
            <strong>No opt-outs yet.</strong>
            <span>When someone asks to be removed, add their email, phone or name above. They disappear from every count, preview and export at once, and stay removed after the drive is locked.</span>
          </td></tr>}
        </tbody>
      </table>
      {total > entries.length && <p className="muted small">Showing {full(entries.length)} of {full(total)}.</p>}
      <OptOutActivity refresh={entries} />
    </section>
  );
}

const ACTION_WORD = { added: "Added", imported: "Imported", removed: "Removed" } as const;

/** The opt-out activity log (logs/optouts.log), newest first. Identifiers are masked by the core. */
export function OptOutActivity({ refresh }: { refresh: unknown }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<OptOutLogEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    api.optoutLog(200).then((r) => { setRows(r); setError(null); }, (e: Error) => setError(e.message));
  }, [open, refresh]);
  const what = (r: OptOutLogEntry) => r.kind === "csv"
    ? `CSV ${r.value_masked}${r.rows != null ? ` · ${full(r.rows)} row${r.rows === 1 ? "" : "s"}` : ""}`
    : `${r.entity} ${r.kind} · ${r.value_masked}`;
  return (
    <details className="optout-activity" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary>Activity log <span className="muted small">every add, import and removal, kept in <code>logs/optouts.log</code></span></summary>
      {error && <p className="error" role="alert">{error}</p>}
      {open && !rows && !error && <SkelLines n={3} />}
      {rows && (
        <div className="x-scroll"><table className="log optout-log">
          <thead><tr><th>When</th><th>Action</th><th>Request</th><th className="num">Records</th><th>Reason</th></tr></thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={`${r.time}-${i}`}>
                <td className="mono">{r.time}</td>
                <td><span className={`act ${r.action}`}>{ACTION_WORD[r.action] ?? r.action}</span></td>
                <td className="wrap-cell">{what(r)}</td>
                <td className="num">{full(r.records)}</td>
                <td className="wrap-cell">{r.reason ?? ""}</td>
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={5} className="empty"><span>Nothing logged yet.</span></td></tr>}
          </tbody>
        </table></div>
      )}
    </details>
  );
}

export function ExportLog({ layouts, drive, onOpen, onRerun }: {
  layouts?: ExportLayout[]; drive?: string; onOpen?: (e: ExportLogEntry) => void; onRerun?: (e: ExportLogEntry) => void;
}) {
  const [entries, setEntries] = useState<ExportLogEntry[] | null>(null);
  const [confirmDel, setConfirmDel] = useState<number | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const load = () => api.exportLog(500).then(setEntries, (e: Error) => setError(e.message));
  // Every file the export wrote: its parts and its data sheet.
  const filesOf = (e: ExportLogEntry) => [...(e.files?.length ? e.files : e.file ? [e.file] : []), ...(e.data_sheet ? [e.data_sheet] : [])];
  const del = (e: ExportLogEntry) => {
    setConfirmDel(null);
    api.deleteExports(filesOf(e)).then((r) => { setNote(`Deleted ${full(r.deleted)} file(s) from the drive's exports folder.`); load(); },
                                      (err: Error) => setError(err.message));
  };
  const formatOf = (name?: string) => (layouts ?? [STANDARD_LAYOUT]).find((l) => l.name === (name ?? "standard"))?.label ?? name ?? "Full records";
  const [error, setError] = useState<string | null>(null);
  const [missing, setMissing] = useState<{ row: number; message: string } | null>(null);
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The log keeps file names only; exports go to the drive's exports folder unless another place was chosen.
  const inExports = (file: string) => {
    if (!drive) return null;
    const sep = drive.includes("\\") ? "\\" : "/";
    return `${drive.replace(/[\\/]+$/, "")}${sep}exports${sep}${file}`;
  };
  const reveal = (i: number, file: string) => {
    const path = inExports(file);
    const gone = "Not in the drive's exports folder: it was moved, deleted or saved somewhere else.";
    setMissing(null);
    if (!path) return setMissing({ row: i, message: gone });
    // INVALID: no such CSV there. Anything else (the file manager could not open) is said as it is.
    api.revealExport(path).catch((err: ApiError) => setMissing({ row: i, message: err.code === "INVALID" ? gone : err.message }));
  };
  const head = <thead><tr><th>Date</th><th>View</th><th>Format</th><th className="num">Rows</th><th>File</th><th><span className="sr-only">Actions</span></th></tr></thead>;
  return (
    <section className="panel">
      <h1>Export history</h1>
      <p className="muted">Every export from this drive, newest first (<code>logs/exports.log</code>). Exported files are not encrypted: delete them once used.</p>
      {error && <p className="error">{error}</p>}
      {note && <p className="notice" role="status">{note}</p>}
      {entries === null ? (
        <table>
          {head}
          <SkelRows cols={6} rows={5} label="Loading export history" />
        </table>
      ) : (
        <table className="log">
          {head}
          <tbody>
            {entries.map((e, i) => (
              <tr key={i}>
                <td className="date-cell">{e.time.replace("T", " ").replace(/Z$/, " UTC")}</td>
                <td className="wrap-cell" title={[e.expr, e.employer_expr].filter(Boolean).join(" | ")}>{e.audience}</td>
                <td>{formatOf(e.layout)}</td>
                <td className="num">{full(e.rows)}</td>
                <td className={`file-cell ${e.on_drive === false ? "gone" : ""}`}>
                  <span className="file-name">{e.file}</span>
                  {e.on_drive === false && <span className="muted small block">Not in the exports folder (deleted, or saved elsewhere)</span>}{e.files && e.files.length > 1 ? <span className="muted"> + {e.files.length - 1} more</span> : null}
                  {missing?.row === i && <span className="error small block" role="alert">{missing.message}</span>}
                </td>
                <td className="row-actions"><div className="acts">
                  {onOpen && <button className="quiet" onClick={() => onOpen(e)} aria-label={`Open the view of the ${e.time} export`}>Open view</button>}
                  {onRerun && <button className="quiet" onClick={() => onRerun(e)} aria-label={`Export the view of the ${e.time} export again`}>Export again</button>}
                  {e.on_drive !== false && e.file?.toLowerCase().endsWith(".csv") && (
                    <button className="quiet" onClick={() => reveal(i, e.file!)} aria-label={`Show ${e.file} in its folder`}>Show in folder</button>
                  )}
                  {e.on_drive && (confirmDel === i ? (
                    <button className="quiet danger-text" onClick={() => del(e)} aria-label={`Confirm: delete ${filesOf(e).length} file(s) of the ${e.time} export`}>Delete {filesOf(e).length > 1 ? `${filesOf(e).length} files` : "file"}?</button>
                  ) : (
                    <button className="quiet" onClick={() => setConfirmDel(i)} aria-label={`Delete the files of the ${e.time} export`}>Delete</button>
                  ))}
                </div></td>
              </tr>
            ))}
            {entries.length === 0 && <tr><td colSpan={6} className="empty">
              <strong>No exports yet.</strong>
              <span>Each export you make from this drive is listed here: when, which view, the format, how many rows and the file name.</span>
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
  "Check the Do Not Call registers before calling or texting anyone on an export.",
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
      <ol className="limits">
        {(info.known_limits?.length ? info.known_limits : FALLBACK_LIMITS).map((l, i) => (
          <li key={l}><span className="idx" aria-hidden="true">{String(i + 1).padStart(2, "0")}</span><span>{l}</span></li>
        ))}
      </ol>
    </section>
  );
}

/** Every keyboard shortcut, opened with ? (or ⌘/Ctrl /) anywhere outside a text box. */
export function ShortcutsSheet({ onClose }: { onClose: () => void }) {
  const ref = useDialog(onClose);
  const mod = isMac ? "⌘" : "Ctrl";
  const groups: [string, [string[], string][]][] = [
    ["Anywhere", [
      [[mod, "K"], "Search traits"],
      [[mod, ","], "Settings"],
      [[mod, "L"], "Lock now"],
      [["?"], "This list"],
    ]],
    ["View builder", [
      [[mod, "S"], "Save the view"],
      [[mod, "E"], "Export the view"],
      [[mod, "Z"], "Undo a change to the rules"],
      [isMac ? [mod, "⇧", "Z"] : [mod, "Y"], "Redo"],
    ]],
    ["Search box", [
      [["↑", "↓"], "Move through the suggestions"],
      [["Enter"], "Add the highlighted one (or search now)"],
      [["⇧", "Enter"], "Add it and keep the list open (or ⇧ click)"],
      [["Esc"], "Close the suggestions"],
      [["←", "→"], "Change the search type (on All · Traits · Places)"],
    ]],
  ];
  return (
    <div className="modal" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="card shortcuts-sheet" ref={ref}>
        <h2>Keyboard shortcuts</h2>
        {groups.map(([title, rows]) => (
          <section key={title}>
            <h3>{title}</h3>
            <dl>
              {rows.map(([k, what]) => (
                <div key={what} className="sc-row">
                  <dt>{k.map((x) => <kbd key={x}>{x}</kbd>)}</dt><dd>{what}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
        <div className="actions"><button className="primary" onClick={onClose}>Done</button></div>
      </div>
    </div>
  );
}
