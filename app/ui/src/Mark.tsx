// DataX brand marks. These are the approved, outlined artwork files from the DataX handoff,
// used as-is (never redrawn, never set in a font). Each is drawn through <img>, so the
// gradient ids inside one file can't collide with another on the page.
//   Lockup, dark:   the graphite unlock panel (engraved mark + light lettering)
//   Lockup, light:  porcelain surfaces such as the sidebar (flat mark + dark lettering)
//   Icon:           large placements (above 32 px); compact icon at about 32 px and below
import type { CSSProperties } from "react";
import lockupDark from "./assets/brand/DataX-lockup-engraved-dark.svg";
import lockupLight from "./assets/brand/DataX-lockup-engraved-light.svg";
import iconDetailed from "./assets/brand/DataX-icon-engraved.svg";
import iconCompact from "./assets/brand/DataX-icon-engraved-compact.svg";

/** The DataX wordmark with its mark. `on` names the background it sits on. */
export function Lockup({ on, height = 32, className }: { on: "dark" | "light"; height?: number; className?: string }) {
  // The artwork is 574 x 96.
  return (
    <img className={className} src={on === "dark" ? lockupDark : lockupLight} alt="DataX"
         height={height} width={Math.round((height * 574) / 96)} draggable={false} />
  );
}

/** The app icon alone: detailed above 32 px, compact (flat, no engraving) at 32 px and below. */
export function AppIcon({ size = 32, label }: { size?: number; label?: string }) {
  return <img src={size > 32 ? iconDetailed : iconCompact} alt={label ?? ""} width={size} height={size} draggable={false} />;
}

/** Unlock panel picture: a low-contrast field of warm-grey tiles with a sparse few in ember.
 *  Scattered, never shaped into a letter or symbol. Deterministic, so it never flickers.
 *  `active` (while the passphrase is checked): a slow wave of light crosses it diagonally. */
export function TileField({ active = false }: { active?: boolean }) {
  const cols = 25, rows = 12, s = 30, t = 22;
  let seed = 11;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const cells: { x: number; y: number; k: number; fill: string; ember: boolean }[] = [];
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      const v = rnd();
      const ember = v > 0.962;
      const light = !ember && v > 0.86;
      const mid = !ember && !light && v > 0.6;
      cells.push({ x: c * s, y: r * s, k: c + r * 0.7, ember, fill: ember ? "#e88835" : light ? "#76726b" : mid ? "#4a4842" : "#3a3935" });
    }
  return (
    <svg className="art" viewBox={`0 0 ${cols * s - (s - t)} ${rows * s - (s - t)}`} preserveAspectRatio="xMinYMid meet" aria-hidden="true">
      {cells.map((c, i) => <rect key={i} x={c.x} y={c.y} width={t} height={t} rx="3" fill={c.fill} />)}
      {active && (
        <g className="wave">
          {cells.map((c, i) => (
            <rect key={i} x={c.x} y={c.y} width={t} height={t} rx="3" fill={c.ember ? "#ffb27a" : "#9a958a"}
                  style={{ "--k": c.k } as CSSProperties} />
          ))}
        </g>
      )}
    </svg>
  );
}
