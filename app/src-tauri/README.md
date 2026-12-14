# Desktop shell (Tauri 2)

One codebase for Windows, macOS and Linux. Commands: docs/app-api.md.

```bash
cd ../ui && npm ci && npm run build          # the UI gets embedded in the binary
cd ../src-tauri
cargo build --release --features custom-protocol   # or: npx tauri build (installers/AppImage)
../../core/target/release/audience-search --drive /path/to/AUDIENCE   # if CARGO_TARGET_DIR is core/target
```

- Without `--features custom-protocol` the window loads the Vite dev server
  (`npm run dev` in app/ui) instead: that's the dev loop (`npx tauri dev`).
- Tests (no window): `AUD_GOLDEN_DRIVE=/tmp/golden-drive cargo test --release`.
- `CARGO_TARGET_DIR=../../core/target` reuses the DuckDB already compiled for `core/`
  (first DuckDB compile is ~18 minutes on 2 cores).
- Linux build needs: libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev
  libayatana-appindicator3-dev patchelf. Build the release AppImage on Ubuntu 22.04.
- Icons in `icons/` are placeholders; replace with `npx tauri icon your-logo.png`.
