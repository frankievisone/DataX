# Evergreen: the drive keeps working without updates

Goal: plug the SanDisk drive into a Windows, Mac or Linux computer years from now, offline, and
the app opens and works exactly as it did on build day. No auto-updater, no
downloads, nothing installed on the host.

The rule: **everything the app needs is frozen onto the drive, except the one thing
each OS will not let us bundle, and for those we depend only on long-stable parts.**

## What can and cannot change underneath us

| Piece | Where it lives | Can a host OS update break it? | How we protect it |
|---|---|---|---|
| Data (`audience.duckdb`, `*.enc`) | Drive | No | Read-only file, checked by `MANIFEST.sha256` (`build/verify_drive.py`) |
| Database engine (DuckDB 2.0.1) | Compiled into the app | No | Statically bundled (`duckdb` crate, `bundled`). The file and the engine ship together, so the format always matches |
| Search, crypto, bitmaps (Rust core) | Compiled into the app | No | Static Rust, pinned versions in `Cargo.lock` |
| UI (React build) | Compiled into the app | No | Embedded in the binary; fonts bundled locally; no CDN (CI `check:offline`) |
| C runtime, Windows | Compiled in | No | `.cargo/config.toml` sets `+crt-static`, so no Visual C++ Redistributable is needed |
| Web view, Windows (WebView2) | Drive, `app/windows/webview2/` | No | Fixed Version runtime frozen on the drive; `main.rs` points the app at it. The host's evergreen WebView2 is only a fallback |
| Web view, Linux (WebKitGTK) | Inside the AppImage | Rarely | AppImage bundles WebKitGTK and its libraries; built on Ubuntu 22.04 so it runs on that and anything newer |
| glibc, Linux | Host | Very unlikely | glibc keeps old programs working on newer versions. Floor: glibc 2.35 (Ubuntu 22.04, Debian 12, Fedora 36 and newer) |
| GPU drivers, Linux | Host | Sometimes (blank window) | `start-linux.sh` sets `WEBKIT_DISABLE_DMABUF_RENDERER=1` |
| Web view, macOS (WKWebView) | Host OS, cannot be bundled | Very unlikely | Apple keeps it backward compatible; the UI uses only long-standard web features (no experimental APIs). Minimum macOS 13 |
| Apple Gatekeeper | Host | No, once stapled | Notarization ticket is **stapled** to the .app, so it opens on an offline Mac |
| Windows SmartScreen | Host | No | Authenticode-signed exe with a timestamp (signature stays valid after the certificate expires) |
| CPU | Host | No | Windows x64 (+ arm64 runs x64 via emulation), macOS universal (Apple Silicon + Intel), Linux x86_64 (+ aarch64 AppImage optional) |

Honest limits: no one can promise a 2036 OS will run a 2026 program. The three
fallbacks below mean that even if one OS breaks, the data is still reachable.

## Fallbacks on the drive

1. **Command-line app, no web view at all.** `app/<os>/audience-core[.exe]`
   (the Rust CLI already built in `core/src/bin/cli.rs`) does count, search and
   export from a terminal. It needs nothing from the OS but a terminal, so it
   outlives any web view problem.
2. **Another OS.** The same drive opens on all three. If a Mac update breaks the app,
   a Windows or Linux computer still works, and the reverse.
3. **Rebuild from source.** `source/` on the drive holds the full project, with
   dependencies vendored (below), so it can be rebuilt offline with the pinned tools.

## Pinned tools (so a rebuild years later is identical)

- Rust 1.97.0: `rust-version` in both `Cargo.toml` files; CI installs exactly 1.97.0.
  (No `rust-toolchain.toml` in the repo on purpose: it forces a download on machines
  that can't reach rust-lang.org. Add one in your own environment if you like.)
- `Cargo.lock` committed for `core/` and `app/src-tauri/`; build with `--locked`.
- Node: version in `app/ui/.nvmrc`; `package-lock.json` committed; install with `npm ci`.
- Python: `requirements.txt` fully pinned (pipeline and reference engine only, not
  needed to run the app).
- CI runners pinned by version (`ubuntu-22.04`, `macos-15`, `windows-2022`), not `-latest`. GitHub retires old images (macos-14 was gone by December 2026): when a job is cancelled at once with "configuration ... is not supported", move that runner up one version.

## Phase 5 checklist (packaging), evergreen items

- [x] Windows: the `package` workflow downloads the WebView2 **Fixed Version** runtime (x64)
      from Microsoft into `app/windows/webview2/` (about 180 MB) and writes its URL and
      SHA-256 to the run summary. **Pin them** as repository variables `WEBVIEW2_CAB_URL`
      and `WEBVIEW2_CAB_SHA256` so every later build uses the same runtime.
      Microsoft's download page draws its links with JavaScript, so the automatic lookup
      can find nothing (first run, December 2026). The build then goes on **without** the
      frozen runtime and says so in the summary. To set it: on
      developer.microsoft.com/microsoft-edge/webview2, "Fixed Version", choose x64, copy the
      `.cab` link into `WEBVIEW2_CAB_URL`, and put its SHA-256 (`Get-FileHash`, or
      `sha256sum`) into `WEBVIEW2_CAB_SHA256`. Then rerun `package`.
- [ ] Test on a Windows PC with WebView2 removed (and check the drive is exFAT: on NTFS
      the runtime folder also needs read access for `ALL APPLICATION PACKAGES`).
- [ ] Windows: confirm `dumpbin /dependents DataX.exe` lists no `VCRUNTIME*.dll`.
- [ ] Windows: sign with Authenticode **and a timestamp server**.
- [ ] macOS: universal build, sign with Developer ID (hardened runtime), notarize,
      `xcrun stapler staple`, then test on a Mac with Wi-Fi off.
- [ ] Linux: AppImage built on Ubuntu 22.04; test on Ubuntu 22.04, 24.04, Fedora
      latest, and one NVIDIA machine; test from a `noexec` mount via `start-linux.sh`.
- [ ] Copy the CLI for each OS to `app/<os>/`.
- [ ] `cargo vendor` (core + app) and `npm ci --offline`-ready cache into `source/`;
      prove an offline rebuild works on one machine with the network off.
- [ ] Turn off every updater: Tauri updater plugin **not** included; no update checks.
- [ ] `build/verify_drive.py` passes on the finished drive, and on each backup.

## Things the app must never do (would break evergreen or offline)

- No updater plugin, no "check for updates", no telemetry, no remote fonts or scripts.
- No dependency on anything installed on the host besides the OS itself.
- No writing outside the drive except the Linux launcher's temporary copy of the
  AppImage (in `$XDG_RUNTIME_DIR`, removed at logout) and exports the user saves.
