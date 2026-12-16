//! Store and session behaviour (port of the stateful Python tests).
//! Uses a private copy of the reference drive, because these tests write opt-outs.
//!   python tests/golden/make_golden.py --check --keep /tmp/golden-drive
//!   AUD_GOLDEN_DRIVE=/tmp/golden-drive cargo test --release --features db --test store
#![cfg(feature = "db")]

use audience_core::session::{LockReason, Session, SessionError};
use audience_core::store::{Audience, Entity, Store, StoreError};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

const PASS: &str = "golden test passphrase";

fn copy_dir(src: &Path, dst: &Path) {
    fs::create_dir_all(dst).unwrap();
    for e in fs::read_dir(src).unwrap() {
        let e = e.unwrap();
        let to = dst.join(e.file_name());
        if e.file_type().unwrap().is_dir() {
            copy_dir(&e.path(), &to);
        } else {
            fs::copy(e.path(), to).unwrap();
        }
    }
}

fn drive(name: &str) -> Option<PathBuf> {
    let src = std::env::var("AUD_GOLDEN_DRIVE").ok()?;
    let dst = std::env::temp_dir().join(format!("aud-store-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&dst);
    copy_dir(Path::new(&src), &dst);
    let _ = fs::remove_file(dst.join("data").join("optouts.enc"));
    let _ = fs::remove_file(dst.join("data").join("saved.enc"));
    let _ = fs::remove_file(dst.join("data").join("presets.enc"));
    let _ = fs::remove_file(dst.join("logs").join("optouts.log"));
    Some(dst)
}

fn person(expr: Option<&str>) -> Audience {
    Audience { entity: Entity::Person, expr: expr.map(String::from), employer_expr: None }
}

#[test]
fn wrong_passphrase_is_refused() {
    let Some(d) = drive("wrong") else { return };
    assert!(matches!(Store::open(&d, "nope", None), Err(StoreError::WrongPassphrase)));
}

#[test]
fn optout_removes_persists_and_is_encrypted() {
    let Some(d) = drive("optout") else { return };
    let mut s = Store::open(&d, PASS, None).unwrap();
    let before = s.count(&person(None)).unwrap();
    let rows = s.preview(&person(None), 50, 0, None, false, true).unwrap();
    let email = rows.iter().find_map(|r| r["email_1"].as_str().map(String::from)).expect("someone has an email");
    assert_eq!(s.optout("email", &email.to_uppercase(), Entity::Person).unwrap(), 1);
    assert_eq!(s.count(&person(None)).unwrap(), before - 1);
    drop(s);
    let mut s2 = Store::open(&d, PASS, None).unwrap();
    assert_eq!(s2.count(&person(None)).unwrap(), before - 1);
    let raw = fs::read(d.join("data").join("optouts.enc")).unwrap();
    assert!(!raw.windows(email.len()).any(|w| w == email.as_bytes()));
}

#[test]
fn saved_audiences_round_trip() {
    let Some(d) = drive("saved") else { return };
    let mut s = Store::open(&d, PASS, None).unwrap();
    s.saved_put("Ohio", &person(Some("geo.state=OH"))).unwrap();
    s.saved_put("Ohio", &person(Some("geo.state=OH AND household.is_home_owner=true"))).unwrap();
    s.saved_put("All", &person(None)).unwrap();
    assert!(s.saved_put("Bad", &person(Some("a AND"))).is_err());
    drop(s);
    let mut s2 = Store::open(&d, PASS, None).unwrap();
    let names: Vec<String> = s2.saved_list().into_iter().map(|x| x.name).collect();
    assert_eq!(names, vec!["All", "Ohio"]);
    assert!(s2.saved_delete("All").unwrap());
    assert!(!s2.saved_delete("All").unwrap());
}

#[test]
fn sorting_masking_and_errors() {
    let Some(d) = drive("misc") else { return };
    let mut s = Store::open(&d, PASS, None).unwrap();
    let rows = s.preview(&person(Some("geo.state=CA")), 50, 0, Some("last_name"), false, false).unwrap();
    let names: Vec<&str> = rows.iter().map(|r| r["last_name"].as_str().unwrap()).collect();
    let mut sorted = names.clone();
    sorted.sort();
    assert_eq!(names, sorted);
    assert!(rows.iter().filter_map(|r| r["email_1"].as_str()).all(|e| e.contains("****")));
    assert!(matches!(s.count(&person(Some("no.such=trait"))), Err(StoreError::UnknownTrait(_))));
    assert!(matches!(s.count(&person(Some("a AND"))), Err(StoreError::Expression(_))));
    let bad = Audience { entity: Entity::Business, expr: None, employer_expr: Some("techstack.AWS".into()) };
    assert!(matches!(s.count(&bad), Err(StoreError::Invalid(_))));
    assert!(s.preview(&person(None), 5, 0, Some("password"), false, false).is_err());
}

#[test]
fn session_locks_on_idle_and_drive_removal() {
    let Some(d) = drive("session") else { return };
    let mut sess = Session::new(Duration::from_millis(300));
    assert!(matches!(sess.with_store(|s| s.count(&person(None))), Err(SessionError::Locked(None))));
    assert!(sess.unlock(&d, "nope").is_err());
    sess.unlock(&d, PASS).unwrap();
    assert!(sess.with_store(|s| s.count(&person(None))).unwrap() > 0);
    std::thread::sleep(Duration::from_millis(400));
    assert!(matches!(sess.with_store(|s| s.count(&person(None))), Err(SessionError::Locked(Some(LockReason::Idle)))));
    assert!(!sess.is_unlocked());

    let mut sess = Session::new(Duration::from_secs(60));
    sess.unlock(&d, PASS).unwrap();
    fs::rename(d.join("data").join("audience.duckdb"), d.join("data").join("moved.duckdb")).unwrap();
    assert_eq!(sess.check(), Some(LockReason::DriveRemoved));
    assert!(!sess.is_unlocked());
}

#[test]
fn masking_matches_python_cases() {
    use audience_core::store::{mask_email, mask_phone};
    let cases: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/golden/ui_cases.json")).unwrap(),
    )
    .unwrap();
    for c in cases["masks"]["email"].as_array().unwrap() {
        assert_eq!(mask_email(c[0].as_str().unwrap()), c[1].as_str().unwrap());
    }
    for c in cases["masks"]["phone"].as_array().unwrap() {
        assert_eq!(mask_phone(c[0].as_str().unwrap()), c[1].as_str().unwrap());
    }
}

#[test]
fn export_columns_log_and_optout_validation() {
    let Some(d) = drive("columns") else { return };
    let mut s = Store::open(&d, PASS, None).unwrap();
    let aud = person(Some("geo.state=OH"));
    let out = d.join("exports").join("cols.csv");
    fs::create_dir_all(out.parent().unwrap()).unwrap();
    let cols: Vec<String> = ["zip5", "first_name", "first_name", "phones"].iter().map(|s| s.to_string()).collect();
    let rows = s.export_columns(&aud, &out, Some(&cols), 2, 1000, |_, _| {}).unwrap();
    let text = fs::read_to_string(&out).unwrap();
    assert_eq!(text.lines().next().unwrap(), "zip5,first_name,phone_1,phone_2");
    assert_eq!(text.lines().count() as u64, rows + 1);
    let log = s.export_log(5).unwrap();
    assert_eq!(log[0]["file"], "cols.csv");
    assert_eq!(log[0]["rows"], rows);
    assert!(log[0]["time"].as_str().unwrap().ends_with('Z'));
    for bad in [vec![], vec!["person_key".to_string()]] {
        assert!(matches!(s.export_columns(&aud, &out, Some(&bad), 3, 1000, |_, _| {}), Err(StoreError::Invalid(_))));
    }
    let biz = Audience { entity: Entity::Business, expr: None, employer_expr: None };
    let bad = vec!["name".to_string(), "employer".to_string()];
    assert!(matches!(s.export_columns(&biz, &out, Some(&bad), 3, 1000, |_, _| {}), Err(StoreError::Invalid(_))));
    assert!(matches!(s.optout_person_by_name("", "x", "12345"), Err(StoreError::Invalid(_))));
    assert!(matches!(s.optout_person_by_name("a", "b", "12"), Ok(0))); // padded to 00012, no match, kept on file
    let csv = d.join("bad.csv");
    fs::write(&csv, "email\nx@y.com\n").unwrap();
    assert!(matches!(s.optout_import_csv(&csv, Entity::Person), Err(StoreError::Invalid(_))));
    fs::write(&csv, "kind,value\nfax,123\n").unwrap();
    assert!(matches!(s.optout_import_csv(&csv, Entity::Person), Err(StoreError::Invalid(_))));
    assert!(matches!(s.optout_import_csv(&d.join("missing.csv"), Entity::Person), Err(StoreError::Invalid(_))));
    assert_eq!(audience_core::store::iso_utc(0), "1970-01-01T00:00:00Z");
    assert_eq!(audience_core::store::iso_utc(1_797_217_615), "2026-12-14T03:06:55Z");
}

// ---- drive damage (port of tests/test_drive_damage.py)

fn add_two(d: &Path) {
    let mut s = Store::open(d, PASS, None).unwrap();
    s.optout("email", "first@example.com", Entity::Person).unwrap();
    s.optout("email", "second@example.com", Entity::Person).unwrap();
}

fn values(d: &Path) -> (Vec<String>, Vec<String>) {
    let s = Store::open(d, PASS, None).unwrap();
    (s.optouts.iter().map(|e| e.value.clone()).collect(), s.warnings.clone())
}

#[test]
fn damaged_optout_list_is_restored_from_its_copy() {
    for damage in ["truncated", "empty", "missing", "garbage"] {
        let Some(d) = drive(&format!("damage-{damage}")) else { return };
        add_two(&d);
        let data = d.join("data");
        assert!(data.join("optouts.enc.bak").exists() && !data.join("optouts.enc.new").exists());
        assert_eq!(values(&d), (vec!["first@example.com".to_string(), "second@example.com".to_string()], vec![]));
        let main = data.join("optouts.enc");
        let blob = fs::read(&main).unwrap();
        match damage {
            "truncated" => fs::write(&main, &blob[..blob.len() / 2]).unwrap(),
            "empty" => fs::write(&main, b"").unwrap(),
            "missing" => fs::remove_file(&main).unwrap(),
            _ => fs::write(&main, vec![0x5au8; blob.len()]).unwrap(),
        }
        let (got, warnings) = values(&d);
        assert_eq!(got, vec!["first@example.com".to_string()], "{damage}");
        assert_eq!(warnings.len(), 1);
        assert!(warnings[0].contains("opt-out list") && warnings[0].contains("optouts.enc.bak"));
        assert_eq!(values(&d), (vec!["first@example.com".to_string()], vec![]), "repaired");
        let _ = fs::remove_dir_all(&d);
    }
}

#[test]
fn pulled_between_renames_uses_newest_copy() {
    let Some(d) = drive("damage-new") else { return };
    add_two(&d);
    let data = d.join("data");
    fs::copy(data.join("optouts.enc"), data.join("optouts.enc.new")).unwrap();
    fs::remove_file(data.join("optouts.enc")).unwrap();
    let (got, warnings) = values(&d);
    assert_eq!(got.len(), 2);
    assert!(warnings[0].contains("optouts.enc.new"));
    let _ = fs::remove_dir_all(&d);
}

#[test]
fn no_readable_copy_refuses_to_open() {
    let Some(d) = drive("damage-none") else { return };
    add_two(&d);
    for f in ["optouts.enc", "optouts.enc.bak"] {
        fs::write(d.join("data").join(f), b"damaged").unwrap();
    }
    match Store::open(&d, PASS, None) {
        Err(e @ StoreError::Damaged(_)) => {
            let m = e.to_string();
            assert!(m.contains("optouts.enc") && m.contains("damaged") && m.contains("Restore"), "{m}");
        }
        Err(e) => panic!("wrong error {e}"),
        Ok(_) => panic!("opened a drive with an unreadable opt-out list"),
    }
    let _ = fs::remove_dir_all(&d);
}

#[test]
fn saved_audiences_restored_too() {
    let Some(d) = drive("damage-saved") else { return };
    {
        let mut s = Store::open(&d, PASS, None).unwrap();
        s.saved_put("one", &person(Some("geo.state=OH"))).unwrap();
        s.saved_put("two", &person(Some("geo.state=TX"))).unwrap();
    }
    fs::write(d.join("data").join("saved.enc"), b"").unwrap();
    let s = Store::open(&d, PASS, None).unwrap();
    assert_eq!(s.saved_list().iter().map(|x| x.name.clone()).collect::<Vec<_>>(), vec!["one".to_string()]);
    assert!(s.warnings[0].contains("saved audiences"));
    let _ = fs::remove_dir_all(&d);
}

#[test]
fn export_leaves_no_partial_file() {
    let Some(d) = drive("damage-export") else { return };
    let mut s = Store::open(&d, PASS, None).unwrap();
    let out = d.join("exports").join("x.csv");
    fs::create_dir_all(out.parent().unwrap()).unwrap();
    s.export(&person(Some("geo.state=OH")), &out, 3).unwrap();
    assert!(out.exists() && !d.join("exports").join("x.csv.partial").exists());
    let bad = d.join("exports").join("y.csv");
    let cols = vec!["no_such_column".to_string()];
    assert!(s.export_columns(&person(Some("geo.state=OH")), &bad, Some(&cols), 3, 1000, |_, _| {}).is_err());
    assert!(!bad.exists() && !d.join("exports").join("y.csv.partial").exists());
    drop(s);
    let _ = fs::remove_dir_all(&d);
}

#[test]
fn change_passphrase_keeps_data_and_manifest() {
    let Some(d) = drive("passphrase") else { return };
    let aud = person(Some("geo.state=OH"));
    let mut s = Store::open(&d, PASS, None).unwrap();
    let before = s.count(&aud).unwrap();
    s.saved_put("Ohio", &aud).unwrap();
    assert!(matches!(s.change_passphrase("not it", "a long new passphrase"), Err(StoreError::WrongPassphrase)));
    assert!(matches!(s.change_passphrase(PASS, "short"), Err(StoreError::Invalid(m)) if m.contains("at least 12")));
    // A drive built on Windows has a manifest with \r\n line endings: test with one everywhere.
    let manifest = d.join("MANIFEST.sha256");
    let lf = std::fs::read_to_string(&manifest).unwrap().replace("\r\n", "\n");
    std::fs::write(&manifest, lf.replace('\n', "\r\n")).unwrap();
    s.change_passphrase(PASS, "a long new passphrase").unwrap();
    drop(s);
    let after = std::fs::read_to_string(&manifest).unwrap();
    assert_eq!(after.matches("\r\n").count(), after.matches('\n').count(), "line endings kept");
    assert!(matches!(Store::open(&d, PASS, None), Err(StoreError::WrongPassphrase)));
    let mut s = Store::open(&d, "a long new passphrase", None).unwrap();
    assert_eq!(s.count(&aud).unwrap(), before);
    assert_eq!(s.saved_list().len(), 1);
    // Again from a wrapped key, then MANIFEST.sha256 must still match every file.
    s.change_passphrase("a long new passphrase", "and a third passphrase").unwrap();
    drop(s);
    Store::open(&d, "and a third passphrase", None).unwrap();
    let verify = std::process::Command::new(std::env::var("AUD_PYTHON").unwrap_or_else(|_| "python3".into()))
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../build/verify_drive.py")).arg(&d).output();
    if let Ok(out) = verify {
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stdout));
    }
}

