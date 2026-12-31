# Cross-platform plan: Windows, macOS and Linux

The app runs from the SanDisk Extreme on all three operating systems, fully offline, with
nothing installed on the host. The engine (Rust core, DuckDB, Roaring, Argon2, AES-GCM)
and the UI (React in a system webview) are already platform-neutral. This file covers
what differs per platform: packaging, runtime dependencies, how the drive is found, file
system quirks, and how each platform is tested. **docs/evergreen.md** covers keeping it
working for years without updates (frozen WebView2, static runtime, pinned tools,
fallbacks).

Status: the Tauri shell compiles and runs on Linux (session three). Windows and macOS
builds come from the same code via CI (`.github/workflows/ci.yml`) or real machines.

## Support matrix

| | Windows | macOS | Linux |
| --- | --- | --- | --- |
| Versions | 10 (22H2) and 11, x64 | 13 Ventura and later; Apple silicon and Intel | x86_64; tested on Ubuntu 22.04 and 24.04, Fedora 40+, Debian 12 |
| App format on the drive | Portable `DataX.exe` (no installer) | `DataX.app` (universal: arm64 + x86_64) | `DataX.AppImage` plus `start-linux.sh` |
| Webview | WebView2 (Chromium) | WKWebView (built in) | WebKitGTK 4.1, bundled inside the AppImage |
| Offline webview | Built into Windows 11 and current Windows 10. Fallback: a Fixed Version WebView2 runtime folder on the drive (about 180 MB), so nothing is downloaded | Always present | Bundled; nothing to download |
| Where the drive mounts | A drive letter, e.g. `E:\` | `/Volumes/<label>` | `/media/<user>/<label>` (Ubuntu, Debian) or `/run/media/<user>/<label>` (Fedora, Arch) |
| Signing | Authenticode code-signing certificate (optional; otherwise a SmartScreen warning on first run) | Developer ID + notarization (strongly recommended; otherwise Gatekeeper blocks the app from an external drive) | None needed (AppImage signature optional) |
| Build machine for the app | Windows (MSVC toolchain) | macOS (Xcode command-line tools) | Linux; build on the oldest supported distro (Ubuntu 22.04) so the bundled libraries work on newer ones |
| Build machine for the data | Any of the three: `build/pipeline.py` is pure Python + DuckDB | | |

Tauri builds each platform's bundle on that platform; cross-compiling bundles does not
work. Use three machines or CI runners (see CI below).

## Drive layout (updated)

```
/AUDIENCE/
  app/windows/DataX.exe       + WebView2 Fixed Version runtime folder (fallback)
  app/mac/DataX.app
  app/linux/DataX.AppImage
  app/linux/start-linux.sh             launcher (see Linux below)
  Open DataX - Windows.cmd             one file per system at the top; each only starts
  Open DataX - Mac.command             the app above (packaging/open/)
  Open DataX - Linux.sh
  START HERE.txt                       which file to open on each system
  USER GUIDE.txt                       how to use DataX, in plain words, for the team
  data/  exports/  logs/  tmp/  MANIFEST.sha256  README.txt
