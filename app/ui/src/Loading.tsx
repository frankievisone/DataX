// Loading: the DataX tile loader, an elapsed-time readout, and skeleton "data lines".
//
// TileLoader is the app icon's own grid (same tile positions and colours as
// DataX-icon-engraved-compact.svg). While working, a light travels clockwise round the eight
// outer tiles, searching, and the ember centre breathes: the match not yet found. With a known
// fraction it fills tile by tile instead. When `done`, it settles into the icon exactly.
// Skeletons appear only after a short delay, so a quick answer never flashes a placeholder.
// Every animation stops under prefers-reduced-motion (see styles.css).
import { useEffect, useRef, useState, type CSSProperties } from "react";

// Clockwise from the top-left corner: [x, y, corner?]
const RING: [number, number, boolean][] = [
  [24, 23, true], [49, 23, false], [74, 23, true], [74, 48, false],
  [74, 73, true], [49, 73, false], [24, 73, true], [24, 48, false],
];
const T = 21;

export function TileLoader({ size = 28, progress, done = false, tone = "dark", className = "" }: {
  size?: number;
  /** 0..1 when the share done is known; leave out while it isn't. */
  progress?: number;
  /** Settle into the finished icon. */
  done?: boolean;
  /** "dark": the icon's own shell. "bare": tiles only, for small marks on light surfaces. */
  tone?: "dark" | "bare";
  className?: string;
}) {
  const known = typeof progress === "number" && !done;
  const p = Math.max(0, Math.min(1, progress ?? 0));
  const state = done ? "done" : known ? "known" : "run";
  return (
    <svg className={`tl tl-${state} tl-${tone} ${className}`} width={size} height={size} viewBox="0 0 120 120" aria-hidden="true" focusable="false">
      {tone === "dark" && (
        <>
          <rect x="1" y="3" width="118" height="116" rx="27" fill="#121317" />
          <rect x="1" y="1" width="118" height="116" rx="27" fill="#222429" stroke="#454751" strokeWidth="1" />
        </>
      )}
      {RING.map(([x, y, corner], i) => {
        // Known progress: each tile is one eighth; the current tile fills partly.
        const fill = known ? Math.max(0, Math.min(1, p * 8 - i)) : undefined;
        const style = { "--i": i } as CSSProperties;
        return (
          <g key={i} style={style}>
            <rect className="tl-well" x={x} y={y} width={T} height={T} rx="3.7" />
            <rect className={`tl-lit ${corner ? "corner" : "edge"}`} x={x} y={y} width={T} height={T} rx="4"
                  style={fill === undefined ? undefined : { opacity: fill }} />
          </g>
        );
      })}
      <rect className="tl-core" x="49" y="48" width={T} height={T} rx="4" style={known ? { opacity: p >= 1 ? 1 : 0.4 } : undefined} />
    </svg>
  );
}

/** Seconds since `active` became true (0 while inactive). Ticks four times a second. */
export function useElapsed(active: boolean): number {
  const [s, setS] = useState(0);
  const start = useRef(0);
  useEffect(() => {
    if (!active) { setS(0); return; }
    start.current = performance.now();
    setS(0);
    const t = setInterval(() => setS((performance.now() - start.current) / 1000), 250);
    return () => clearInterval(t);
  }, [active]);
  return s;
}

/** 0:07, 1:32 */
export const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** "about 6 s left" / "about 2 min left", from the real rate so far; null until it means something. */
export function remaining(done: number, total: number, elapsed: number): string | null {
  if (elapsed < 1.5 || done <= 0 || done >= total) return null;
  const left = ((total - done) * elapsed) / done;
  if (left < 1.5) return "almost done";
  return left < 90 ? `about ${Math.round(left)} s left` : `about ${Math.round(left / 60)} min left`;
}

// Deterministic widths, so skeletons don't jump between renders.
const W = [72, 54, 86, 61, 47, 78, 66, 39, 83, 58, 70, 45];
const width = (i: number) => `${W[i % W.length]}%`;

/** A few shimmering lines of text. */
export function SkelLines({ n = 3, dark = false, className = "" }: { n?: number; dark?: boolean; className?: string }) {
  return (
    <div className={`sk-block ${className}`} aria-hidden="true">
      {Array.from({ length: n }, (_, i) => (
        <span key={i} className={`sk ${dark ? "dark" : ""}`} style={{ width: width(i * 3 + 1), "--d": `${i * 70}ms` } as CSSProperties} />
      ))}
    </div>
  );
}

/** Table rows of data lines; the shimmer runs diagonally across rows and columns. */
export function SkelRows({ cols, rows = 8, label = "Loading rows" }: { cols: number; rows?: number; label?: string }) {
  return (
    <tbody className="sk-rows" aria-busy="true" aria-label={label}>
      {Array.from({ length: rows }, (_, r) => (
        <tr key={r}>
          {Array.from({ length: cols }, (_, c) => (
            <td key={c}><span className="sk" style={{ width: width(r + c * 5), "--d": `${(r + c) * 55}ms` } as CSSProperties} /></td>
          ))}
        </tr>
      ))}
    </tbody>
  );
}

/** Ranked-bar placeholders for the insight charts. */
export function SkelBars({ groups = 3, bars = 5 }: { groups?: number; bars?: number }) {
  return (
    <div className="breakdowns sk-block" aria-hidden="true">
      {Array.from({ length: groups }, (_, g) => (
        <div className="breakdown" key={g}>
          <span className="sk head" style={{ width: "34%", "--d": `${g * 90}ms` } as CSSProperties} />
          {Array.from({ length: bars }, (_, b) => (
            <div className="sk-bar" key={b}>
              <span className="sk" style={{ width: width(g + b), "--d": `${(g + b) * 70}ms` } as CSSProperties} />
              <span className="sk bar" style={{ width: `${92 - b * 15 - g * 4}%`, "--d": `${(g + b) * 70 + 40}ms` } as CSSProperties} />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/** A loader with a line of status and an elapsed timer: for waits measured in seconds. */
export function Working({ title, detail, active = true, progress, size = 40, extra }: {
  title: string; detail?: string; active?: boolean; progress?: number; size?: number; extra?: string | null;
}) {
  const s = useElapsed(active);
  return (
    <div className="working" role="status" aria-live="polite">
      <TileLoader size={size} progress={progress} />
      <div className="working-text">
        <strong>{title}</strong>
        {detail && <span>{detail}</span>}
      </div>
      <span className="working-time" aria-label={`${Math.floor(s)} seconds`}>{clock(s)}{extra ? <em>{extra}</em> : null}</span>
    </div>
  );
}
