#!/bin/sh
# Type-check the Rust core and the desktop app for Windows and macOS from a Linux machine,
# without their SDKs: catches compile errors in #[cfg(windows)] / #[cfg(target_os = "macos")]
# code before CI or a real machine does. Nothing is linked or run.
#
#   sh scripts/cross-check.sh
#
# Needs: rustup, clang (for one small Objective-C file on macOS targets), LLVM's
# llvm-lib, llvm-ml and clang-cl (stand-ins for lib.exe, ml64.exe and cl.exe: tract-onnx
# assembles its matrix kernels for Windows), and the UI built
# once (app/ui/dist). DuckDB's C++ is not compiled: a scratch copy of the project uses the
# non-bundled duckdb crate pointed at an empty library folder, which is enough for checking.
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
WORK=${TMPDIR:-/tmp}/audience-cross-check
TARGETS="x86_64-pc-windows-msvc aarch64-apple-darwin x86_64-apple-darwin"

rustup target add $TARGETS >/dev/null
rm -rf "$WORK/proj" && mkdir -p "$WORK/proj" "$WORK/fakelib"
(cd "$ROOT" && git archive HEAD core app/src-tauri .cargo engine/audience_engine/export_layouts.json) | tar -x -C "$WORK/proj"
mkdir -p "$WORK/proj/app/ui/dist"
if [ -d "$ROOT/app/ui/dist" ]; then cp -r "$ROOT/app/ui/dist/." "$WORK/proj/app/ui/dist/"; else echo '<!doctype html>' > "$WORK/proj/app/ui/dist/index.html"; fi
sed -i.bak 's/features = \["bundled"\], optional = true/optional = true/' "$WORK/proj/core/Cargo.toml"

export DUCKDB_LIB_DIR="$WORK/fakelib" DUCKDB_INCLUDE_DIR="$WORK/fakelib" CARGO_TARGET_DIR="$WORK/target"
export CC_aarch64_apple_darwin=clang CC_x86_64_apple_darwin=clang
# MSVC tool names -> LLVM equivalents, for the Windows target only.
mkdir -p "$WORK/wintools"
for pair in lib:llvm-lib ml64:llvm-ml cl:clang-cl; do
  tool=$(command -v "${pair#*:}" || ls /usr/bin/"${pair#*:}"-[0-9]* 2>/dev/null | tail -1 || true)
  [ -n "$tool" ] && ln -sf "$tool" "$WORK/wintools/${pair%%:*}.exe" && ln -sf "$tool" "$WORK/wintools/${pair%%:*}"
done
export PATH="$WORK/wintools:$PATH" CC_x86_64_pc_windows_msvc="$WORK/wintools/cl" AR_x86_64_pc_windows_msvc="$WORK/wintools/lib"
status=0
for t in $TARGETS; do
  for dir in core app/src-tauri; do
    feat=""; [ "$dir" = core ] && feat="--features db"
    printf '%-24s %-15s ' "$t" "$dir"
    if (cd "$WORK/proj/$dir" && cargo check -q --target "$t" --all-targets $feat 2>"$WORK/err.txt"); then
      echo ok
    else
      echo FAILED; grep -E "^error|-->" "$WORK/err.txt" | head -20; status=1
    fi
  done
done
exit $status
