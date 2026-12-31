// First-run guide: four steps from an empty view to a file. Shown on a drive with no saved
// views and no exports yet; closing it lasts for the session (nothing is stored on the host).
import { modKey } from "../state";

const STEPS: [string, string][] = [
  ["Find traits", "Type a trait (\"homeowners\") or a whole sentence (\"homeowners in Ohio but not renters\"), or say \"women 35 to 54\". All filters lists everything on the drive. Each pick becomes a rule."],
  ["Combine them", "Every rule must match. + Or adds an alternative inside a rule; Exclude leaves people out. The count updates as you go."],
  ["Check who matches", "Preview shows sample records with contacts hidden until you reveal them; Insight compares them with everyone."],
  ["Save and export", "Save the view to run it again later, then export the file you need. Opt-outs are always left out."],
];

export function Guide({ onClose }: { onClose: () => void }) {
  const mod = modKey.replace("+", "");
  return (
    <section className="guide" aria-labelledby="guide-title">
      <div className="guide-head">
        <div>
          <p className="eyebrow"><span className="dot" aria-hidden="true" />Getting started</p>
          <h2 id="guide-title">Build your first view in four steps</h2>
        </div>
        <button className="icon-btn" aria-label="Close the guide" onClick={onClose}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
        </button>
      </div>
      <ol className="guide-steps">
        {STEPS.map(([t, d], i) => (
          <li key={t}><span className="n" aria-hidden="true">{String(i + 1).padStart(2, "0")}</span><div><strong>{t}</strong><p>{d}</p></div></li>
        ))}
      </ol>
      <p className="guide-foot muted small">
        Shortcuts: <kbd>{mod} K</kbd> search, <kbd>{mod} S</kbd> save, <kbd>{mod} E</kbd> export, <kbd>?</kbd> all of them.
        Reopen this guide from Settings.
      </p>
      <div className="guide-actions"><button className="primary" onClick={onClose}>Got it</button></div>
    </section>
  );
}
