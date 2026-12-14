import { useEffect, useState } from "react";
import { api, type Info, type LockReason, type SavedAudience } from "./api";
import { full } from "./lib/format";
import { Builder } from "./screens/Builder";
import { ExportDialog, OptOuts } from "./screens/Dialogs";
import { Results } from "./screens/Results";
import { Unlock } from "./screens/Unlock";
import { emptyBuilder, toAudience, useDebounced, useLatest, type BuilderState } from "./state";

const LOCK_TEXT: Record<LockReason, string> = {
  idle: "Locked after 15 minutes without use.",
  drive_removed: "Locked because the drive was removed.",
  user: "Locked.",
};

export default function App() {
  const [info, setInfo] = useState<Info | null>(null);
  const [lockedReason, setLockedReason] = useState<string | undefined>();
  useEffect(() => api.onLocked((r) => {
    setInfo(null);
    setLockedReason(LOCK_TEXT[r]);
  }), []);
  if (!info) return <Unlock lockedReason={lockedReason} onUnlocked={(i) => { setInfo(i); setLockedReason(undefined); }} />;
  return <Main info={info} setInfo={setInfo} />;
}

function Main({ info, setInfo }: { info: Info; setInfo: (i: Info) => void }) {
  const [view, setView] = useState<"build" | "optouts">("build");
  const [builder, setBuilder] = useState<BuilderState>(emptyBuilder());
  const [exporting, setExporting] = useState(false);
  const [saved, setSaved] = useState<SavedAudience[]>([]);
  const [optoutVersion, setOptoutVersion] = useState(0);
  const audience = toAudience(builder);
  const key = JSON.stringify(audience) + optoutVersion;
  const debouncedKey = useDebounced(key, 250);
  const count = useLatest(() => api.count(audience), debouncedKey);

  const loadSaved = () => api.savedList().then(setSaved);
  useEffect(() => {
    loadSaved();
  }, []);

  const save = async () => {
    const name = window.prompt("Name this audience");
    if (name?.trim()) {
      await api.savedPut(name.trim(), audience);
      loadSaved();
    }
  };
  const open = (s: SavedAudience) => {
    const mode = s.entity === "business" ? "business" : s.employer_expr ? "people_at_business" : "person";
    setBuilder({ ...emptyBuilder(mode), rawExpr: s.expr, rawEmployerExpr: s.employer_expr });
    setView("build");
  };

  return (
    <div className="app">
      <aside>
        <h1>Audience Search</h1>
        {info.synthetic && <p className="badge">Synthetic data</p>}
        <nav>
          <button className={view === "build" ? "on" : ""} onClick={() => setView("build")}>Build an audience</button>
          <button className={view === "optouts" ? "on" : ""} onClick={() => setView("optouts")}>Opt-outs</button>
        </nav>
        <h4>Saved audiences</h4>
        <ul className="saved">
          {saved.map((s) => (
            <li key={s.name}>
              <button className="link" onClick={() => open(s)}>{s.name}</button>
              <button className="link muted" aria-label={`Delete ${s.name}`} onClick={() => api.savedDelete(s.name).then(loadSaved)}>×</button>
            </li>
          ))}
          {saved.length === 0 && <li className="muted">None yet</li>}
        </ul>
        <button onClick={save}>Save this audience</button>
        <div className="info muted">
          <div>{full(info.people)} people · {full(info.businesses)} businesses</div>
          <div>Built {info.build_date}{info.low_memory_mode ? " · low-memory mode" : ""}</div>
        </div>
        <button onClick={() => api.lock()}>Lock</button>
      </aside>
      <main>
        {view === "build" ? (
          <>
            <Builder state={builder} setState={setBuilder} count={count} />
            {count.data && !count.error && <Results audience={audience} onExport={() => setExporting(true)} />}
          </>
        ) : (
          <OptOuts onChanged={() => { setOptoutVersion((v) => v + 1); api.info().then(setInfo); }} />
        )}
      </main>
      {exporting && count.data && <ExportDialog audience={audience} count={count.data.count} onClose={() => setExporting(false)} />}
    </div>
  );
}
