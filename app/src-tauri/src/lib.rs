//! Tauri shell: wraps `api.rs` as commands, runs the auto-lock timer, emits events.
//! Every command name and shape follows docs/app-api.md and app/ui/src/api/tauri.ts.

pub mod api;

use api::{ApiResult, AppState};
use audience_core::drives::FoundDrive;
use audience_core::session::Session;
use audience_core::store::{Audience, ExportPreset, SavedAudience};
use std::time::Duration;
use tauri::{Emitter, Manager, State};

#[derive(Clone, serde::Serialize)]
struct LockedEvent {
    reason: &'static str,
}

#[derive(Clone, serde::Serialize)]
struct ProgressEvent {
    done: u64,
    total: u64,
}

// `async` runs each command off the UI thread, so a long export never freezes the window.

#[tauri::command(async)]
fn find_drives(st: State<'_, AppState>) -> Vec<FoundDrive> {
    api::find_drives(&st)
}

#[tauri::command(async)]
fn unlock(st: State<'_, AppState>, drive: String, passphrase: String) -> ApiResult<api::Info> {
    api::unlock(&st, &drive, &passphrase)
}

#[tauri::command(async)]
fn lock(app: tauri::AppHandle, st: State<'_, AppState>) {
    api::lock(&st);
    let _ = app.emit("locked", LockedEvent { reason: "user" });
}

#[tauri::command(async)]
fn info(st: State<'_, AppState>) -> ApiResult<api::Info> {
    api::info(&st)
}

#[tauri::command(async)]
fn search_traits(st: State<'_, AppState>, entity: String, query: String, limit: Option<usize>, include_geo: Option<bool>) -> ApiResult<Vec<api::TraitHit>> {
    api::search_traits(&st, &entity, &query, limit, include_geo)
}

#[tauri::command(async)]
fn trait_categories(st: State<'_, AppState>, entity: String) -> ApiResult<serde_json::Value> {
    api::trait_categories(&st, &entity)
}

#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
fn browse_traits(st: State<'_, AppState>, entity: String, domain: String, name: Option<String>, filter: Option<String>,
                 sort: Option<String>, offset: Option<usize>, limit: Option<usize>) -> ApiResult<serde_json::Value> {
    api::browse_traits(&st, &entity, &domain, &api::BrowseArgs { name, filter, sort, offset, limit })
}

#[tauri::command(async)]
fn list_places(st: State<'_, AppState>, entity: String, level: String, parent: Option<String>) -> ApiResult<Vec<api::TraitHit>> {
    api::list_places(&st, &entity, &level, parent.as_deref())
}

#[tauri::command(async)]
fn count(st: State<'_, AppState>, audience: Audience) -> ApiResult<api::CountResult> {
    api::count(&st, &audience)
}

#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
fn preview(st: State<'_, AppState>, audience: Audience, limit: Option<usize>, offset: Option<usize>, sort: Option<String>, desc: Option<bool>, reveal: Option<bool>, matched: Option<bool>) -> ApiResult<api::PreviewResult> {
    api::preview(&st, &audience, &api::PreviewOpts { limit, offset, sort, desc, reveal, matched })
}

#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
fn export(app: tauri::AppHandle, st: State<'_, AppState>, audience: Audience, label: String, path: Option<String>,
          columns: Option<Vec<String>>, max_identifiers: Option<usize>, layout: Option<String>,
          split_rows: Option<u64>, data_sheet: Option<bool>) -> ApiResult<api::ExportResult> {
    let args = api::ExportArgs { columns, max_identifiers, layout, split_rows, data_sheet };
    api::export_with(&st, &audience, &label, path.as_deref(), &args, |done, total| {
        let _ = app.emit("export_progress", ProgressEvent { done, total });
    })
}

// Not async-queued behind the export: runs on its own and only flips a flag.
#[tauri::command(async)]
fn cancel_export(st: State<'_, AppState>) -> bool {
    api::cancel_export(&st)
}

#[tauri::command(async)]
fn change_passphrase(st: State<'_, AppState>, current: String, new: String) -> ApiResult<()> {
    api::change_passphrase(&st, &current, &new)
}

#[tauri::command(async)]
fn insight(st: State<'_, AppState>, audience: Audience) -> ApiResult<serde_json::Value> {
    api::insight(&st, &audience)
}

#[tauri::command(async)]
fn insight_export(st: State<'_, AppState>, audience: Audience, label: String, path: Option<String>) -> ApiResult<api::InsightExport> {
    api::insight_export(&st, &audience, &label, path.as_deref())
}

#[tauri::command(async)]
fn optout_add(st: State<'_, AppState>, entity: String, kind: String, value: String) -> ApiResult<api::Matched> {
    api::optout_add(&st, &entity, &kind, &value)
}

#[tauri::command(async)]
fn optout_list(st: State<'_, AppState>) -> ApiResult<api::OptOutList> {
    api::optout_list(&st)
}

#[tauri::command(async)]
fn optout_add_person(st: State<'_, AppState>, first_name: String, last_name: String, zip5: String) -> ApiResult<api::Matched> {
    api::optout_add_person(&st, &first_name, &last_name, &zip5)
}

#[tauri::command(async)]
fn optout_import(st: State<'_, AppState>, entity: String, csv_path: String) -> ApiResult<api::Imported> {
    api::optout_import(&st, &entity, &csv_path)
}

#[tauri::command(async)]
fn export_log(st: State<'_, AppState>, limit: Option<usize>) -> ApiResult<Vec<serde_json::Value>> {
    api::export_log(&st, limit)
}

