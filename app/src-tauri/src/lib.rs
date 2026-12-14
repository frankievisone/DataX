//! Tauri shell: wraps `api.rs` as commands, runs the auto-lock timer, emits events.
//! Every command name and shape follows docs/app-api.md and app/ui/src/api/tauri.ts.

pub mod api;

use api::{ApiResult, AppState};
use audience_core::drives::FoundDrive;
use audience_core::session::Session;
use audience_core::store::{Audience, SavedAudience};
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
fn list_places(st: State<'_, AppState>, entity: String, level: String, parent: Option<String>) -> ApiResult<Vec<api::TraitHit>> {
    api::list_places(&st, &entity, &level, parent.as_deref())
}

#[tauri::command(async)]
fn count(st: State<'_, AppState>, audience: Audience) -> ApiResult<api::CountResult> {
    api::count(&st, &audience)
}

#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
fn preview(st: State<'_, AppState>, audience: Audience, limit: Option<usize>, offset: Option<usize>, sort: Option<String>, desc: Option<bool>, reveal: Option<bool>) -> ApiResult<api::PreviewResult> {
    api::preview(&st, &audience, &api::PreviewOpts { limit, offset, sort, desc, reveal })
}

#[tauri::command(async)]
fn export(app: tauri::AppHandle, st: State<'_, AppState>, audience: Audience, label: String, path: Option<String>, max_identifiers: Option<usize>) -> ApiResult<api::ExportResult> {
    api::export(&st, &audience, &label, path.as_deref(), max_identifiers, |done, total| {
        let _ = app.emit("export_progress", ProgressEvent { done, total });
    })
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

pub fn run() {
    let args: Vec<String> = std::env::args().collect();
    let drive_arg = api::parse_drive_arg(&args);
    let app_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.to_path_buf()));

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::new(Session::default(), drive_arg, app_dir))
        .setup(|app| {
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
            find_drives, unlock, lock, info, search_traits, list_places, count, preview, export,
            optout_add, optout_list, saved_list, saved_put, saved_delete
        ])
        .run(tauri::generate_context!())
        .expect("error while running Audience Search");
}
