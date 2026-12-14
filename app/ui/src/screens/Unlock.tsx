import { useEffect, useState } from "react";
import { api, ApiError, isTauri, type Info } from "../api";

export function Unlock({ onUnlocked, lockedReason }: { onUnlocked: (info: Info) => void; lockedReason?: string }) {
  const [drives, setDrives] = useState<{ path: string; label: string }[] | null>(null);
  const [drive, setDrive] = useState("");
  const [pass, setPass] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [show, setShow] = useState(false);
  const [caps, setCaps] = useState(false);

  const scan = () =>
    api.findDrives().then((d) => {
      setDrives(d);
      if (d.length) setDrive(d[0].path);
    });
  useEffect(() => {
    scan();
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const info = await api.unlock(drive, pass);
      setPass(""); // never keep the passphrase around
      onUnlocked(info);
    } catch (err) {
      setPass("");
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="unlock">
      <form className="card" onSubmit={submit}>
        <h1>
          <span className="mark" aria-hidden="true">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
          </span>
          Audience Search
        </h1>
        {lockedReason && <p className="notice">{lockedReason}</p>}
        {drives === null ? (
          <p>Looking for the drive…</p>
        ) : drives.length === 0 ? (
          <p>
            Plug in the AUDIENCE drive. <button type="button" onClick={scan}>Retry</button>
          </p>
        ) : (
          <label>
            Drive
            <select value={drive} onChange={(e) => setDrive(e.target.value)}>
              {drives.map((d) => (
                <option key={d.path} value={d.path}>{d.label}</option>
              ))}
            </select>
          </label>
        )}
        <label htmlFor="passphrase">Passphrase</label>
        <div className="pass">
          <input id="passphrase" type={show ? "text" : "password"} autoFocus value={pass}
                 onChange={(e) => setPass(e.target.value)} autoComplete="off" spellCheck={false}
                 aria-describedby={caps ? "caps" : undefined}
                 onKeyUp={(e) => setCaps(e.getModifierState?.("CapsLock") ?? false)}
                 onKeyDown={(e) => setCaps(e.getModifierState?.("CapsLock") ?? false)} />
          <button type="button" className="link" onClick={() => setShow((v) => !v)}
                  aria-pressed={show}>{show ? "Hide" : "Show"}</button>
        </div>
        {caps && <p id="caps" className="hint">Caps Lock is on.</p>}
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" disabled={busy || !drive || !pass}>{busy ? "Unlocking…" : "Unlock"}</button>
        {busy && <p className="muted" role="status">Checking the passphrase and opening the data. This takes a few seconds.</p>}
        {!isTauri && <p className="muted">Browser preview with mock data. Passphrase: <code>demo</code></p>}
      </form>
    </main>
  );
}
