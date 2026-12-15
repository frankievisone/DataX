import { AppIcon, Lockup } from "./Mark";
import { CrashGuard } from "./Crash";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, type Info, type LockReason, type SavedAudience } from "./api";
import { full } from "./lib/format";
import { quote } from "./lib/builder";
import { Builder, BuilderHeader, CountCard, sentence } from "./screens/Builder";
import { DataInfo, ExportDialog, ExportLog, OptOuts, SaveDialog } from "./screens/Dialogs";
import { Results, ResultsSkeleton } from "./screens/Results";
import { Settings } from "./screens/Settings";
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

type View = "build" | "optouts" | "log" | "info" | "settings";

const icon = (d: ReactNode) => (
  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{d}</svg>
);
type NavId = "build" | "optouts" | "log" | "settings";
const ICONS: Record<NavId, ReactNode> = {
  build: icon(<><rect x="4" y="4" width="6.5" height="6.5" rx="1.5" /><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" /><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" /><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" /></>),
  optouts: icon(<><circle cx="12" cy="12" r="8" /><path d="M6.5 6.5l11 11" /></>),
  log: icon(<><path d="M4 12a8 8 0 1 0 2.4-5.7" /><path d="M4 4v4h4" /><path d="M12 8v4l3 2" /></>),
  settings: icon(<><path d="M4 7h10M18 7h2M4 17h4M12 17h8" /><circle cx="16" cy="7" r="2" /><circle cx="10" cy="17" r="2" /></>),
};
const NAV: { id: NavId; label: string }[] = [
  { id: "build", label: "View builder" },
  { id: "optouts", label: "Opt-outs" },
  { id: "log", label: "Export history" },
  { id: "settings", label: "Settings" },
];
const PAGE_NAME: Record<View, string> = { build: "View builder", optouts: "Opt-outs", log: "Export history", info: "Data info", settings: "Settings" };

/** A file name from the audience description: "Homeowner and Fishing enthusiast" -> short and readable. */
function fileLabel(b: BuilderState): string {
  const s = sentence(b.groups).replace(/^Everyone$/, "everyone").replace(/,? and /g, " and ").replace(/, /g, " ");
  return s.length > 60 ? s.slice(0, 60).replace(/\s+\S*$/, "") : s;
}

function Main({ info, setInfo }: { info: Info; setInfo: (i: Info) => void }) {
  const [view, setViewRaw] = useState<View>("build");
  // Narrow windows (tablet, phone): the rail is a drawer opened from the top bar.
  const [drawer, setDrawer] = useState(false);
  const menuBtn = useRef<HTMLButtonElement>(null);
  const closeDrawer = useCallback((refocus = false) => {
    setDrawer(false);
    if (refocus) menuBtn.current?.focus();
  }, []);
  const setView = useCallback((v: View) => { setViewRaw(v); setDrawer(false); }, []);
  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") closeDrawer(true); };
    window.addEventListener("keydown", onKey);
    document.querySelector<HTMLElement>("#side nav button")?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [drawer, closeDrawer]);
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
  // Trait code -> label and rule number (as the rule rows number them) for the Matches column.
  const labels = Object.fromEntries(builder.groups.filter((g) => g.traits.length)
    .flatMap((g, i) => g.traits.map((t) => [t.code, { label: t.label, rule: i + 1 }] as const)));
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

  /** Open a saved view, or (named: false) a past export's view as a new, unsaved one. */
  const open = async (s: SavedAudience, named = true) => {
    const b = builderFromSaved(s);
    setBuilder(b);
    setCurrent(named ? s.name : undefined);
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
    } else if (k === ",") {
      e.preventDefault();
      setView("settings");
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
    <div className={`app ${drawer ? "drawer-open" : ""}`}>
      {drawer && <div className="scrim" aria-hidden="true" onClick={() => closeDrawer(true)} />}
      <aside id="side">
        <div className="brand"><Lockup on="light" height={26} /></div>
        <p className="side-head">Workspace</p>
        <nav aria-label="Main">
          {NAV.map((v) => (
            <button key={v.id} className={view === v.id ? "on" : ""} aria-current={view === v.id ? "page" : undefined}
                    onClick={() => setView(v.id)}>{ICONS[v.id]}{v.label}</button>
          ))}
        </nav>
        <div className="side-head saved-head">
          <span id="saved-views">Saved views</span>
          <button className="new-aud" aria-label="New view" title="New view"
                  onClick={() => { setBuilder(emptyBuilder(builder.mode)); setCurrent(undefined); setView("build"); }}>
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>
          </button>
        </div>
        <ul className="saved" aria-labelledby="saved-views">
          {saved.map((s) => (
            <li key={s.name} className={current === s.name ? "on" : ""}>
              <button className="saved-name" onClick={() => open(s)} aria-current={current === s.name ? "true" : undefined}
                      title={[s.expr, s.employer_expr].filter(Boolean).join(" | ") || "Everyone"}>{s.name}</button>
              {confirmDel === s.name ? (
                <button className="link danger" onClick={() => { setConfirmDel(null); api.savedDelete(s.name).then(loadSaved); }}>Delete?</button>
              ) : (
                <button className="del" aria-label={`Delete ${s.name}`} onClick={() => setConfirmDel(s.name)}>×</button>
              )}
            </li>
          ))}
          {saved.length === 0 && <li className="none">No saved views yet.<span className="none-hint">Press <kbd>{modKey.replace("+", "")} S</kbd> to save the current view.</span></li>}
        </ul>
        <div className="spacer" />
        <button className={`dataset ${view === "info" ? "on" : ""}`} aria-current={view === "info" ? "page" : undefined}
                onClick={() => setView("info")}>
          <strong><span className="dot" aria-hidden="true" />Local dataset</strong>
          <span className="figure"><span>People</span><b>{full(info.people)}</b></span>
          <span className="figure"><span>Businesses</span><b>{full(info.businesses)}</b></span>
          <span className="built">Build · {info.build_date}{info.low_memory_mode ? " · low-memory mode" : ""}</span>
          <span className="sr-only"> · Data info</span>
        </button>
        <button className="lock" onClick={() => api.lock()}>
          <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg>
          <span>Lock</span>
          <span className="keys" aria-hidden="true"><kbd>{modKey.replace("+", "")} L</kbd></span>
        </button>
      </aside>
      <main>
        <div className="topbar">
          <button ref={menuBtn} className="icon-btn menu-btn" aria-label="Menu" aria-controls="side" aria-expanded={drawer}
                  onClick={() => setDrawer((d) => !d)}>
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M4 7h16M4 12h16M4 17h10" /></svg>
          </button>
          <span className="top-mark"><AppIcon size={26} /></span>
          <nav className="crumbs" aria-label="Breadcrumb">
            <span className="crumb-root">Workspace</span><span className="crumb-root" aria-hidden="true">/</span><span aria-current="page">{PAGE_NAME[view]}</span>
          </nav>
          <span className="spacer" />
          {info.synthetic && <span className="pill"><span className="dot" aria-hidden="true" /><span className="pill-long">Synthetic data</span><span className="pill-short" aria-hidden="true">Synthetic</span></span>}
        </div>
        <div className="page" key={view}>
        {!warningsSeen && (info.warnings ?? []).length > 0 && (
          <div className="notice drive-warning" role="alert">
            {(info.warnings ?? []).map((w) => <p key={w}>{w}</p>)}
            <button onClick={() => setWarningsSeen(true)}>OK</button>
          </div>
        )}
        {view === "build" && (
          <>
            <BuilderHeader state={builder} setState={setBuilder} employers={info.employment_links !== 0} />
            <div className="workspace">
              <Builder state={builder} setState={(b) => setBuilder(b)} />
              <CountCard state={builder} count={count} info={info} onSave={() => setSaving(true)} onExport={() => setExporting(true)} />
            </div>
            {countOk && <Results audience={audience} label={current ?? fileLabel(builder)} onAddTrait={addTrait} labels={labels}
                                 rules={builder.advanced ? null : builder.groups.filter((g) => g.traits.length).length} />}
            {!count.data && !count.error && <ResultsSkeleton />}
          </>
        )}
        {view === "optouts" && <OptOuts onChanged={() => { setOptoutVersion((v) => v + 1); api.info().then(setInfo); }} />}
        {view === "log" && <ExportLog layouts={info.export_layouts} drive={info.drive}
                                      onOpen={(e) => open({ name: e.audience, saved_at: e.time, entity: e.entity, expr: e.expr, employer_expr: e.employer_expr }, false)} />}
        {view === "info" && <DataInfo info={info} />}
        {view === "settings" && <Settings info={info} />}
        </div>
      </main>
      <div className="toast" role="status" aria-live="polite">{toast && <span>{toast}</span>}</div>
      {exporting && count.data && (
        <ExportDialog audience={audience} count={count.data.count} defaultLabel={current ?? fileLabel(builder)} layouts={info.export_layouts} kinds={info.contact_kinds} onClose={() => setExporting(false)} />
      )}
      {saving && (
        <SaveDialog existing={saved.map((s) => s.name)} initial={current} onClose={() => setSaving(false)}
                    onSave={async (name) => { await api.savedPut(name, audience); setCurrent(name); await loadSaved(); setToast(`Saved “${name}”`); }} />
      )}
    </div>
  );
}
