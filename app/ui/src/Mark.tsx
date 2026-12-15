// The app's mark: everyone on the drive as a grid of cells, with the one exact match lit.
// The same drawing is the app icon (packaging/icon/mark.svg).

export function Mark() {
  const cells = [];
  for (let r = 0; r < 3; r++)
    for (let c = 0; c < 3; c++) {
      const hit = r === 1 && c === 1;
      cells.push(<rect key={`${r}${c}`} x={13 + c * 14} y={13 + r * 14} width="10" height="10" rx="1" fill={hit ? "#e8620c" : "#ffffff"} />);
    }
  return (
    <svg viewBox="0 0 64 64" aria-hidden="true">
      <rect width="64" height="64" rx="8" fill="#141414" />
      {cells}
    </svg>
  );
}

/** Unlock screen picture: a ledger of people as cells. Cells that meet some of the rules are
 *  grey; the few that meet all of them are lit in signal orange. Deterministic, so it never
 *  flickers. */
export function LedgerArt() {
  const cols = 28, rows = 14, s = 20;
  let seed = 11;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const cells = [];
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      const v = rnd();
      const lit = v > 0.955;
      const part = !lit && v > 0.72;
      cells.push(<rect key={r * cols + c} x={c * s} y={r * s} width={s - 6} height={s - 6} rx="1"
                       fill={lit ? "#e8620c" : part ? "#8a877e" : "#3a3934"} />);
    }
  return (
    <svg className="art" viewBox={`0 0 ${cols * s - 6} ${rows * s - 6}`} aria-hidden="true">
      {cells}
    </svg>
  );
}
