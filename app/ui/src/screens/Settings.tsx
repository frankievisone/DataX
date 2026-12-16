import { useId, useState, type FormEvent, type ReactNode } from "react";
import { api, type ApiError, type Info } from "../api";
import { full } from "../lib/format";
import { modKey } from "../state";
import { TileLoader } from "../Loading";

/** Same rule as the core (crypto.MIN_PASSPHRASE): at least this many characters. */
export const MIN_PASSPHRASE = 12;

/** A rough read of a passphrase, for the meter only; the core decides what is accepted. */
export function strength(p: string): { score: 0 | 1 | 2 | 3 | 4; label: string } {
  const len = [...p].length;
  if (!len) return { score: 0, label: "" };
  const words = p.trim().split(/[\s\-_.]+/).filter((w) => w.length >= 3).length;
  const kinds = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9\s]/].filter((r) => r.test(p)).length;
  let score: 0 | 1 | 2 | 3 | 4 = len < MIN_PASSPHRASE ? 1 : 2;
  if (len >= MIN_PASSPHRASE && (words >= 4 || (len >= 16 && kinds >= 3))) score = 3;
  if (len >= 24 && (words >= 5 || kinds >= 3)) score = 4;
  return { score, label: ["", "Too short", "Fair", "Strong", "Very strong"][score] };
}

const Eye = ({ open }: { open: boolean }) => (
  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" />
    {!open && <path d="M4 4l16 16" />}
  </svg>
);

function Card({ id, title, sub, icon, children }: { id: string; title: string; sub: string; icon: ReactNode; children: ReactNode }) {
  return (
    <section className="set-card" aria-labelledby={id}>
      <header className="set-head">
        <span className="set-icon" aria-hidden="true">{icon}</span>
        <div><h2 id={id}>{title}</h2><p className="sub">{sub}</p></div>
      </header>
      {children}
    </section>
  );
}

const ico = (d: ReactNode) => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{d}</svg>
);

