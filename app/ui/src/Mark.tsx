// The app's mark: two traits as overlapping circles, the audience is where they meet (lit),
// with a dot for the exact match. The same drawing is the app icon (packaging/icon/mark.svg).
import { useId } from "react";

export function Mark() {
  const id = useId().replace(/:/g, "");
  return (
    <svg viewBox="0 0 64 64" aria-hidden="true">
      <defs>
        <linearGradient id={`g${id}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#3a2442" />
          <stop offset="1" stopColor="#1a0f1f" />
        </linearGradient>
        <clipPath id={`c${id}`}><circle cx="25" cy="32" r="15" /></clipPath>
      </defs>
      <rect width="64" height="64" rx="15" fill={`url(#g${id})`} />
      <circle cx="39" cy="32" r="15" fill="#ff8fa3" clipPath={`url(#c${id})`} />
      <circle cx="25" cy="32" r="15" fill="none" stroke="#cdbbe2" strokeWidth="3.2" />
      <circle cx="39" cy="32" r="15" fill="none" stroke="#cdbbe2" strokeWidth="3.2" />
      <circle cx="32" cy="32" r="3" fill="#fff" />
    </svg>
  );
}

/** Unlock screen picture: three trait circles over a field of people (dots); the ones inside
 *  all three are the audience, lit in rose. Deterministic, so it never flickers. */
export function VennArt() {
  const A = { x: 420, y: 330, r: 230 }, B = { x: 640, y: 330, r: 230 }, C = { x: 530, y: 520, r: 230 };
  const inside = (p: { x: number; y: number }, c: typeof A) => (p.x - c.x) ** 2 + (p.y - c.y) ** 2 < c.r ** 2;
  const dots: { x: number; y: number; n: number }[] = [];
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 420; i++) {
    const p = { x: 80 + rnd() * 900, y: 40 + rnd() * 760 };
    dots.push({ ...p, n: [A, B, C].filter((c) => inside(p, c)).length });
  }
  return (
    <svg className="art" viewBox="0 0 1060 840" aria-hidden="true">
      <defs>
        <radialGradient id="glow" cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#f0698a" stopOpacity=".38" />
          <stop offset="1" stopColor="#f0698a" stopOpacity="0" />
        </radialGradient>
        <clipPath id="ab"><circle cx={A.x} cy={A.y} r={A.r} /></clipPath>
        <clipPath id="abc"><circle cx={C.x} cy={C.y} r={C.r} /></clipPath>
      </defs>
      <circle cx="530" cy="400" r="260" fill="url(#glow)" />
      {[A, B, C].map((c, i) => <circle key={i} cx={c.x} cy={c.y} r={c.r} fill="rgba(143,122,168,.08)" stroke="#8f7aa8" strokeOpacity=".55" strokeWidth="2" />)}
      <g clipPath="url(#ab)"><g clipPath="url(#abc)"><circle cx={B.x} cy={B.y} r={B.r} fill="rgba(240,105,138,.22)" /></g></g>
      {dots.map((d, i) => (
        <circle key={i} cx={d.x} cy={d.y} r={d.n === 3 ? 5 : 3.2}
                fill={d.n === 3 ? "#ff8fa3" : d.n ? "#cdbbe2" : "#5b4864"} fillOpacity={d.n === 3 ? 1 : d.n ? .7 : .55} />
      ))}
    </svg>
  );
}
