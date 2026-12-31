#!/bin/sh
# Opens DataX from this drive. Run it with:  sh "Open DataX - Linux.sh"
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec sh "$HERE/app/linux/start-linux.sh"
