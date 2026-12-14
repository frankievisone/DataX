# Audience Search UI

React + TypeScript (Vite). In the desktop app it talks to the Rust core through Tauri
commands (`src/api/tauri.ts`); in a plain browser it uses an in-memory mock with fake data
(`src/api/mock.ts`), so screens can be built without the drive.

```bash
npm install
npm run dev            # http://localhost:1420, mock data, passphrase: demo
npm test               # builder/masking vs Python cases + end-to-end flows
npm run build && npm run check:offline
```

Contract with the core: `docs/app-api.md`. Screen behaviour: `docs/ui-screens.md`.
