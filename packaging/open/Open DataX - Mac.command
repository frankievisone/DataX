#!/bin/sh
# Opens DataX from this drive. Nothing is installed or copied.
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
APP="$HERE/app/mac/DataX.app"
[ -d "$APP" ] || { echo "DataX.app is not on this drive (looked in app/mac)." >&2; exit 1; }
exec open "$APP"
