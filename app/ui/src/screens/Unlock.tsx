import { useEffect, useState } from "react";
import { api, ApiError, isTauri, type Info } from "../api";

export function Unlock({ onUnlocked, lockedReason }: { onUnlocked: (info: Info) => void; lockedReason?: string }) {
  const [drives, setDrives] = useState<{ path: string; label: string }[] | null>(null);
  const [drive, setDrive] = useState("");
  const [pass, setPass] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
    <div className="unlock">
      <form className="card" onSubmit={submit}>
        <h1>Audience Search</h1>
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
        <label>
          Passphrase
          <input type="password" autoFocus value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="off" />
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" disabled={busy || !drive || !pass}>{busy ? "Unlocking…" : "Unlock"}</button>
        {!isTauri && <p className="muted">Browser preview with mock data. Passphrase: <code>demo</code></p>}
      </form>
    </div>
  );
}
