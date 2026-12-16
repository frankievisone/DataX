//! Every app command against the golden drive, without a window.
//! Run: AUD_GOLDEN_DRIVE=/tmp/golden-drive cargo test --release
//! The drive is copied to a temp folder first, because opt-outs and saved audiences write to it.

use audience_core::session::Session;
use audience_core::store::{Audience, Entity};
use audience_search_app::api::{self, AppState, PreviewOpts};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::time::Duration;

fn answers() -> Value {
    let p = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/golden/answers.json");
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for e in std::fs::read_dir(from).unwrap() {
        let e = e.unwrap();
        let t = to.join(e.file_name());
        if e.file_type().unwrap().is_dir() { copy_dir(&e.path(), &t) } else { std::fs::copy(e.path(), &t).unwrap(); }
    }
}

/// Fresh copy of the golden drive, or None (test skipped) when AUD_GOLDEN_DRIVE is unset.
fn drive(name: &str) -> Option<PathBuf> {
    let src = PathBuf::from(std::env::var("AUD_GOLDEN_DRIVE").ok()?);
    let dst = std::env::temp_dir().join(format!("aud-app-test-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dst);
    copy_dir(&src, &dst);
    Some(dst)
}

fn audience(a: &Value) -> Audience {
    Audience {
        entity: Entity::parse(a["entity"].as_str().unwrap()).unwrap(),
        expr: a["expr"].as_str().map(String::from),
        employer_expr: a["employer_expr"].as_str().map(String::from),
    }
}

fn state(d: &Path) -> AppState {
    AppState::new(Session::new(Duration::from_secs(900)), Some(d.to_path_buf()), None)
}

#[test]
fn drive_arg_parsing() {
    let a = |v: &[&str]| api::parse_drive_arg(&v.iter().map(|s| s.to_string()).collect::<Vec<_>>());
    assert_eq!(a(&["app", "--drive", "/x/AUDIENCE"]), Some(PathBuf::from("/x/AUDIENCE")));
    assert_eq!(a(&["app", "--drive=E:\\AUDIENCE"]), Some(PathBuf::from("E:\\AUDIENCE")));
    assert_eq!(a(&["app", "--appimage-extract-and-run"]), None);
    assert_eq!(a(&["app", "--drive"]), None);
}

#[test]
fn labels_and_dates() {
    assert_eq!(api::safe_label("Ohio homeowners!"), "Ohio-homeowners");
    assert_eq!(api::safe_label("  ///  "), "audience");
    let t = api::today();
    assert_eq!(t.len(), 10);
    assert!(t.starts_with("20") && &t[4..5] == "-" && &t[7..8] == "-");
}

#[test]
fn locked_until_unlocked_and_errors_have_codes() {
    let Some(d) = drive("lock") else { return };
    let st = state(&d);
    // Before unlock every data command answers LOCKED.
    assert_eq!(api::info(&st).unwrap_err().code, "LOCKED");
    assert_eq!(api::saved_list(&st).unwrap_err().code, "LOCKED");
    // The --drive argument is found first.
    let found = api::find_drives(&st);
    assert_eq!(found.first().map(|f| f.path.clone()), Some(d.clone()));
    // Wrong passphrase.
    assert_eq!(api::unlock(&st, d.to_str().unwrap(), "nope").unwrap_err().code, "WRONG_PASSPHRASE");
    // Missing drive.
    assert_eq!(api::unlock(&st, "/definitely/not/here", "x").unwrap_err().code, "DRIVE_NOT_FOUND");
    // Right passphrase.
    let info = api::unlock(&st, d.to_str().unwrap(), answers()["passphrase"].as_str().unwrap()).unwrap();
    assert!(info.people > 0 && info.synthetic);
    // Bad input comes back as codes, not crashes.
    let bad = Audience { entity: Entity::Person, expr: Some("no.such.trait".into()), employer_expr: None };
    assert_eq!(api::count(&st, &bad).unwrap_err().code, "UNKNOWN_TRAIT");
    let bad = Audience { entity: Entity::Person, expr: Some("(".into()), employer_expr: None };
    assert_eq!(api::count(&st, &bad).unwrap_err().code, "BAD_EXPRESSION");
    assert_eq!(api::search_traits(&st, "planet", "x", None, None).unwrap_err().code, "INVALID");
    // Lock ends it.
    api::lock(&st);
    assert_eq!(api::info(&st).unwrap_err().code, "LOCKED");
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn golden_answers_through_the_app_commands() {
    let Some(d) = drive("golden") else { return };
    let st = state(&d);
    let ans = answers();
    api::unlock(&st, d.to_str().unwrap(), ans["passphrase"].as_str().unwrap()).unwrap();

    for a in ans["audiences"].as_array().unwrap() {
        let aud = audience(a);
        let c = api::count(&st, &aud).unwrap();
        assert_eq!(c.count, a["count"].as_u64().unwrap(), "{}", a["description"]);
        assert_eq!(c.description, a["description"].as_str().unwrap());
        let r = c.reach.expect("reach on a current drive");
        assert_eq!(serde_json::json!({"email": r.email, "phone": r.phone}), a["reach"], "{} reach", a["description"]);
        // Preview: masked by default, total matches, column order kept.
        let p = api::preview(&st, &aud, &PreviewOpts { limit: Some(10), ..Default::default() }).unwrap();
        assert_eq!(p.total, c.count);
        if let Some(row) = p.rows.first() {
            assert_eq!(p.columns, row.keys().cloned().collect::<Vec<_>>());
            if let Some(Value::String(e)) = row.get("email_1") { assert!(e.contains('*'), "email not masked: {e}"); }
            if let Some(Value::String(ph)) = row.get("phone_1") { assert!(ph.contains('*'), "phone not masked"); }
        }
    }

    // The app searches with the drive's embedding model (the answer-key drive has the stand-in).
    for s in ans["model_searches"].as_array().unwrap() {
        let hits = api::search_traits(&st, s["entity"].as_str().unwrap(), s["query"].as_str().unwrap(), Some(10), s["include_geo"].as_bool()).unwrap();
        let codes: Vec<&str> = hits.iter().map(|h| h.code.as_str()).collect();
        let want: Vec<&str> = s["codes"].as_array().unwrap().iter().map(|c| c.as_str().unwrap()).collect();
        assert_eq!(codes, want, "search {}", s["query"]);
    }

    for p in ans["places"].as_array().unwrap() {
        let hits = api::list_places(&st, p["entity"].as_str().unwrap(), p["level"].as_str().unwrap(), p["parent"].as_str()).unwrap();
        let codes: Vec<&str> = hits.iter().map(|h| h.code.as_str()).collect();
        let want: Vec<&str> = p["codes"].as_array().unwrap().iter().map(|c| c.as_str().unwrap()).collect();
        assert_eq!(codes, want);
    }

    for e in ["person", "business"] {
        assert_eq!(api::trait_categories(&st, e).unwrap(), ans["categories"][e]);
    }
    for b in ans["browses"].as_array().unwrap() {
        let a = &b["args"];
        let args = api::BrowseArgs {
            name: a["name"].as_str().map(String::from), filter: a["filter"].as_str().map(String::from),
            sort: a["sort"].as_str().map(String::from), offset: a["offset"].as_u64().map(|v| v as usize),
            limit: a["limit"].as_u64().map(|v| v as usize),
        };
        assert_eq!(api::browse_traits(&st, a["entity"].as_str().unwrap(), a["domain"].as_str().unwrap(), &args).unwrap(), b["result"]);
    }
    let bad = api::browse_traits(&st, "person", "geo", &api::BrowseArgs::default()).unwrap_err();
    assert_eq!(bad.code, "INVALID");

    // Exports: byte-identical to the Python reference, default path on the drive, progress events fire.
    for x in ans["exports"].as_array().unwrap() {
        let a = &ans["audiences"][x["audience_index"].as_u64().unwrap() as usize];
        let mut events = 0;
        let columns: Option<Vec<String>> = x["columns"].as_array()
            .map(|c| c.iter().map(|v| v.as_str().unwrap().to_string()).collect());
        let k = x["max_identifiers"].as_u64().map(|v| v as usize);
        let r = api::export(&st, &audience(a), "Golden test!", None, columns.as_deref(), k.or(Some(3)), |_, _| events += 1).unwrap();
        assert_eq!(r.rows, x["rows"].as_u64().unwrap());
        assert!(r.path.contains("exports") && r.path.ends_with(&format!("Golden-test-{}.csv", api::today())), "{}", r.path);
        assert!(events >= 1);
        let digest: String = Sha256::digest(std::fs::read(&r.path).unwrap()).iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(digest, x["sha256"].as_str().unwrap());
    }
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn saved_and_optouts_round_trip_and_survive_relock() {
    let Some(d) = drive("saved") else { return };
    let st = state(&d);
    let ans = answers();
    let pass = ans["passphrase"].as_str().unwrap();
    api::unlock(&st, d.to_str().unwrap(), pass).unwrap();

    let a = &ans["audiences"][2];
    api::saved_put(&st, "Test audience", &audience(a)).unwrap();
    assert!(api::saved_list(&st).unwrap().iter().any(|s| s.name == "Test audience"));

    // Opt out the first previewed person by email (revealed, since masked can't match).
    let aud = audience(&ans["audiences"][0]);
    let before = api::count(&st, &aud).unwrap().count;
    let p = api::preview(&st, &aud, &PreviewOpts { limit: Some(1), reveal: Some(true), ..Default::default() }).unwrap();
    let email = p.rows[0]["email_1"].as_str().unwrap().to_string();
    assert_eq!(api::optout_add(&st, "person", "email", &email).unwrap().matched, 1);
    assert_eq!(api::count(&st, &aud).unwrap().count, before - 1);
    let list = api::optout_list(&st).unwrap();
    assert_eq!(list.total, 1);
    assert!(list.entries[0].matched && list.entries[0].value_masked.contains('*'));
    assert!(!list.entries[0].value_masked.contains(&email));
    assert_eq!(api::info(&st).unwrap().opt_outs, 1);

    // Lock and unlock: both persisted (encrypted on the drive).
    api::lock(&st);
    api::unlock(&st, d.to_str().unwrap(), pass).unwrap();
    assert_eq!(api::count(&st, &aud).unwrap().count, before - 1);
    assert!(api::saved_delete(&st, "Test audience").unwrap());
    assert!(!api::saved_list(&st).unwrap().iter().any(|s| s.name == "Test audience"));
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn optout_by_name_csv_import_export_log_and_reveal() {
    let Some(d) = drive("optout2") else { return };
    let _ = std::fs::remove_file(d.join("data").join("optouts.enc"));
    let st = state(&d);
    let ans = answers();
    let dir = d.join("work");
    std::fs::create_dir_all(&dir).unwrap();
    // Locked: every new command refuses with LOCKED.
    assert_eq!(api::export_log(&st, None).unwrap_err().code, "LOCKED");
    assert_eq!(api::optout_add_person(&st, "a", "b", "12345").unwrap_err().code, "LOCKED");
    assert_eq!(api::check_reveal(&st, "/x.csv").unwrap_err().code, "LOCKED");
    api::unlock(&st, d.to_str().unwrap(), ans["passphrase"].as_str().unwrap()).unwrap();
    let everyone = audience(&ans["audiences"][0]);

    for step in ans["optouts"].as_array().unwrap() {
        let s = |k: &str| step[k].as_str().unwrap();
        let matched = if s("kind") == "name" {
            api::optout_add_person(&st, s("first_name"), s("last_name"), s("zip5")).unwrap().matched
        } else {
            let p = dir.join("optouts.csv");
            std::fs::write(&p, s("csv")).unwrap();
            let r = api::optout_import(&st, "person", p.to_str().unwrap()).unwrap();
            assert_eq!(r.rows as u64, step["rows"].as_u64().unwrap());
            r.matched
        };
        assert_eq!(matched as u64, step["matched"].as_u64().unwrap());
        assert_eq!(api::count(&st, &everyone).unwrap().count, step["count_after"].as_u64().unwrap());
    }
    let names: Vec<_> = api::optout_list(&st).unwrap().entries.into_iter().filter(|e| e.kind == "name").collect();
    assert!(names.iter().all(|e| e.value_masked == "(name)"), "names are never shown in the list");
    assert_eq!(api::optout_add_person(&st, "", "x", "1").unwrap_err().code, "INVALID");
    assert_eq!(api::optout_import(&st, "person", "/no/such/file.csv").unwrap_err().code, "INVALID");

    // Export into a picked folder gets the default name; a non-CSV name is refused.
    let r = api::export(&st, &audience(&ans["audiences"][2]), "Picked folder", Some(dir.to_str().unwrap()), None, Some(1), |_, _| {}).unwrap();
    assert!(r.path.ends_with(&format!("Picked-folder-{}.csv", api::today())), "{}", r.path);
    let bad = dir.join("x.txt");
    assert_eq!(api::export(&st, &everyone, "x", Some(bad.to_str().unwrap()), None, None, |_, _| {}).unwrap_err().code, "INVALID");
    let cols = vec!["nope".to_string()];
    assert_eq!(api::export(&st, &everyone, "x", None, Some(&cols), None, |_, _| {}).unwrap_err().code, "INVALID");

    let log = api::export_log(&st, Some(1)).unwrap();
    assert_eq!(log.len(), 1);
    assert_eq!(log[0]["rows"], r.rows);
    assert!(r.data_sheet.as_deref().is_some_and(|p| p.ends_with("-datasheet.txt") && std::path::Path::new(p).is_file()));

    // Layouts, split files, no data sheet; every layout listed in info.
    let info = api::info(&st).unwrap();
    let names: Vec<&str> = info.export_layouts.iter().map(|l| l.name.as_str()).collect();
    assert_eq!(names, ["standard", "emails", "phones", "mailing", "meta", "google", "maids_meta", "maids_google"]);
    let maid = info.export_layouts.iter().find(|l| l.name == "maids_meta").unwrap();
    assert_eq!((maid.entities.clone(), maid.needs.as_deref()), (vec!["person".to_string()], Some("maid")));
    assert_eq!(info.contact_kinds.as_deref(), Some(&["email".to_string(), "maid".to_string(), "phone".to_string()][..]));
    let split_dir = dir.join("split");
    std::fs::create_dir_all(&split_dir).unwrap();
    let args = api::ExportArgs { layout: Some("emails".into()), split_rows: Some(25), data_sheet: Some(false), ..Default::default() };
    let r2 = api::export_with(&st, &audience(&ans["audiences"][2]), "Split", Some(split_dir.to_str().unwrap()), &args, |_, _| {}).unwrap();
    assert!(r2.paths.len() > 1 && r2.data_sheet.is_none(), "{r2:?}");
    assert!(r2.paths[0].ends_with(&format!("Split-{}-001.csv", api::today())));
    let lines: usize = r2.paths.iter().map(|p| std::fs::read_to_string(p).unwrap().lines().count() - 1).sum();
    assert_eq!(lines as u64, r2.rows);
    let bad_layout = api::ExportArgs { layout: Some("fax".into()), ..Default::default() };
    assert_eq!(api::export_with(&st, &everyone, "x", None, &bad_layout, |_, _| {}).unwrap_err().code, "INVALID");
    assert!(api::check_reveal(&st, &r2.paths[1]).is_ok());

    // Insight through the app: same as the answer key; the CSV sheet lands in exports/.
    let a2 = audience(&ans["audiences"][2]);
    assert_eq!(api::insight(&st, &a2).unwrap(), ans["insights"][2]);
    let ie = api::insight_export(&st, &a2, "Ohio", None).unwrap();
    assert!(ie.path.ends_with(&format!("Ohio-insight-{}.csv", api::today())) && ie.rows > 0, "{ie:?}");
    assert!(api::check_reveal(&st, &ie.path).is_ok());
    assert!(api::check_reveal(&st, &r.path).is_ok());
    assert_eq!(api::check_reveal(&st, d.join("data").join("keyinfo.json").to_str().unwrap()).unwrap_err().code, "INVALID");
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn webview_files_go_to_the_drive() {
    use audience_search_app::api::webview_data_dir;
    let root = std::env::temp_dir().join(format!("aud-webview-{}", std::process::id()));
    let drive = root.join("T7").join("AUDIENCE");
    std::fs::create_dir_all(drive.join("data")).unwrap();
    std::fs::write(drive.join("data").join("audience.duckdb"), b"x").unwrap();
    let app_dir = drive.join("app").join("windows");
    std::fs::create_dir_all(&app_dir).unwrap();
    let want = Some(drive.join("tmp").join("webview"));
    assert_eq!(webview_data_dir(Some(&drive), None), want); // --drive
    assert_eq!(webview_data_dir(None, Some(&app_dir)), want); // running from the drive
    assert_eq!(webview_data_dir(Some(&root), Some(&root)), None); // neither: web view default
    // GStreamer's plugin cache follows the web view onto the drive, or goes nowhere.
    assert_eq!(api::gst_registry_path(want.as_deref()), drive.join("tmp").join("gstreamer").join("registry.bin"));
    assert_eq!(api::gst_registry_path(None), PathBuf::from("/dev/null"));
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn window_never_leaves_the_app() {
    let ok = api::navigation_allowed;
    assert!(ok("tauri", Some("localhost"), None, false));
    assert!(ok("http", Some("tauri.localhost"), None, false));
    assert!(ok("https", Some("tauri.localhost"), None, false));
    assert!(ok("http", Some("localhost"), Some(1420), true));
    assert!(!ok("http", Some("localhost"), Some(1420), false), "dev server only in debug builds");
    assert!(!ok("http", Some("localhost"), Some(8080), true));
    assert!(!ok("https", Some("example.com"), None, false));
    assert!(!ok("file", None, None, false));
    assert!(!ok("data", None, None, false));
    assert!(!ok("tauri", Some("evil"), None, false));
}

#[test]
fn cancel_export_change_passphrase_and_matched_rows() {
    let Some(d) = drive("cancel") else { return };
    let pass = answers()["passphrase"].as_str().unwrap().to_string();
    let st = state(&d);
    assert!(!api::cancel_export(&st), "nothing to cancel while locked");
    api::unlock(&st, d.to_str().unwrap(), &pass).unwrap();
    let everyone = Audience { entity: Entity::Person, expr: None, employer_expr: None };

    // Cancel from the progress callback, as the UI's button does between batches.
    let args = api::ExportArgs { split_rows: Some(50), ..Default::default() };
    let err = api::export_with(&st, &everyone, "stopped", None, &args, |_, _| { api::cancel_export(&st); }).unwrap_err();
    assert_eq!(err.code, "CANCELLED", "{}", err.message);
    let left: Vec<_> = std::fs::read_dir(d.join("exports")).map(|r| r.flatten().map(|e| e.file_name()).collect()).unwrap_or_default();
    assert!(left.is_empty(), "{left:?}");
    // The next export is not stopped by the old request.
    let ok = api::export_with(&st, &everyone, "kept", None, &api::ExportArgs::default(), |_, _| {}).unwrap();
    assert!(ok.rows > 0);
    assert!(!api::cancel_export(&st), "no export running now");
    assert!(api::count(&st, &everyone).unwrap().count > 0, "a late cancel stops nothing else");

    // Matched rules: hidden from the column list, present per row.
    let aud = Audience { entity: Entity::Person, expr: Some("geo.state=OH AND household.is_home_owner=true".into()), employer_expr: None };
    let p = api::preview(&st, &aud, &PreviewOpts { limit: Some(5), matched: Some(true), ..Default::default() }).unwrap();
    assert!(!p.columns.iter().any(|c| c.starts_with('_')));
    assert!(p.rows.iter().all(|r| r["_matched"].as_array().unwrap().len() == 2));

    // Passphrase change: wrong current one refused with a clear message; new one works.
    let e = api::change_passphrase(&st, "nope", "a long new passphrase").unwrap_err();
    assert_eq!((e.code, e.message.as_str()), ("WRONG_PASSPHRASE", "The current passphrase is not right"));
    assert_eq!(api::change_passphrase(&st, &pass, "short").unwrap_err().code, "INVALID");
    api::change_passphrase(&st, &pass, "a long new passphrase").unwrap();
    assert!(api::info(&st).is_ok(), "still unlocked after the change");
    api::lock(&st);
    assert_eq!(api::unlock(&st, d.to_str().unwrap(), &pass).unwrap_err().code, "WRONG_PASSPHRASE");
    let info = api::unlock(&st, d.to_str().unwrap(), "a long new passphrase").unwrap();
    assert!(!info.app_version.is_empty() && info.drive.ends_with(d.file_name().unwrap().to_str().unwrap()));
}

#[test]
fn optout_remove_delete_exports_and_idle_warning() {
    let Some(d) = drive("remove") else { return };
    let _ = std::fs::remove_file(d.join("data").join("optouts.enc"));
    let pass = answers()["passphrase"].as_str().unwrap().to_string();
    let st = state(&d);
    // Locked: no time left to report, and nothing to do.
    assert_eq!(api::idle_left(&st), None);
    assert_eq!(api::keep_alive(&st).unwrap_err().code, "LOCKED");
    assert_eq!(api::optout_remove(&st, 0, "x", "y").unwrap_err().code, "LOCKED");
    assert_eq!(api::delete_exports(&st, &["x.csv".into()]).unwrap_err().code, "LOCKED");
    api::unlock(&st, d.to_str().unwrap(), &pass).unwrap();
    let left = api::idle_left(&st).unwrap();
    assert!(left > 890 && left <= 900, "{left}");
    api::keep_alive(&st).unwrap();

    // Opt out by email, then take it back through the list's index and time.
    let everyone = Audience { entity: Entity::Person, expr: None, employer_expr: None };
    let before = api::count(&st, &everyone).unwrap().count;
    let p = api::preview(&st, &everyone, &PreviewOpts { limit: Some(1), reveal: Some(true), ..Default::default() }).unwrap();
    let email = p.rows[0]["email_1"].as_str().unwrap().to_string();
    api::optout_add(&st, "person", "email", &email).unwrap();
    assert_eq!(api::count(&st, &everyone).unwrap().count, before - 1);
    let e = api::optout_list(&st).unwrap().entries.remove(0);
    assert_eq!(api::optout_remove(&st, e.index, &e.added_at, "").unwrap_err().code, "INVALID");
    assert_eq!(api::optout_remove(&st, e.index, "2000-01-01T00:00:00Z", "mistake").unwrap_err().code, "INVALID");
    assert_eq!(api::optout_remove(&st, e.index, &e.added_at, "Added by mistake").unwrap().restored, 1);
    assert_eq!(api::count(&st, &everyone).unwrap().count, before);
    assert_eq!(api::optout_list(&st).unwrap().total, 0);
    let log = std::fs::read_to_string(d.join("logs").join("optouts.log")).unwrap();
    assert!(log.contains("\"removed\"") && !log.contains(&email));

    // Export, see it on the drive, delete it (and its data sheet), see it gone.
    let r = api::export_with(&st, &everyone, "Delete me", None, &api::ExportArgs::default(), |_, _| {}).unwrap();
    let name = |p: &str| Path::new(p).file_name().unwrap().to_string_lossy().to_string();
    let csv = name(&r.path);
    let sheet = name(r.data_sheet.as_deref().unwrap());
    assert_eq!(api::export_log(&st, Some(1)).unwrap()[0]["on_drive"], true);
    for bad in ["../data/keyinfo.json", "/etc/passwd", "..", "x.json", "sub/x.csv", "C:x.csv", ".hidden.csv"] {
        assert_eq!(api::delete_exports(&st, &[bad.to_string()]).unwrap_err().code, "INVALID", "{bad}");
    }
    assert!(d.join("data").join("keyinfo.json").is_file());
    assert_eq!(api::delete_exports(&st, &[csv.clone(), sheet.clone(), "missing.csv".into()]).unwrap().deleted, 2);
    assert!(!Path::new(&r.path).exists());
    assert_eq!(api::export_log(&st, Some(1)).unwrap()[0]["on_drive"], false);
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn saved_meta_presets_and_optout_log() {
    let Some(d) = drive("meta") else { return };
    let _ = std::fs::remove_file(d.join("logs").join("optouts.log"));
    let pass = answers()["passphrase"].as_str().unwrap().to_string();
    let st = state(&d);
    let layout = serde_json::json!({"columns": ["first_name", "city"], "pinned": ["first_name"], "widths": {"city": 160}});
    // Locked: every new command says so.
    assert_eq!(api::saved_meta(&st, "x", None, None, None).unwrap_err().code, "LOCKED");
    assert_eq!(api::preset_list(&st).unwrap_err().code, "LOCKED");
    assert_eq!(api::preset_put(&st, "x", "person", &serde_json::json!({})).unwrap_err().code, "LOCKED");
    assert_eq!(api::preset_delete(&st, "x").unwrap_err().code, "LOCKED");
    assert_eq!(api::optout_log(&st, None).unwrap_err().code, "LOCKED");
    api::unlock(&st, d.to_str().unwrap(), &pass).unwrap();

    let everyone = Audience { entity: Entity::Person, expr: None, employer_expr: None };
    api::saved_put(&st, "Everyone", &everyone).unwrap();
    api::saved_meta(&st, "Everyone", Some("All people"), Some("Client A"), Some(&layout)).unwrap();
    assert_eq!(api::saved_meta(&st, "Nobody", None, None, None).unwrap_err().code, "INVALID");
    assert_eq!(api::saved_meta(&st, "Everyone", None, None, Some(&serde_json::json!({"widths": {"x": 1}}))).unwrap_err().code, "INVALID");
    api::preset_put(&st, "Meta upload", "person", &serde_json::json!({"layout": "meta"})).unwrap();
    assert_eq!(api::preset_put(&st, "Bad", "everyone", &serde_json::json!({})).unwrap_err().code, "INVALID");
    let p = api::preview(&st, &everyone, &PreviewOpts { limit: Some(1), reveal: Some(true), ..Default::default() }).unwrap();
    let email = p.rows[0]["email_1"].as_str().unwrap().to_string();
    api::optout_add(&st, "person", "email", &email).unwrap();

    // Everything survives a lock.
    api::lock(&st);
    api::unlock(&st, d.to_str().unwrap(), &pass).unwrap();
    let saved = api::saved_list(&st).unwrap();
    let e = saved.iter().find(|s| s.name == "Everyone").unwrap();
    assert_eq!((e.note.as_deref(), e.folder.as_deref(), e.layout.as_ref()), (Some("All people"), Some("Client A"), Some(&layout)));
    let presets = api::preset_list(&st).unwrap();
    assert_eq!(presets.len(), 1);
    assert_eq!(presets[0].settings, serde_json::json!({"layout": "meta"}));
    let log = api::optout_log(&st, Some(5)).unwrap();
    assert_eq!(log.len(), 1);
    assert_eq!(log[0]["action"], "added");
    assert!(!log[0]["value_masked"].as_str().unwrap().contains(&email));
    assert!(api::preset_delete(&st, "Meta upload").unwrap());
    assert!(api::preset_list(&st).unwrap().is_empty());
    let _ = std::fs::remove_dir_all(&d);
}
