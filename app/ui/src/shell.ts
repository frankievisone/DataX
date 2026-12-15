// Desktop-window guards. In the app the web view is the whole program, so the browser's own
// reload, print, find and right-click menu are turned off: a reload would drop the screen
// while the drive stays unlocked, and printing would put records on paper. Text boxes keep
// their right-click menu for copy and paste.
export function guardWindow(win: Window = window) {
  const blockedKey = (e: KeyboardEvent) => {
    const mod = e.metaKey || e.ctrlKey;
    const k = e.key.toLowerCase();
    return e.key === "F5" || e.key === "F3" || e.key === "F7" || (mod && (k === "r" || k === "p" || k === "f" || k === "g" || k === "u" || k === "j"))
      || (mod && e.shiftKey && (k === "i" || k === "c"));
  };
  win.addEventListener("keydown", (e) => {
    if (blockedKey(e)) e.preventDefault();
  }, { capture: true });
  win.addEventListener("contextmenu", (e) => {
    const t = e.target as HTMLElement | null;
    if (!t?.closest?.("input, textarea")) e.preventDefault();
  });
  // A file dropped on the window must never open in place of the app.
  win.addEventListener("dragover", (e) => e.preventDefault());
  win.addEventListener("drop", (e) => e.preventDefault());
}