#[test]
fn export_cancel_keeps_no_file_and_the_store_still_works() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    let Some(d) = drive("cancel") else { return };
    let mut s = Store::open(&d, PASS, None).unwrap();
    let out = d.join("exports").join("stopped.csv");
    let flag = Arc::new(AtomicBool::new(false));
    let opts = audience_core::store::ExportOptions { batch: 3, data_sheet: true, cancel: Some(flag.clone()), ..Default::default() };
    let mut calls = 0;
    let r = s.export_full(&person(None), &out, &opts, |_, _| {
        calls += 1;
        if calls == 2 {
            flag.store(true, Ordering::SeqCst);
        }
    });
    assert!(matches!(r, Err(StoreError::Cancelled)), "{r:?}");
    let left: Vec<_> = fs::read_dir(d.join("exports")).unwrap().flatten().map(|e| e.file_name()).collect();
    assert!(left.is_empty(), "{left:?}");
    // A query interrupted mid-way leaves the connection usable.
    s.interrupt_handle().interrupt();
    assert!(s.count(&person(Some("geo.state=OH"))).unwrap() > 0);
    flag.store(false, Ordering::SeqCst);
    let ok = s.export_full(&person(Some("geo.state=OH")), &out, &opts, |_, _| {}).unwrap();
    assert!(ok.rows > 0 && out.exists());
}