function Passphrase() {
  const ids = useId();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ field: "current" | "next" | null; text: string } | null>(null);
  const [done, setDone] = useState(false);
  const s = strength(next);
  const checks = [
    { ok: [...next].length >= MIN_PASSPHRASE, text: `At least ${MIN_PASSPHRASE} characters` },
    { ok: !!next && next !== current, text: "Different from the current one" },
    { ok: !!next && next === again, text: "Both new entries match" },
  ];
  const ready = !!current && checks.every((c) => c.ok) && !busy;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      await api.changePassphrase(current, next);
      setDone(true);
      setCurrent(""); setNext(""); setAgain(""); setShow(false);
    } catch (err) {
      const code = (err as ApiError).code;
      setError({ field: code === "WRONG_PASSPHRASE" ? "current" : code === "INVALID" ? "next" : null, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const type = show ? "text" : "password";
  const field = (key: "current" | "next" | "again", label: string, value: string, set: (v: string) => void, extra?: ReactNode) => {
    const errFor = (key === "current" && error?.field === "current") || (key === "next" && error?.field === "next");
    return (
      <div className="pw-field">
        <label htmlFor={`${ids}-${key}-in`}>{label}</label>
        <input id={`${ids}-${key}-in`} type={type} value={value} autoComplete={key === "current" ? "current-password" : "new-password"}
               spellCheck={false} autoCapitalize="off" disabled={busy}
               aria-invalid={errFor || undefined} aria-describedby={errFor ? `${ids}-err` : extra ? `${ids}-${key}` : undefined}
               onChange={(e) => { set(e.target.value); setDone(false); if (errFor) setError(null); }} />
        {extra && <div id={`${ids}-${key}`}>{extra}</div>}
      </div>
    );
  };

  return (
    <Card id={`${ids}-h`} title="Passphrase" sub="The passphrase that unlocks this drive."
          icon={ico(<><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /><path d="M12 15v2" /></>)}>
      <form className="pw-form" onSubmit={submit} noValidate>
        {field("current", "Current passphrase", current, setCurrent)}
        {field("next", "New passphrase", next, setNext, (
          <span className={`meter s${s.score}`} aria-live="polite">
            <span className="bars" aria-hidden="true"><i /><i /><i /><i /></span>
            <span className="meter-text">{s.label || "Five or more random words are easiest to remember"}</span>
          </span>
        ))}
        {field("again", "New passphrase again", again, setAgain)}
        <ul className="pw-checks" aria-label="Requirements">
          {checks.map((c) => (
            <li key={c.text} className={c.ok ? "ok" : ""}>
              <span className="tick" aria-hidden="true">{c.ok ? "✓" : ""}</span>{c.text}<span className="sr-only">{c.ok ? ": done" : ": not yet"}</span>
            </li>
          ))}
        </ul>
        <div className="pw-actions">
          <button type="button" className="ghost" onClick={() => setShow((v) => !v)} aria-pressed={show}>
            <Eye open={!show} />{show ? "Hide" : "Show"} passphrases
          </button>
          <span className="spacer" />
          <button className="primary" type="submit" disabled={!ready} aria-busy={busy}>
            {busy ? <><TileLoader size={14} />Changing…</> : "Change passphrase"}
          </button>
        </div>
        {error && <p className="error small" id={`${ids}-err`} role="alert">{error.text}</p>}
        {done && (
          <div className="pw-done" role="status">
            <TileLoader size={20} done />
            <div>
              <b>Passphrase changed.</b> Use the new one from now on; this session stays open.
              <p className="muted small">Backups made before now still open with the old passphrase. To bring a backup up to date, copy <code>data/keyinfo.json</code> and <code>MANIFEST.sha256</code> from this drive onto it.</p>
            </div>
          </div>
        )}
      </form>
      <p className="set-note">
        <b>How this works.</b> The data on the drive is not re-encrypted. Its key is stored on the drive locked
        with the new passphrase, so the change takes a second. If you think the old passphrase was seen by someone
        who also had a copy of the drive, change it here and then rebuild the drive from the delivery: the rebuilt drive gets a whole new key.
      </p>
    </Card>
  );
}

const SHORTCUTS: [string, string][] = [
  ["K", "Search traits"],
  ["S", "Save the view"],
  ["E", "Export the view"],
  [",", "Settings"],
  ["L", "Lock now"],
];

export type Theme = "system" | "light" | "dark";
const THEMES: { id: Theme; label: string }[] = [{ id: "system", label: "Match computer" }, { id: "light", label: "Light" }, { id: "dark", label: "Dark" }];

export function Settings({ info, theme = "system", setTheme, onShortcuts, onGuide }: {
  info: Info; theme?: Theme; setTheme?: (t: Theme) => void; onShortcuts?: () => void; onGuide?: () => void;
}) {
  const ids = useId();
  const about: [string, ReactNode][] = [
    ["App", <>DataX {info.app_version ? <code>{info.app_version}</code> : null}</>],
    ["Drive", info.drive ? <code className="path">{info.drive}</code> : "—"],
    ["Data built", info.build_date],
    ["Records", `${full(info.people)} people · ${full(info.businesses)} businesses`],
    ["Memory mode", info.low_memory_mode ? "Low-memory (under 30 GB of RAM)" : "Normal"],
    ["Online features", "None: no updates, error reports or usage tracking"],
  ];
  return (
    <div className="settings">
      <header className="page-head">
        <h1>Settings</h1>
        <p className="sub">Security and session for this drive, and what's running.</p>
      </header>
      <div className="set-grid">
        <Passphrase />
        <div className="set-col">
          <Card id={`${ids}-s`} title="Session" sub="DataX locks itself and forgets everything on screen."
                icon={ico(<><circle cx="12" cy="12" r="8" /><path d="M12 8v4l2.5 1.5" /></>)}>
            <ul className="set-list">
              <li><span>Locks after</span><b>15 minutes without use</b></li>
              <li><span>Also locks when</span><b>the drive is removed</b></li>
            </ul>
            <div className="shortcuts" aria-label="Keyboard shortcuts" role="group">
              {SHORTCUTS.map(([k, what]) => (
                <span key={k} className="sc"><kbd>{modKey.replace("+", "")}</kbd><kbd>{k}</kbd><span>{what}</span></span>
              ))}
            </div>
            {onShortcuts && <button className="link all-shortcuts" onClick={onShortcuts}>All keyboard shortcuts (?)</button>}
            {onGuide && <button className="link all-shortcuts" onClick={onGuide}>Show the getting-started guide</button>}
            <button className="lock-now" onClick={() => api.lock()}>
              <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg>
              Lock now
            </button>
          </Card>
          {setTheme && (
            <Card id={`${ids}-t`} title="Appearance" sub="Light, dark, or the same as the computer. Not saved: each start follows the computer."
                  icon={ico(<><circle cx="12" cy="12" r="4" /><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M5.6 18.4L7 17M17 7l1.4-1.4" /></>)}>
              <div className="tabs small theme-pick" role="radiogroup" aria-label="Appearance">
                {THEMES.map((t) => (
                  <button key={t.id} role="radio" aria-checked={theme === t.id} className={theme === t.id ? "on" : ""}
                          onClick={() => setTheme(t.id)}>{t.label}</button>
                ))}
              </div>
            </Card>
          )}
          <Card id={`${ids}-a`} title="About" sub="This copy of DataX and the drive it opened."
                icon={ico(<><circle cx="12" cy="12" r="8.5" /><path d="M12 11v5" /><path d="M12 7.5h.01" /></>)}>
            <table className="kv compact"><tbody>{about.map(([k, v]) => <tr key={k}><th>{k}</th><td>{v}</td></tr>)}</tbody></table>
          </Card>
        </div>
      </div>
    </div>
  );
}
