import { Lockup, TileField } from "../Mark";
import { useEffect, useState } from "react";
import { TileLoader, Working } from "../Loading";
import { api, ApiError, isTauri, type Info } from "../api";

export function Unlock({ onUnlocked, lockedReason }: { onUnlocked: (info: Info) => void; lockedReason?: string }) {
  const [drives, setDrives] = useState<{ path: string; label: string }[] | null>(null);
  const [drive, setDrive] = useState("");
  const [pass, setPass] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [show, setShow] = useState(false);
  const [caps, setCaps] = useState(false);
  const [opened, setOpened] = useState(false);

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
      // A beat for the loader to settle into the icon, unless the system asks for less motion.
      const still = typeof window.matchMedia !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (!still) {
        setOpened(true);
        await new Promise((r) => setTimeout(r, 380));
      }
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
      <section className="poster" aria-label="DataX">
        <p className="eyebrow"><span className="dot" aria-hidden="true" />Private workspace</p>
        <div className="poster-body">
          <Lockup on="dark" height={64} className="lockup" />
          <h1>A private<br />data directory.</h1>
          <p className="lede">Find the people and businesses that match.</p>
          <TileField active={busy || opened} />
        </div>
        <p className="foot"><span>DataX / Local workspace</span></p>
      </section>
      <form className={`card ${opened ? "opened" : ""}`} onSubmit={submit} aria-labelledby="unlock-title" aria-busy={busy}>
        <span className="lock-chip" aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /><path d="M12 15v2" /></svg>
        </span>
        <p className="eyebrow">Data access</p>
        <h2 id="unlock-title">Unlock the drive</h2>
        <p className="sub">Select your drive and enter its passphrase.</p>
        {lockedReason && <p className="notice">{lockedReason}</p>}
        {drives === null ? (
          <p className="inline-wait" role="status"><TileLoader size={18} tone="bare" />Looking for the drive…</p>
        ) : drives.length === 0 ? (
          <p className="no-drive" role="status">
            No drive found. Plug in the AUDIENCE drive, then <button type="button" className="link" onClick={scan}>look again</button>.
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
          <input id="passphrase" type={show ? "text" : "password"} autoFocus value={pass} placeholder="Enter your passphrase"
                 onChange={(e) => setPass(e.target.value)} autoComplete="off" spellCheck={false}
                 aria-describedby={caps ? "caps" : undefined}
                 onKeyUp={(e) => setCaps(e.getModifierState?.("CapsLock") ?? false)}
                 onKeyDown={(e) => setCaps(e.getModifierState?.("CapsLock") ?? false)} />
          <button type="button" className="link" onClick={() => setShow((v) => !v)}
                  aria-pressed={show}>{show ? "Hide" : "Show"}</button>
        </div>
        {caps && <p id="caps" className="hint">Caps Lock is on.</p>}
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary unlock-go" disabled={busy || opened || !drive || !pass} aria-busy={busy || opened}>
          <span>{opened ? "Opening…" : busy ? "Unlocking…" : "Unlock"}</span>
          {opened ? <TileLoader size={22} done /> : busy ? null : (
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12h14M13 6l6 6-6 6" /></svg>
          )}
        </button>
        {busy && <Working title="Opening the drive" detail="Checking the passphrase and opening the data. This takes a few seconds." />}
        {!isTauri && <p className="muted">Browser preview with mock data. Passphrase: <code>demo</code></p>}
      </form>
    </main>
  );
}