#[test]
fn preview_matched_rules() {
    let Some(d) = drive("matched") else { return };
    let mut s = Store::open(&d, PASS, None).unwrap();
    let (a, b) = ("geo.state=OH", "household.is_home_owner=true");
    let both = s.preview_with(&person(Some(&format!("{a} AND {b}"))), 40, 0, None, false, false, true).unwrap();
    assert!(!both.is_empty());
    for r in &both {
        assert_eq!(r["_matched"], serde_json::json!([a, b]));
    }
    let expr = format!("{a} OR {b}");
    let n = s.count(&person(Some(&expr))).unwrap() as usize;
    let rows = s.preview_with(&person(Some(&expr)), n, 0, None, false, false, true).unwrap();
    assert_eq!(rows.len(), n);
    for code in [a, b] {
        let has = rows.iter().filter(|r| r["_matched"].as_array().unwrap().iter().any(|v| v == code)).count() as u64;
        assert_eq!(has, s.count(&person(Some(&format!("{code} AND ({expr})")))).unwrap());
    }
    let sorted = s.preview_with(&person(Some(&expr)), 25, 0, Some("last_name"), false, false, true).unwrap();
    assert!(sorted.iter().all(|r| !r["_matched"].as_array().unwrap().is_empty() && !r.contains_key("_key")));
    assert!(!s.preview(&person(Some(&expr)), 3, 0, None, false, false).unwrap()[0].contains_key("_matched"));
}

