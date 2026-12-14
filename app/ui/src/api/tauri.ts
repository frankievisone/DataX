// Real backend: Tauri commands implemented by the Rust core (docs/app-api.md).
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ApiError, type Api, type ErrorCode, type LockReason } from "./types";

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    const body = e as { code?: ErrorCode; message?: string };
    throw new ApiError(body?.code ?? "INTERNAL", body?.message ?? String(e));
  }
}

export const tauriApi: Api = {
  findDrives: () => call("find_drives"),
  unlock: (drive, passphrase) => call("unlock", { drive, passphrase }),
  lock: () => call("lock"),
  info: () => call("info"),
  searchTraits: (entity, query, limit = 15, includeGeo = true) =>
    call("search_traits", { entity, query, limit, includeGeo }),
  listPlaces: (entity, level, parent) => call("list_places", { entity, level, parent }),
  count: (audience) => call("count", { audience }),
  preview: (audience, opts) => call("preview", { audience, ...opts }),
  export: async (audience, opts, onProgress) => {
    const un = onProgress
      ? await listen<{ done: number; total: number }>("export_progress", (e) => onProgress(e.payload.done, e.payload.total))
      : undefined;
    try {
      return await call("export", { audience, ...opts });
    } finally {
      un?.();
    }
  },
  optoutAdd: (entity, kind, value) => call("optout_add", { entity, kind, value }),
  optoutList: () => call("optout_list"),
  savedList: () => call("saved_list"),
  savedPut: (name, audience) => call("saved_put", { name, audience }),
  savedDelete: (name) => call("saved_delete", { name }),
  onLocked: (handler) => {
    let un: (() => void) | undefined;
    listen<{ reason: LockReason }>("locked", (e) => handler(e.payload.reason)).then((f) => (un = f));
    return () => un?.();
  },
};
