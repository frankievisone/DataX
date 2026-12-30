import { AppIcon, Lockup } from "./Mark";
import { CrashGuard } from "./Crash";
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, type Audience, type ColumnLayout, type ExportLogEntry, type Info, type LockReason, type SavedAudience } from "./api";
import { full } from "./lib/format";
import { quote } from "./lib/builder";
import { Builder, BuilderHeader, CountCard, sentence } from "./screens/Builder";
import { DataInfo, ExportDialog, ExportLog, OptOuts, SaveDialog, ShortcutsSheet, ViewDetailsDialog, type ExportPrefill } from "./screens/Dialogs";
import { Compare } from "./screens/Compare";
import { Guide } from "./screens/Guide";
import { Results, ResultsSkeleton } from "./screens/Results";
import { Settings, type Theme } from "./screens/Settings";
import { Unlock } from "./screens/Unlock";
import {
  builderFromSaved, emptyBuilder, modKey, newGroup, toAudience, useDebounced, useLatest, withLabels, type BuilderState,
} from "./state";

const LOCK_TEXT: Record<LockReason, string> = {
  idle: "Locked after 15 minutes without use.",
  drive_removed: "Locked because the drive was removed.",
  user: "Locked. Enter the passphrase to open the drive again.",
};

/** Appearance: follow the computer, or always light or dark. Kept in memory only (nothing
 *  is written to the host), so a new start follows the computer again. */
function useTheme(): [Theme, (t: Theme) => void, boolean] {
  const [theme, setTheme] = useState<Theme>("system");
  const [isDark, setDark] = useState(false);
  useEffect(() => {
    const dark = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;
    const apply = () => {
      const on = theme === "dark" || (theme === "system" && !!dark?.matches);
      document.documentElement.dataset.theme = on ? "dark" : "light";
      setDark(on);
    };
    apply();
    dark?.addEventListener?.("change", apply);
    return () => dark?.removeEventListener?.("change", apply);
  }, [theme]);
  return [theme, setTheme, isDark];
}

export default function App() {
  const [theme, setTheme, isDark] = useTheme();
  const [info, setInfo] = useState<Info | null>(null);
  const [lockedReason, setLockedReason] = useState<string | undefined>();
  useEffect(() => api.onLocked((r) => {
    setInfo(null); // unmounts Main: every result, preview row and revealed contact is dropped
    setLockedReason(LOCK_TEXT[r]);
  }), []);
  if (!info) return <Unlock lockedReason={lockedReason} onUnlocked={(i) => { setInfo(i); setLockedReason(undefined); }} />;
  return <CrashGuard><Main info={info} setInfo={setInfo} theme={theme} setTheme={setTheme} isDark={isDark} /></CrashGuard>;
}

type View = "build" | "compare" | "optouts" | "log" | "info" | "settings";