#[test]
fn optout_remove_takes_back_one_request_and_logs_it() {
    let Some(d) = drive("optout-remove") else { return };
    let mut s = Store::open(&d, PASS, None).unwrap();
    let before = s.count(&person(None)).unwrap();
    // One person opted out twice: by email and by phone.
    let rows = s.preview(&person(None), 200, 0, None, false, true).unwrap();
    let r = rows.iter().find(|r| r["email_1"].is_string() && r["phone_1"].is_string()).expect("someone with both");
    let (email, phone) = (r["email_1"].as_str().unwrap().to_string(), r["phone_1"].as_str().unwrap().to_string());
    assert_eq!(s.optout("email", &email, Entity::Person).unwrap(), 1);
    assert_eq!(s.optout("phone", &phone, Entity::Person).unwrap(), 1);
    assert_eq!(s.count(&person(None)).unwrap(), before - 1);
    assert_eq!(s.active_optouts(), 1, "records are counted once");
    let i = s.optouts.iter().position(|o| o.kind == "email").unwrap();
    let at = s.optouts[i].added_at.clone();
    assert!(matches!(s.optout_remove(i, &at, "  "), Err(StoreError::Invalid(_))));
    assert!(matches!(s.optout_remove(i, "1999-01-01T00:00:00Z", "x"), Err(StoreError::Invalid(_))));
    assert!(matches!(s.optout_remove(99, &at, "x"), Err(StoreError::Invalid(_))));
    assert_eq!(s.optout_remove(i, &at, "Wrong address").unwrap(), 1);
    // The phone request still stands, so the person stays out.
    assert_eq!(s.count(&person(None)).unwrap(), before - 1);
    let j = s.optouts.iter().position(|o| o.kind == "phone").unwrap();
    let at = s.optouts[j].added_at.clone();
    assert_eq!(s.optout_remove(j, &at, "Wrong number").unwrap(), 1);
    assert_eq!(s.count(&person(None)).unwrap(), before);
    drop(s);
    let s2 = Store::open(&d, PASS, None).unwrap();
    assert!(s2.optouts.is_empty());
    let log = fs::read_to_string(d.join("logs").join("optouts.log")).unwrap();
    let lines: Vec<serde_json::Value> = log.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    let actions: Vec<&str> = lines.iter().map(|l| l["action"].as_str().unwrap()).collect();
    assert_eq!(actions, ["added", "added", "removed", "removed"]);
    assert_eq!(lines[2]["kind"], "email");
    assert_eq!(lines[2]["reason"], "Wrong address");
    assert!(!log.contains(&email) && !log.contains(&phone), "identifiers are masked in the log");
    // optout_log reads it back newest first.
    assert_eq!(s2.optout_log(10).unwrap()[0]["reason"], "Wrong number");
    assert_eq!(s2.optout_log(1).unwrap().len(), 1);
}

