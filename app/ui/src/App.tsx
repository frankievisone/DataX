import { Mark } from "./Mark";
import { CrashGuard } from "./Crash";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, type Info, type LockReason, type SavedAudience } from "./api";
import { full } from "./lib/format";
import { quote } from "./lib/builder";
import { Builder, BuilderHeader, CountCard, sentence } from "./screens/Builder";
import { DataInfo, ExportDialog, ExportLog, OptOuts, SaveDialog } from "./screens/Dialogs";
import { Results } from "./screens/Results";
import { Unlock } from "./screens/Unlock";
import {
  builderFromSaved, emptyBuilder, modKey, newGroup, toAudience, useDebounced, useLatest, withLabels, type BuilderState,
} from "./state";

const LOCK_TEXT: Record<LockReason, string> = {
  idle: "Locked after 15 minutes without use.",
  drive_removed: "Locked because the drive was removed.",
  user: "Locked. Enter the passphrase to open the drive again.",
};

export default function App() {
  const [info, setInfo] = useState<Info | null>(null);
  const [lockedReason, setLockedReason] = useState<string | undefined>();
  useEffect(() => api.onLocked((r) => {
    setInfo(null); // unmounts Main: every result, preview row and revealed contact is dropped
    setLockedReason(LOCK_TEXT[r]);
  }), []);
  if (!info) return <Unlock lockedReason={lockedReason} onUnlocked={(i) => { setInfo(i); setLockedReason(undefined); }} />;
  return <CrashGuard><Main info={info} setInfo={setInfo} /></CrashGuard>;
}

type View = "build" | "optouts" | "log" | "info";

const ICONS: Record<"build" | "optouts" | "log", ReactNode> = {
  build: <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="9" cy="8" r="3.5" /><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6" /><path d="M17 11v6M14 14h6" /></svg>,
  optouts: <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="12" cy="12" r="8" /><path d="M6.5 6.5l11 11" /></svg>,
  log: <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 4v11M7 10l5 5 5-5" /><path d="M5 20h14" /></svg>,
};
const NAV: { id: "build" | "optouts" | "log"; label: string }[] = [
  { id: "build", label: "Build an audience" },
  { id: "optouts", label: "Opt-outs" },
  { id: "log", label: "Export history" },
];

/** A file name from the audience description: "Homeowner and Fishing enthusiast" -> short and readable. */
function fileLabel(b: BuilderState): string {
  const s = sentence(b.groups).replace(/^Everyone$/, "everyone").replace(/,? and /g, " and ").replace(/, /g, " ");
  return s.length > 60 ? s.slice(0, 60).replace(/\s+\S*$/, "") : s;
}