const icon = (d: ReactNode) => (
  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{d}</svg>
);
type NavId = "build" | "compare" | "optouts" | "log" | "settings";
const ICONS: Record<NavId, ReactNode> = {
  build: icon(<><rect x="4" y="4" width="6.5" height="6.5" rx="1.5" /><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" /><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" /><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" /></>),
  compare: icon(<><circle cx="9" cy="12" r="5.5" /><circle cx="15" cy="12" r="5.5" /></>),
  optouts: icon(<><circle cx="12" cy="12" r="8" /><path d="M6.5 6.5l11 11" /></>),
  log: icon(<><path d="M4 12a8 8 0 1 0 2.4-5.7" /><path d="M4 4v4h4" /><path d="M12 8v4l3 2" /></>),
  settings: icon(<><path d="M4 7h10M18 7h2M4 17h4M12 17h8" /><circle cx="16" cy="7" r="2" /><circle cx="10" cy="17" r="2" /></>),
};
const NAV: { id: NavId; label: string }[] = [
  { id: "build", label: "View builder" },
  { id: "compare", label: "Compare views" },
  { id: "optouts", label: "Opt-outs" },
  { id: "log", label: "Export history" },
  { id: "settings", label: "Settings" },
];
const PAGE_NAME: Record<View, string> = { build: "View builder", compare: "Compare views", optouts: "Opt-outs", log: "Export history", info: "Data info", settings: "Settings" };

/** A file name from the audience description: "Homeowner and Fishing enthusiast" -> short and readable. */
function fileLabel(b: BuilderState): string {
  const s = sentence(b.groups).replace(/^Everyone$/, "everyone").replace(/,? and /g, " and ").replace(/, /g, " ");
  return s.length > 60 ? s.slice(0, 60).replace(/\s+\S*$/, "") : s;
}

function Main({ info, setInfo, theme, setTheme, isDark }: { info: Info; setInfo: (i: Info) => void; theme: Theme; setTheme: (t: Theme) => void; isDark: boolean }) {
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
  // Undo/redo: every change of the builder is a step, except label lookups after opening a
  // view (quiet) and a burst of typing (one step per pause of 600 ms).
  const past = useRef<BuilderState[]>([]);
  const future = useRef<BuilderState[]>([]);
  const prev = useRef(builder);
  const travelling = useRef(false);
  const quiet = useRef(false);
  const lastStep = useRef(0);
  const [, setSteps] = useState(0);
  useEffect(() => {
    const was = prev.current;
    prev.current = builder;
    if (was === builder) return;
    if (travelling.current || quiet.current) {
      travelling.current = quiet.current = false;
      return;
    }
    const now = Date.now();
    if (now - lastStep.current > 600 || !past.current.length) past.current = [...past.current, was].slice(-100);
    lastStep.current = now;
    future.current = [];
    setSteps((n) => n + 1);
  }, [builder]);
  const undo = useCallback(() => {
    const p = past.current;
    if (!p.length) return;
    future.current = [prev.current, ...future.current];
    past.current = p.slice(0, -1);
    travelling.current = true;
    lastStep.current = 0;
    setBuilder(p[p.length - 1]);
  }, []);
  const redo = useCallback(() => {
    const [next, ...rest] = future.current;
    if (!next) return;
    past.current = [...past.current, prev.current];
    future.current = rest;
    travelling.current = true;
    lastStep.current = 0;
    setBuilder(next);
  }, []);
  const history = { undo, redo, canUndo: past.current.length > 0, canRedo: future.current.length > 0 };
  const [exportPreset, setExportPreset] = useState<ExportPrefill | undefined>();
  const [rerun, setRerun] = useState<string | null>(null); // the audience key to export once its count is in
  const [shortcuts, setShortcuts] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [exporting, setExporting] = useState(false);
  // Export of a Compare part: its own audience, count and label instead of the builder's.
  const [exportPart, setExportPart] = useState<{ audience: Audience; count: number; label: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<SavedAudience[]>([]);
  const [details, setDetails] = useState<SavedAudience | null>(null);
  const [current, setCurrent] = useState<string | undefined>();
  // Results columns of an unsaved view: in memory only. A saved view keeps its own on the drive.
  const [looseLayout, setLooseLayout] = useState<ColumnLayout | null>(null);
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
  // First-run guide: on a drive with no saved views and no exports yet. Closing it lasts for the session.
  const [guide, setGuide] = useState(false);
  useEffect(() => {
    Promise.all([api.savedList(), api.exportLog(1)]).then(([s, l]) => {
      setSaved(s);
      if (!s.length && !l.length) setGuide(true);
    }, () => loadSaved());
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /** Open a saved view, or (named: false) a past export's view as a new, unsaved one. */
  const open = async (s: SavedAudience, named = true) => {
    const b = builderFromSaved(s);
    setBuilder(b);
    setCurrent(named ? s.name : undefined);
    setView("build");
    if (!b.advanced) {
      const main = b.mode === "business" ? "business" : "person";
      const [groups, employerGroups] = await Promise.all([withLabels(b.groups, main), withLabels(b.employerGroups, "business")]);
      setBuilder((now) => {
        if (now !== b) return now;
        quiet.current = true; // labels filled in: not a step of its own
        return { ...b, groups, employerGroups };
      });
    }
  };

  const keys = useCallback((e: KeyboardEvent) => {
    const t = e.target as HTMLElement | null;
    const typing = !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
    if (e.key === "?" && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      setShortcuts(true);
      return;
    }
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
    const k = e.key.toLowerCase();
    // Undo/redo of the rules; inside a text box the box's own undo wins.
    if (view === "build" && !typing && (k === "z" || k === "y")) {
      e.preventDefault();
      if (k === "y" || e.shiftKey) redo();
      else undo();
      return;
    }
    if (k === "/") {
      e.preventDefault();
      setShortcuts(true);
    } else if (k === "l") {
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
  }, [view, countOk, count.data, undo, redo]);
  useEffect(() => {
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, [keys]);

  // Export again (from Export history): open the view, then the dialog once its count is in.
  const exportAgain = async (e: ExportLogEntry) => {
    setExportPreset({ layout: e.layout, columns: e.columns, dataSheet: !!e.data_sheet });
    const a = { entity: e.entity, expr: e.expr, employer_expr: e.employer_expr };
    await open({ ...a, name: e.audience, saved_at: e.time }, false); // labels in first: they name the file
    setRerun(JSON.stringify(toAudience(builderFromSaved({ ...a, name: "", saved_at: "" }))));
  };
  useEffect(() => {
    if (!rerun || count.loading || !countOk || JSON.stringify(audience) !== rerun || debouncedKey !== key) return;
    setRerun(null);
    setExporting(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rerun, count.loading, countOk, debouncedKey, key]);

  // Auto-lock warning: ask the core how long is left (asking is not use); in the last
  // 90 seconds show a countdown with "Stay unlocked".
  const [idle, setIdle] = useState<number | null>(null);
  useEffect(() => {
    let left: number | null = null;
    let at = Date.now();
    const ask = () => api.idleLeft().then((s) => { left = s; at = Date.now(); setIdle(s !== null && s <= 90 ? s : null); }, () => {});
    ask();
    const poll = setInterval(ask, 15000);
    const tick = setInterval(() => {
      if (left === null || left > 105) return;
      const now = Math.max(0, Math.round(left - (Date.now() - at) / 1000));
      setIdle(now <= 90 ? now : null);
      if (now === 0) ask();
    }, 1000);
    return () => { clearInterval(poll); clearInterval(tick); };
  }, []);
  const stay = () => api.keepAlive().then(() => setIdle(null), () => {});

  // A renamed or copied view keeps its note, folder and column layout.
  const keepExtras = (name: string, s: SavedAudience) =>
    s.note || s.folder || s.layout ? api.savedMeta(name, s.note ?? null, s.folder ?? null, s.layout ?? null) : Promise.resolve();
  const folders = [...new Set(saved.map((s) => s.folder).filter((f): f is string => !!f))].sort((x, y) => x.localeCompare(y));
  const groups: { folder: string | null; items: SavedAudience[] }[] = [
    { folder: null, items: saved.filter((s) => !s.folder) },
    ...folders.map((f) => ({ folder: f, items: saved.filter((s) => s.folder === f) })),
  ].filter((g) => g.items.length);
  const currentSaved = current ? saved.find((s) => s.name === current) : undefined;
  const layoutNow = currentSaved ? currentSaved.layout ?? null : looseLayout;
  const changeLayout = (l: ColumnLayout) => {
    const empty = !l.columns?.length && !l.pinned?.length && !Object.keys(l.widths ?? {}).length;
    const next = empty ? null : l;
    if (!currentSaved) { setLooseLayout(next); return; }
    const s = currentSaved;
    setSaved((all) => all.map((x) => (x.name === s.name ? { ...x, layout: next } : x)));
    api.savedMeta(s.name, s.note ?? null, s.folder ?? null, next).catch((e: Error) => { setToast(e.message); loadSaved(); });
  };
  const renameSaved = async (s: SavedAudience) => {
    const name = newName.trim();
    setRenaming(null);
    if (!name || name === s.name) return;
    if (saved.some((x) => x.name === name)) { setToast(`A saved view is already called “${name}”`); return; }
    await api.savedPut(name, { entity: s.entity, expr: s.expr, employer_expr: s.employer_expr });
    await keepExtras(name, s);
    await api.savedDelete(s.name);
    if (current === s.name) setCurrent(name);
    await loadSaved();
    setToast(`Renamed to “${name}”`);
  };
  const duplicateSaved = async (s: SavedAudience) => {
    let name = `${s.name} copy`;
    for (let i = 2; saved.some((x) => x.name === name); i++) name = `${s.name} copy ${i}`;
    await api.savedPut(name, { entity: s.entity, expr: s.expr, employer_expr: s.employer_expr });
    await keepExtras(name, s);
    await loadSaved();
    setToast(`Saved a copy as “${name}”`);
  };

  return (
    <div className={`app ${drawer ? "drawer-open" : ""}`}>
      {drawer && <div className="scrim" aria-hidden="true" onClick={() => closeDrawer(true)} />}
      <aside id="side">
        <div className="brand"><Lockup on={isDark ? "dark" : "light"} height={26} /></div>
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
          {groups.map((g) => (
            <Fragment key={g.folder ?? ""}>
            {g.folder && <li className="folder" aria-hidden="true">{g.folder}</li>}
            {g.items.map((s) => (
            <li key={s.name} className={`${current === s.name ? "on" : ""} ${g.folder ? "in-folder" : ""}`}>
              {renaming === s.name ? (
                <form className="rename" onSubmit={(e) => { e.preventDefault(); renameSaved(s); }}>
                  <input autoFocus aria-label={`New name for ${s.name}`} value={newName} maxLength={120}
                         onChange={(e) => setNewName(e.target.value)} onBlur={() => renameSaved(s)}
                         onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setRenaming(null); } }} />
                </form>
              ) : (
              <button className="saved-name" onClick={() => open(s)} aria-current={current === s.name ? "true" : undefined}
                      onDoubleClick={() => { setRenaming(s.name); setNewName(s.name); }}
                      aria-label={g.folder ? `${s.name}, in ${g.folder}` : undefined}
                      title={[s.note, [s.expr, s.employer_expr].filter(Boolean).join(" | ") || "Everyone"].filter(Boolean).join("\n\n")}>
                {s.name}{s.note && <span className="note-dot" aria-hidden="true" />}
              </button>
              )}
              {renaming !== s.name && confirmDel !== s.name && (
                <>
                  <button className="del" aria-label={`Rename ${s.name}`} title="Rename" onClick={() => { setRenaming(s.name); setNewName(s.name); }}>
                    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 20h4L19 9l-4-4L4 16z" /></svg>
                  </button>
                  <button className="del" aria-label={`Folder and note of ${s.name}`} title="Folder and note" onClick={() => setDetails(s)}>
                    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>
                  </button>
                  <button className="del" aria-label={`Duplicate ${s.name}`} title="Duplicate" onClick={() => duplicateSaved(s)}>
                    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3" /></svg>
                  </button>
                </>
              )}
              {renaming === s.name ? null : confirmDel === s.name ? (
                <button className="link danger" onClick={() => { setConfirmDel(null); api.savedDelete(s.name).then(loadSaved); }}>Delete?</button>
              ) : (
                <button className="del" aria-label={`Delete ${s.name}`} onClick={() => setConfirmDel(s.name)}>×</button>
              )}
            </li>
            ))}
            </Fragment>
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
          <button className="icon-btn theme-btn" onClick={() => setTheme(isDark ? "light" : "dark")}
                  aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"} title={isDark ? "Light mode" : "Dark mode"}>
            {isDark ? (
              <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><circle cx="12" cy="12" r="4" /><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" /></svg>
            ) : (
              <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" /></svg>
            )}
          </button>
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
            {guide && <Guide onClose={() => setGuide(false)} />}
            <BuilderHeader state={builder} setState={setBuilder} employers={info.employment_links !== 0} />
            <div className="workspace">
              <Builder state={builder} setState={(b) => setBuilder(b)} history={history} version={optoutVersion}
                       count={countOk && !count.loading && debouncedKey === key ? count.data!.count : undefined} />
              <CountCard state={builder} count={count} info={info} onSave={() => setSaving(true)} onExport={() => setExporting(true)} />
            </div>
            {countOk && <Results audience={audience} label={current ?? fileLabel(builder)} onAddTrait={addTrait} labels={labels}
                                 layout={layoutNow} onLayout={changeLayout}
                                 rules={builder.advanced ? null : builder.groups.filter((g) => g.traits.length).length} />}
            {!count.data && !count.error && <ResultsSkeleton />}
          </>
        )}
        {view === "optouts" && <OptOuts onChanged={() => { setOptoutVersion((v) => v + 1); api.info().then(setInfo); }} />}
        {view === "compare" && <Compare saved={saved} current={{ name: "Current view", audience }}
                                       onOpen={(name, a) => open({ ...a, name, saved_at: "" }, false)}
                                       onExport={(label, a, n) => setExportPart({ audience: a, count: n, label })} />}
        {view === "log" && <ExportLog layouts={info.export_layouts} drive={info.drive} onRerun={exportAgain}
                                      onOpen={(e) => open({ name: e.audience, saved_at: e.time, entity: e.entity, expr: e.expr, employer_expr: e.employer_expr }, false)} />}
        {view === "info" && <DataInfo info={info} />}
        {view === "settings" && <Settings info={info} theme={theme} setTheme={setTheme} onShortcuts={() => setShortcuts(true)}
                                                  onGuide={() => { setGuide(true); setView("build"); }} />}
        </div>
      </main>
      {idle !== null && (
        <div className="idle-warning" role="alertdialog" aria-labelledby="idle-title" aria-describedby="idle-text">
          <p id="idle-title"><strong>Locking soon</strong></p>
          <p id="idle-text">No activity for a while: the drive locks in <span className="mono">{idle}</span> s and clears everything on screen.</p>
          <button className="primary" autoFocus onClick={stay}>Stay unlocked</button>
          <button onClick={() => api.lock()}>Lock now</button>
        </div>
      )}
      {shortcuts && <ShortcutsSheet onClose={() => setShortcuts(false)} />}
      <div className="toast" role="status" aria-live="polite">{toast && <span>{toast}</span>}</div>
      {exporting && count.data && (
        <ExportDialog audience={audience} count={count.data.count} defaultLabel={current ?? fileLabel(builder)} layouts={info.export_layouts} kinds={info.contact_kinds}
                      preset={exportPreset} onClose={() => { setExporting(false); setExportPreset(undefined); }} />
      )}
      {exportPart && (
        <ExportDialog audience={exportPart.audience} count={exportPart.count} defaultLabel={exportPart.label} layouts={info.export_layouts}
                      kinds={info.contact_kinds} onClose={() => setExportPart(null)} />
      )}
      {details && (
        <ViewDetailsDialog view={details} folders={folders} onClose={() => setDetails(null)}
                           onSave={async (note, folder) => { await api.savedMeta(details.name, note, folder, details.layout ?? null); await loadSaved(); setToast(`Saved details of “${details.name}”`); }} />
      )}
      {saving && (
        <SaveDialog existing={saved.map((s) => s.name)} initial={current} onClose={() => setSaving(false)}
                    onSave={async (name) => {
                      await api.savedPut(name, audience);
                      // A new view takes the columns set up while it was unsaved.
                      const ex = saved.find((s) => s.name === name);
                      if (!currentSaved && looseLayout && !ex?.layout) await api.savedMeta(name, ex?.note ?? null, ex?.folder ?? null, looseLayout);
                      setCurrent(name); await loadSaved(); setToast(`Saved “${name}”`);
                    }} />
      )}
    </div>
  );
}