#[test]
fn optout_log_records_adds_imports_and_removals() {
    // Same steps as the Python test of the same name.
    let Some(d) = drive("optout-log") else { return };
    let mut s = Store::open(&d, PASS, None).unwrap();
    assert!(s.optout_log(100).unwrap().is_empty());
    let rows = s.preview(&person(None), 50, 0, None, false, true).unwrap();
    let email = rows.iter().find_map(|r| r["email_1"].as_str()).unwrap().to_string();
    let n = s.optout("email", &email, Entity::Person).unwrap();
    // The same request again adds nothing new, but is still logged with its own value.
    assert_eq!(s.optout("email", &email, Entity::Person).unwrap(), n);
    let r = &rows[0];
    let m = s.optout_person_by_name(r["first_name"].as_str().unwrap(), r["last_name"].as_str().unwrap(), r["zip5"].as_str().unwrap()).unwrap();
    let csv = d.join("list.csv");
    fs::write(&csv, "kind,value\nemail,nobody@example.invalid\nphone,2165550000\n").unwrap();
    let (matched, read) = s.optout_import_csv(&csv, Entity::Person).unwrap();
    let log = s.optout_log(100).unwrap();
    let actions: Vec<&str> = log.iter().map(|l| l["action"].as_str().unwrap()).collect();
    assert_eq!(actions, ["imported", "added", "added", "added"]);
    assert_eq!(log[3]["value_masked"], log[2]["value_masked"]);
    assert_eq!(log[3]["records"], n as u64);
    assert!(log[3]["value_masked"].as_str().unwrap().contains("****"));
    assert_eq!((log[1]["value_masked"].as_str(), log[1]["records"].as_u64()), (Some("(name)"), Some(m as u64)));
    assert_eq!((log[0]["rows"].as_u64(), log[0]["records"].as_u64()), (Some(read as u64), Some(matched as u64)));
    assert_eq!(log[0]["value_masked"], "list.csv");
    let text = fs::read_to_string(d.join("logs").join("optouts.log")).unwrap();
    assert!(!text.contains(&email) && !text.contains("2165550000"));
}

