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
