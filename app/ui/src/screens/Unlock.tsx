import { Mark, LedgerArt } from "../Mark";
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
      <section className="poster" aria-label="Audience Search">
        <span className="mark"><Mark /></span>
        <div>
          <h1>Audience<br />Search</h1>
          <p className="lede">Find the people and businesses who match, offline from this drive.</p>
        </div>
        <LedgerArt />
        <p className="foot">Encrypted · read-only · nothing leaves this drive</p>
      </section>
      <form className="card" onSubmit={submit}>
        <h2>Unlock the drive</h2>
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