#[test]
fn saved_view_note_folder_and_layout() {
    let Some(d) = drive("saved-meta") else { return };
    let mut s = Store::open(&d, PASS, None).unwrap();
    s.saved_put("Ohio", &person(Some("geo.state=OH"))).unwrap();
    let layout = serde_json::json!({"columns": ["first_name", "city"], "pinned": ["first_name"], "widths": {"city": 180}});
    s.saved_meta("Ohio", Some("  For the spring mailer "), Some("  Client   A "), Some(&layout)).unwrap();
    let e = &s.saved_list()[0];
    assert_eq!((e.note.as_deref(), e.folder.as_deref(), e.layout.as_ref()), (Some("For the spring mailer"), Some("Client A"), Some(&layout)));
    s.saved_put("Ohio", &person(Some("geo.state=OH AND household.is_home_owner=true"))).unwrap();
    assert_eq!(s.saved_list()[0].folder.as_deref(), Some("Client A"), "saving again keeps them");
    for bad in [serde_json::json!({"columns": "city"}), serde_json::json!({"widths": {"city": 5}}),
                serde_json::json!({"widths": {"city": true}}), serde_json::json!({"other": []}),
                serde_json::json!([]), serde_json::json!({"pinned": [""]}), serde_json::json!({"widths": {"city": 180.5}})] {
        assert!(matches!(s.saved_meta("Ohio", None, None, Some(&bad)), Err(StoreError::Invalid(_))), "{bad}");
    }
    assert!(matches!(s.saved_meta("Ohio", Some(&"x".repeat(1001)), None, None), Err(StoreError::Invalid(_))));
    assert!(matches!(s.saved_meta("Nope", None, None, None), Err(StoreError::Invalid(_))));
    drop(s);
    let mut s = Store::open(&d, PASS, None).unwrap();
    assert_eq!(s.saved_list()[0].layout.as_ref(), Some(&layout));
    s.saved_meta("Ohio", Some(""), Some(" "), Some(&serde_json::json!({}))).unwrap();
    let e = &s.saved_list()[0];
    assert!(e.note.is_none() && e.folder.is_none() && e.layout.is_none());
    // Older entries without the new fields still read, and none are written when empty.
    let blob = fs::read(d.join("data").join("saved.enc")).unwrap();
    assert!(blob.starts_with(b"AUDOPT1"));
}