#[tauri::command(async)]
fn reveal_export(st: State<'_, AppState>, path: String) -> ApiResult<()> {
    let p = api::check_reveal(&st, &path)?;
    tauri_plugin_opener::reveal_item_in_dir(p)
        .map_err(|e| api::ApiError { code: "INTERNAL", message: format!("Could not open the folder: {e}") })
}

#[tauri::command(async)]
fn optout_remove(st: State<'_, AppState>, index: usize, added_at: String, reason: String) -> ApiResult<api::Restored> {
    api::optout_remove(&st, index, &added_at, &reason)
}

#[tauri::command(async)]
fn delete_exports(st: State<'_, AppState>, files: Vec<String>) -> ApiResult<api::Deleted> {
    api::delete_exports(&st, &files)
}

// async: never on the main thread, even while a long export holds the session.
#[tauri::command(async)]
fn idle_left(st: State<'_, AppState>) -> Option<u64> {
    api::idle_left(&st)
}

#[tauri::command(async)]
fn keep_alive(st: State<'_, AppState>) -> ApiResult<()> {
    api::keep_alive(&st)
}

#[tauri::command(async)]
fn saved_list(st: State<'_, AppState>) -> ApiResult<Vec<SavedAudience>> {
    api::saved_list(&st)
}

#[tauri::command(async)]
fn saved_put(st: State<'_, AppState>, name: String, audience: Audience) -> ApiResult<()> {
    api::saved_put(&st, &name, &audience)
}

#[tauri::command(async)]
fn saved_delete(st: State<'_, AppState>, name: String) -> ApiResult<bool> {
    api::saved_delete(&st, &name)
}

#[tauri::command(async)]
fn saved_meta(st: State<'_, AppState>, name: String, note: Option<String>, folder: Option<String>, layout: Option<serde_json::Value>) -> ApiResult<()> {
    api::saved_meta(&st, &name, note.as_deref(), folder.as_deref(), layout.as_ref())
}

#[tauri::command(async)]
fn preset_list(st: State<'_, AppState>) -> ApiResult<Vec<ExportPreset>> {
    api::preset_list(&st)
}

#[tauri::command(async)]
fn preset_put(st: State<'_, AppState>, name: String, entity: String, settings: serde_json::Value) -> ApiResult<()> {
    api::preset_put(&st, &name, &entity, &settings)
}

#[tauri::command(async)]
fn preset_delete(st: State<'_, AppState>, name: String) -> ApiResult<bool> {
    api::preset_delete(&st, &name)
}

#[tauri::command(async)]
fn optout_log(st: State<'_, AppState>, limit: Option<usize>) -> ApiResult<Vec<serde_json::Value>> {
    api::optout_log(&st, limit)
}

pub fn run() {
    let args: Vec<String> = std::env::args().collect();
    let drive_arg = api::parse_drive_arg(&args);
    let app_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.to_path_buf()));

    let webview_dir = api::webview_data_dir(drive_arg.as_deref(), app_dir.as_deref());

    #[cfg(target_os = "linux")]
    if std::env::var_os("GST_REGISTRY").is_none() {
        let reg = api::gst_registry_path(webview_dir.as_deref());
        if let Some(parent) = reg.parent().filter(|p| *p != std::path::Path::new("/dev")) {
            let _ = std::fs::create_dir_all(parent);
        }
        #[allow(unused_unsafe)]
        // SAFETY: still single-threaded: no window, runtime or thread exists yet.
        unsafe { std::env::set_var("GST_REGISTRY", &reg) };
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        // Used only from Rust (reveal_export); the UI is granted no opener permission.
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::new(Session::default(), drive_arg, app_dir))
        .setup(move |app| {
            // The window is made here rather than in tauri.conf.json so that its web view
            // keeps its files on the drive (incognito alone still leaves a profile folder
            // with WebKitGTK and WebView2).
            let mut window = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::default())
                .title("DataX")
                .inner_size(1320.0, 880.0)
                .min_inner_size(720.0, 540.0)
                .center()
                .incognito(true)
                // Defence in depth on top of the CSP: never leave the app's own pages, never
                // open a second window.
                .on_navigation(|url| {
                    let ok = api::navigation_allowed(url.scheme(), url.host_str(), url.port(), cfg!(debug_assertions));
                    if !ok {
                        eprintln!("blocked navigation away from the app");
                    }
                    ok
                })
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny);
            if let Some(dir) = webview_dir.as_ref().filter(|d| std::fs::create_dir_all(d).is_ok()) {
                window = window.data_directory(dir.clone());
            }
            window.build()?;

            // Auto-lock: every 30 s, lock if idle 15 min or the drive was removed, and tell the UI.
            let handle = app.handle().clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(Duration::from_secs(30));
                let st = handle.state::<AppState>();
                if let Some(r) = api::check_lock(&st) {
                    let _ = handle.emit("locked", LockedEvent { reason: api::reason_str(r) });
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            find_drives, unlock, lock, info, search_traits, trait_categories, browse_traits, list_places, count, preview, export,
            optout_add, optout_add_person, optout_import, optout_list, saved_list, saved_put, saved_delete,
            export_log, reveal_export, insight, insight_export, cancel_export, change_passphrase,
            optout_remove, delete_exports, idle_left, keep_alive,
            saved_meta, preset_list, preset_put, preset_delete, optout_log
        ])
        .run(tauri::generate_context!())
        .expect("error while running DataX");
}