```

The app always finds its data relative to its own location on the drive
(`<app dir>/../../data`), and falls back to scanning mounted drives (`core::drives`).

## Platform details

### Windows

- **WebView2.** Tauri apps use WebView2, which ships with Windows 11 and current Windows 10.
  For a host without it, ship Microsoft's Fixed Version runtime in `app/windows/` and point
  Tauri at it, so the app never tries to download anything. Configure in
  `tauri.conf.json > bundle > windows > webviewInstallMode` (fixed runtime) and test on a
  Windows 10 VM with WebView2 removed.
- **Portable, no installer.** Ship the raw `.exe` built by `tauri build` (the
  `target/release` binary), not the MSI/NSIS installer.
- **SmartScreen.** Unsigned executables show "Windows protected your PC" on first run. Sign
  with an Authenticode certificate to avoid it, or click "More info → Run anyway".
- **Paths.** Use `std::path` everywhere; in SQL strings escape quotes and prefer forward
  slashes (DuckDB accepts `E:/AUDIENCE/data/audience.duckdb`). Avoid `MAX_PATH` issues by
  keeping the folder shallow (it is: `E:\AUDIENCE\...`).
- **RAM detection:** `GlobalMemoryStatusEx` in `core/src/sysinfo.rs` (written, untested).

### macOS

- **Universal binary.** Build with `--target universal-apple-darwin` so one `.app` runs on
  Apple silicon and Intel Macs.
- **Gatekeeper.** An unsigned app on an external drive is quarantined and blocked. Sign with
  a Developer ID and notarize; then it opens normally. Without it: right-click → Open, and
  possibly `xattr -dr com.apple.quarantine /Volumes/DATAX/AUDIENCE/app/mac/DataX.app`.
- **exFAT** works natively; macOS creates `._*` resource-fork files on exFAT. The app and
  `verify_drive.py` ignore `._*` and `.DS_Store`.
- **RAM detection:** `sysctlbyname("hw.memsize")` (written, untested).

### Linux

- **AppImage** bundles the app and its libraries, including WebKitGTK, so it runs without
  installing packages. Build it on Ubuntu 22.04 (older glibc) for the widest compatibility.
- **exFAT and the execute bit.** exFAT stores no Unix permissions. Some distributions mount
  it with execution allowed and the AppImage runs straight from the drive; others (Fedora
  among them) mount removable drives so nothing on them can be executed, and `chmod +x`
  has no effect. `start-linux.sh` handles both:
  1. If the AppImage on the drive is executable, run it in place.
  2. Otherwise copy only the AppImage (never data) to `$XDG_RUNTIME_DIR/datax/`
     (a per-user RAM-backed folder, cleared at logout), `chmod +x` it there, and run it with
     `--drive <the AUDIENCE folder>`. Run the script with `sh start-linux.sh`, which works
     even on a no-exec mount.
- **FUSE.** AppImages normally need FUSE 2 (`libfuse2`, missing on some new distros). The
  launcher falls back to `--appimage-extract-and-run`, which needs no FUSE.
- **Wayland and X11** are both supported by WebKitGTK; test both (Ubuntu 24.04 defaults to
  Wayland, set `GDK_BACKEND=x11` only as a workaround if a compositor misbehaves).
- **RAM detection:** `/proc/meminfo` (tested).

## Shared rules (all platforms)

- **Fonts are bundled.** The design uses Inter, Inter Tight and IBM Plex Mono (SIL Open Font License), from
  `@fontsource-variable/*` and `@fontsource/ibm-plex-mono` packages: Vite copies their `.woff2` files into the app (never
  inlined: the CSP allows fonts only from the app itself). Never load Google Fonts at run
  time (the offline check fails on any remote URL).
- **Shortcuts adapt.** Show ⌘ on macOS and Ctrl on Windows/Linux (`navigator.platform` or
  Tauri's `os` plugin); bind both `Meta` and `Control`.
- **File dialogs** use the Tauri dialog plugin (native on each OS; xdg-desktop-portal or GTK
  on Linux).
- **Case sensitivity.** Linux file names are case-sensitive; exFAT is case-insensitive but
  case-preserving. Always use the exact names from the drive layout.
- **Temp files** stay in `AUDIENCE/tmp` on every platform; nothing in `%TEMP%`, `/tmp` or
  `~/Library` except the Linux launcher's copy of the AppImage binary (no data).
- **Line endings.** CSV exports use `\n` on all platforms (Excel and Numbers read them).
- **Ejecting.** Tell the user to eject before unplugging on every OS (exFAT has no journal).

## Testing matrix (Phase 5 done-check)

| Check | Windows 11 | Windows 10 (no WebView2) | macOS arm64 | macOS Intel | Ubuntu 24.04 (Wayland) | Fedora (no-exec mount) |
| --- | --- | --- | --- | --- | --- | --- |
| App opens from the SanDisk drive, no install | | | | | | |
| No network traffic (firewall log / Little Snitch / `ss -tp`) | | | | | | |
| Unlock, count, preview, sort, export, opt-out, save, lock | | | | | | |
| Auto-lock on idle and on drive removal | | | | | | |
| RAM detection and low-memory mode on a 16 GB machine | | | | | | |
| `bench/benchmark.py` meets SPEC.md targets on a 32 GB machine | | | | | | |
| Answer key: `cargo test --features db` with `AUD_GOLDEN_DRIVE` | | | | | | |

## CI

`.github/workflows/ci.yml` runs on `ubuntu-22.04`, `macos-15` and `windows-2022` for every
push: the Python suite, the Rust tests (without DuckDB on every push; the full suite with
the answer key nightly, since bundled DuckDB takes a while to compile), the UI tests and
type-check, and the offline check. CI only ever sees synthetic data. The Phase 5 release
job adds `tauri build` per platform and uploads the three app bundles as build artifacts.