#[test]
fn export_presets_encrypted_and_persist() {
    let Some(d) = drive("presets") else { return };
    let mut s = Store::open(&d, PASS, None).unwrap();
    assert!(s.preset_list().is_empty());
    s.preset_put(" Meta   upload ", Entity::Person, &serde_json::json!({"layout": "meta", "columns": ["email"], "split": 0})).unwrap();
    s.preset_put("Mail house", Entity::Person, &serde_json::json!({"layout": "mailing"})).unwrap();
    s.preset_put("Meta upload", Entity::Person, &serde_json::json!({"layout": "meta", "split": 50000})).unwrap();
    let names: Vec<String> = s.preset_list().into_iter().map(|p| p.name).collect();
    assert_eq!(names, ["Mail house", "Meta upload"]);
    assert_eq!(s.preset_list()[1].settings, serde_json::json!({"layout": "meta", "split": 50000}));
    let big = serde_json::json!({"big": "y".repeat(8000)});
    for (name, settings) in [("", serde_json::json!({})), ("x", serde_json::json!([])), ("x", big), (&*"y".repeat(81), serde_json::json!({}))] {
        assert!(matches!(s.preset_put(name, Entity::Person, &settings), Err(StoreError::Invalid(_))), "{name}");
    }
    drop(s);
    let raw = fs::read(d.join("data").join("presets.enc")).unwrap();
    assert!(raw.starts_with(b"AUDOPT1") && !raw.windows(11).any(|w| w == b"Meta upload"));
    let mut s = Store::open(&d, PASS, None).unwrap();
    assert_eq!(s.preset_list().len(), 2);
    assert!(s.preset_delete("Mail house").unwrap() && !s.preset_delete("Mail house").unwrap());
    assert_eq!(s.preset_list().len(), 1);
}
