#!/bin/sh
# SPEC.md acceptance checks for a whole app session on Linux, with synthetic data only:
#   "A full session with network monitoring shows zero outbound connections."
#   "Nothing left on the host."
#
#   sh scripts/linux-session-audit.sh <app binary or AppImage> <AUDIENCE folder (synthetic)> <passphrase>
#
# Starts the app on a virtual display with an empty home folder, traces every connect()
# call, then types like a user: unlock, search for a trait, add it, open the export dialog,
# export, search places, open Compare views, the export history and Settings, lock. Screenshots go to $OUT (default ./session-audit). Passes when no internet
# connection was attempted and nothing was written under the empty home folder.
# Needs: Xvfb, xdotool, strace, ImageMagick (import).
set -eu
BIN=$(realpath "$1"); DRIVE=$(realpath "$2"); PASS=$3
OUT=$(realpath -m "${OUT:-session-audit}")
# Synthetic only. A built drive keeps its "synthetic" flag inside the encrypted database, so
# accept a drive built with the test-only key settings (the pipeline allows them only for
# synthetic data), or one you declare synthetic with AUDIT_DRIVE_IS_SYNTHETIC=yes.
if ! grep -q '"memory_cost_kib": 8192' "$DRIVE/data/keyinfo.json" 2>/dev/null && [ "${AUDIT_DRIVE_IS_SYNTHETIC:-}" != yes ]; then
  echo "Use a synthetic drive only (CLAUDE.md rule 1). If it is synthetic, set AUDIT_DRIVE_IS_SYNTHETIC=yes."; exit 2
fi
rm -rf "$OUT"; mkdir -p "$OUT/home" "$OUT/run"; chmod 700 "$OUT/run"
DISP=:$((90 + $$ % 9))
Xvfb "$DISP" -screen 0 1400x950x24 >/dev/null 2>&1 &
XPID=$!
trap 'kill $XPID 2>/dev/null || true' EXIT
sleep 2
export DISPLAY=$DISP
env -i PATH=/usr/bin:/bin DISPLAY="$DISP" HOME="$OUT/home" XDG_RUNTIME_DIR="$OUT/run" APPIMAGE_EXTRACT_AND_RUN=1 \
  strace -f -qq -e trace=connect -o "$OUT/connect.txt" "$BIN" --drive "$DRIVE" >"$OUT/app.log" 2>&1 &
APP=$!
shot() { sleep "${2:-2}"; import -window root "$OUT/$1.png"; echo "  screenshot $1"; }
key() { xdotool key --clearmodifiers "$@"; }

sleep 8; shot 1-unlock 0
xdotool type --delay 30 "$PASS"; key Return
shot 2-unlocked 5
key ctrl+k; xdotool type --delay 40 "solar"; shot 3-search 3
key Down Return; shot 4-trait-added 4
key ctrl+e; shot 5-export-dialog 2
key Return; shot 6-exported 6
key Escape
# Search type: Places only, through the Search button and the type switch (keyboard only).
key ctrl+k; xdotool type --delay 40 "county"; key Tab Return; shot 7-search-all 3
key Tab Tab Right Right; shot 8-search-places 3
key Escape
# Compare views, then Export history (window-relative clicks on the sidebar).
WID=$(xdotool search --onlyvisible --name DataX | head -1)
if [ -n "$WID" ]; then
  xdotool mousemove --window "$WID" 110 168 click 1; shot 9a-compare 3
  xdotool mousemove --window "$WID" 110 261 click 1; shot 9-history 3
fi
key ctrl+comma; shot 10-settings 3
key ctrl+l; shot 11-locked 3
kill "$APP" 2>/dev/null || true; sleep 1

echo "Connections attempted (by address family):"
grep -o 'sa_family=AF_[A-Z0-9]*' "$OUT/connect.txt" | sort | uniq -c || true
net=$(grep -c 'AF_INET' "$OUT/connect.txt" || true)
host=$(find "$OUT/home" -mindepth 1 | sed "s#^$OUT/home##")
echo "Exports on the drive:"; ls -la "$DRIVE/exports" 2>/dev/null | tail -n +2 || true
if [ "$net" -eq 0 ] && [ -z "$host" ]; then
  echo "PASS: no internet connections; nothing written to the home folder."
else
  [ "$net" -eq 0 ] || { echo "FAIL: $net internet connection attempts:"; grep AF_INET "$OUT/connect.txt" | head; }
  [ -z "$host" ] || { echo "FAIL: files written to the home folder:"; echo "$host" | head -20; }
  exit 1
fi
