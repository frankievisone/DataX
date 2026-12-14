#!/bin/sh
# Audience Search launcher for Linux. Run it with:  sh start-linux.sh
# Works even when the drive is mounted "noexec" (as Fedora and others mount exFAT drives).
#
# 1. If the AppImage on the drive can be executed, run it in place.
# 2. Otherwise copy ONLY the AppImage (never any data) to a private per-user folder,
#    preferring $XDG_RUNTIME_DIR (RAM-backed, cleared at logout), make it executable there
#    and run it. The app is told where the AUDIENCE folder is with --drive.
# 3. Without FUSE (libfuse2 / fusermount), run with --appimage-extract-and-run.
set -eu

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
AUDIENCE=$(CDPATH= cd -- "$HERE/../.." && pwd)
APP="$HERE/AudienceSearch.AppImage"

[ -f "$APP" ] || { echo "AudienceSearch.AppImage not found in $HERE" >&2; exit 1; }
[ -f "$AUDIENCE/data/audience.duckdb" ] || { echo "No database in $AUDIENCE/data" >&2; exit 1; }

have_fuse() {
  command -v fusermount >/dev/null 2>&1 || command -v fusermount3 >/dev/null 2>&1 || \
    { command -v ldconfig >/dev/null 2>&1 && ldconfig -p 2>/dev/null | grep -q 'libfuse\.so\.2'; }
}

# Can the drive run programs? Probe with a tiny script, not the app itself.
drive_allows_exec() {
  probe="$HERE/.exec-probe-$$"
  printf '#!/bin/sh\nexit 0\n' > "$probe" 2>/dev/null || return 1
  chmod +x "$probe" 2>/dev/null || true
  if "$probe" 2>/dev/null; then rm -f "$probe"; return 0; fi
  rm -f "$probe"
  return 1
}

if [ -x "$APP" ] && drive_allows_exec; then
  TARGET="$APP"
else
  base="${XDG_RUNTIME_DIR:-}"
  if [ -z "$base" ] || [ ! -d "$base" ] || [ ! -w "$base" ]; then
    base=$(mktemp -d "${TMPDIR:-/tmp}/audience-search.XXXXXX")
  fi
  dest="$base/audience-search"
  mkdir -p "$dest" && chmod 700 "$dest"
  if ! cmp -s "$APP" "$dest/AudienceSearch.AppImage" 2>/dev/null; then
    cp "$APP" "$dest/AudienceSearch.AppImage"
  fi
  chmod 700 "$dest/AudienceSearch.AppImage"
  TARGET="$dest/AudienceSearch.AppImage"
  echo "This drive doesn't allow running programs, so a private copy of the app was started (no data copied)." >&2
fi

# Evergreen: newer GPU drivers (notably NVIDIA) can leave WebKitGTK windows blank.
# Turning off the DMA-BUF renderer avoids that and costs nothing for this app.
# Set AUDIENCE_KEEP_DMABUF=1 to skip this.
if [ -z "${AUDIENCE_KEEP_DMABUF:-}" ]; then
  export WEBKIT_DISABLE_DMABUF_RENDERER="${WEBKIT_DISABLE_DMABUF_RENDERER:-1}"
fi

if have_fuse; then
  exec "$TARGET" --drive "$AUDIENCE"
else
  exec "$TARGET" --appimage-extract-and-run --drive "$AUDIENCE"
fi
