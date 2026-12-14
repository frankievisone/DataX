import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

// The app is fully offline: no CDN assets, no remote fonts, no analytics.
// `npm run dev` serves the UI with the mock backend (src/api/mock.ts) for browser work;
// inside Tauri the real backend (src/api/tauri.ts) is used.
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  build: { target: "es2022", sourcemap: false },
  test: { environment: "jsdom", globals: true, setupFiles: ["./src/setupTests.ts"] },
});
