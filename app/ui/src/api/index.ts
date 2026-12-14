import { mockApi } from "./mock";
import { tauriApi } from "./tauri";
import type { Api } from "./types";

/** Inside the Tauri app use the Rust core; in a plain browser (`npm run dev`) use the mock. */
export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
export const api: Api = isTauri ? tauriApi : mockApi;
export * from "./types";
