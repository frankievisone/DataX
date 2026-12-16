// Real backend: Tauri commands implemented by the Rust core (docs/app-api.md).
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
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
  traitCategories: (entity) => call("trait_categories", { entity }),
  browseTraits: (entity, domain, opts = {}) => call("browse_traits", { entity, domain, ...opts }),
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
  cancelExport: () => call("cancel_export"),
  changePassphrase: (current, next) => call("change_passphrase", { current, new: next }),
  insight: (audience) => call("insight", { audience }),
  insightExport: (audience, label, path) => call("insight_export", { audience, label, path: path ?? null }),
  optoutAdd: (entity, kind, value) => call("optout_add", { entity, kind, value }),
  optoutAddPerson: (firstName, lastName, zip5) => call("optout_add_person", { firstName, lastName, zip5 }),
  optoutImport: (entity, csvPath) => call("optout_import", { entity, csvPath }),
  optoutList: () => call("optout_list"),
  optoutRemove: (index, addedAt, reason) => call("optout_remove", { index, addedAt, reason }),
  deleteExports: (files) => call("delete_exports", { files }),
  idleLeft: () => call("idle_left"),
  keepAlive: () => call("keep_alive"),
  exportLog: (limit = 100) => call("export_log", { limit }),
  revealExport: (path) => call("reveal_export", { path }),
  pickCsvFile: async () => {
    const r = await open({ multiple: false, directory: false, filters: [{ name: "CSV", extensions: ["csv"] }] });
    return typeof r === "string" ? r : null;
  },
  pickExportPath: async (defaultName) => (await save({ defaultPath: defaultName, filters: [{ name: "CSV", extensions: ["csv"] }] })) ?? null,
  savedList: () => call("saved_list"),
  savedPut: (name, audience) => call("saved_put", { name, audience }),
  savedDelete: (name) => call("saved_delete", { name }),
  savedMeta: (name, note, folder, layout) => call("saved_meta", { name, note, folder, layout }),
  presetList: () => call("preset_list"),
  presetPut: (name, entity, settings) => call("preset_put", { name, entity, settings }),
  presetDelete: (name) => call("preset_delete", { name }),
  optoutLog: (limit = 100) => call("optout_log", { limit }),
  onLocked: (handler) => {
    let un: (() => void) | undefined;
    listen<{ reason: LockReason }>("locked", (e) => handler(e.payload.reason)).then((f) => (un = f));
    return () => un?.();
  },
};