function Main({ info, setInfo }: { info: Info; setInfo: (i: Info) => void }) {
  const [view, setView] = useState<View>("build");
  const [builder, setBuilder] = useState<BuilderState>(emptyBuilder());
  const [exporting, setExporting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<SavedAudience[]>([]);
  const [current, setCurrent] = useState<string | undefined>();
  // Native confirm() boxes don't work in every web view, so deleting takes a second click.
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const [optoutVersion, setOptoutVersion] = useState(0);
  const [warningsSeen, setWarningsSeen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3000);
    return () => clearTimeout(t);
  }, [toast]);
  const audience = toAudience(builder);
  const key = JSON.stringify(audience) + optoutVersion;
  const debouncedKey = useDebounced(key, 250);
  const count = useLatest(() => api.count(audience), debouncedKey);
  const countOk = !!count.data && !count.error;

  const loadSaved = () => api.savedList().then(setSaved);

  // "+ Add" on an Insight standout: AND the trait into the audience (its own rule row).
  const addTrait = (code: string, label: string) => setBuilder((b) => {
    if (b.advanced) return { ...b, rawExpr: b.rawExpr.trim() ? `(${b.rawExpr.trim()}) AND ${quote(code)}` : quote(code) };
    if (b.groups.some((g) => g.traits.some((t) => t.code === code) && !g.exclude)) return b;
    const empty = b.groups.findIndex((g) => !g.exclude && !g.location && g.traits.length === 0);
    const groups = empty >= 0
      ? b.groups.map((g, i) => (i === empty ? { ...g, traits: [{ code, label }] } : g))
      : [...b.groups, { ...newGroup(), traits: [{ code, label }] }];
    return { ...b, groups };
  });
  useEffect(() => {
    loadSaved();
  }, []);

  const open = async (s: SavedAudience) => {
    const b = builderFromSaved(s);
    setBuilder(b);
    setCurrent(s.name);
    setView("build");
    if (!b.advanced) {
      const main = b.mode === "business" ? "business" : "person";
      const [groups, employerGroups] = await Promise.all([withLabels(b.groups, main), withLabels(b.employerGroups, "business")]);
      setBuilder((now) => (now === b ? { ...b, groups, employerGroups } : now));
    }
  };

  const shortcuts = useCallback((e: KeyboardEvent) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === "l") {
      e.preventDefault();
      api.lock();
    } else if (k === "k") {
      e.preventDefault();
      setView("build");
      setTimeout(() => document.getElementById("trait-search")?.focus(), 0);
    } else if (k === "s" && view === "build") {
      e.preventDefault();
      setSaving(true);
    } else if (k === "e" && view === "build" && countOk && count.data!.count > 0) {
      e.preventDefault();
      setExporting(true);
    }
  }, [view, countOk, count.data]);
  useEffect(() => {
    window.addEventListener("keydown", shortcuts);
    return () => window.removeEventListener("keydown", shortcuts);
  }, [shortcuts]);

  return (
    <div className="app">
      <aside>
        <div className="brand">
          <span className="mark"><Mark /></span>
          <span>Audience Search</span>
        </div>
        <nav aria-label="Main">
          {NAV.map((v) => (
            <button key={v.id} className={view === v.id ? "on" : ""} aria-current={view === v.id ? "page" : undefined}
                    onClick={() => setView(v.id)}>{ICONS[v.id]}{v.label}</button>
          ))}
        </nav>
        <div className="side-head">Saved audiences</div>
        <ul className="saved">
          {saved.map((s) => (
            <li key={s.name} className={current === s.name ? "on" : ""}>
              <button className="saved-name" onClick={() => open(s)} title={[s.expr, s.employer_expr].filter(Boolean).join(" | ") || "Everyone"}>{s.name}</button>
              {confirmDel === s.name ? (
                <button className="link danger" onClick={() => { setConfirmDel(null); api.savedDelete(s.name).then(loadSaved); }}>Delete?</button>
              ) : (
                <button className="del" aria-label={`Delete ${s.name}`} onClick={() => setConfirmDel(s.name)}>×</button>
              )}
            </li>
          ))}
          {saved.length === 0 && <li className="none">None yet. Save an audience to reopen it here.</li>}
        </ul>
        <button className="new-aud" onClick={() => { setBuilder(emptyBuilder(builder.mode)); setCurrent(undefined); setView("build"); }}>New audience</button>
        <div className="spacer" />
        <button className={`dataset ${view === "info" ? "on" : ""}`} title="Data info" onClick={() => setView("info")}>
          <strong>Dataset</strong>
          <span className="figure"><span>People</span><b>{full(info.people)}</b></span>
          <span className="figure"><span>Businesses</span><b>{full(info.businesses)}</b></span>
          <span className="built">Built {info.build_date}{info.low_memory_mode ? " · low-memory mode" : ""}</span>
        </button>
        <dl className="keys" aria-label="Keyboard shortcuts">
          {[["K", "Search"], ["E", "Export"], ["L", "Lock"]].map(([k, what]) => (
            <div key={k}><dt>{what}</dt><dd><kbd>{modKey.replace("+", "")}</kbd><kbd>{k}</kbd></dd></div>
          ))}
        </dl>
        <button className="lock" onClick={() => api.lock()} title={`${modKey}L`}>Lock</button>
      </aside>
      <main>
        {!warningsSeen && (info.warnings ?? []).length > 0 && (
          <div className="notice drive-warning" role="alert">
            {(info.warnings ?? []).map((w) => <p key={w}>{w}</p>)}
            <button onClick={() => setWarningsSeen(true)}>OK</button>
          </div>
        )}
        {view === "build" && (
          <>
            <BuilderHeader state={builder} setState={setBuilder} synthetic={info.synthetic}
                           employers={info.employment_links !== 0} />
            <CountCard state={builder} count={count} info={info} onSave={() => setSaving(true)} onExport={() => setExporting(true)} />
            <Builder state={builder} setState={(b) => setBuilder(b)} />
            {countOk && <Results audience={audience} label={current ?? fileLabel(builder)} onAddTrait={addTrait} />}
          </>
        )}
        {view === "optouts" && <OptOuts onChanged={() => { setOptoutVersion((v) => v + 1); api.info().then(setInfo); }} />}
        {view === "log" && <ExportLog layouts={info.export_layouts} />}
        {view === "info" && <DataInfo info={info} />}
      </main>
      <div className="toast" role="status" aria-live="polite">{toast && <span>{toast}</span>}</div>
      {exporting && count.data && (
        <ExportDialog audience={audience} count={count.data.count} defaultLabel={current ?? fileLabel(builder)} layouts={info.export_layouts} kinds={info.contact_kinds} onClose={() => setExporting(false)} />
      )}
      {saving && (
        <SaveDialog existing={saved.map((s) => s.name)} onClose={() => setSaving(false)}
                    onSave={async (name) => { await api.savedPut(name, audience); setCurrent(name); await loadSaved(); setToast(`Saved “${name}”`); }} />
      )}
    </div>
  );
}
