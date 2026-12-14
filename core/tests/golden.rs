//! The Rust core must reproduce the answer key (tests/golden/answers.json) exactly.
//!
//! Build the reference drive first:
//!   python tests/golden/make_golden.py --check --keep /tmp/golden-drive
//! then:
//!   AUD_GOLDEN_DRIVE=/tmp/golden-drive cargo test --release --features db --test golden
#![cfg(feature = "db")]

use audience_core::store::{Audience, Entity, Store};
use serde_json::Value;
use std::fs;
use std::path::PathBuf;

#[test]
fn answer_key_matches() {
    let Ok(drive) = std::env::var("AUD_GOLDEN_DRIVE") else {
        eprintln!("AUD_GOLDEN_DRIVE not set; skipping (see file header)");
        return;
    };
    let answers: Value = serde_json::from_str(
        &fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/golden/answers.json")).unwrap(),
    )
    .unwrap();
    let mut store = Store::open(&drive, answers["passphrase"].as_str().unwrap(), None).unwrap();
    for a in answers["audiences"].as_array().unwrap() {
        let aud = Audience {
            entity: Entity::parse(a["entity"].as_str().unwrap()).unwrap(),
            expr: a["expr"].as_str().map(String::from),
            employer_expr: a["employer_expr"].as_str().map(String::from),
        };
        let desc = a["description"].as_str().unwrap();
        assert_eq!(aud.describe().unwrap(), desc);
        let keys = store.resolve(&aud).unwrap();
        assert_eq!(keys.len(), a["count"].as_u64().unwrap(), "{desc}");
        let reach = store.reach_of(aud.entity, &keys).unwrap().expect("drive has reach bitmaps");
        assert_eq!(
            (reach.email, reach.phone),
            (a["reach"]["email"].as_u64().unwrap(), a["reach"]["phone"].as_u64().unwrap()),
            "{desc} reach"
        );
        let first: Vec<u64> = keys.iter().take(10).map(u64::from).collect();
        let want: Vec<u64> = a["first_keys"].as_array().unwrap().iter().map(|v| v.as_u64().unwrap()).collect();
        assert_eq!(first, want, "{desc}");
        let rows = store.preview(&aud, 3, 0, None, false, true).unwrap();
        let want_rows = a["first_rows"].as_array().unwrap();
        assert_eq!(rows.len(), want_rows.len(), "{desc}");
        for (got, want) in rows.iter().zip(want_rows) {
            for (k, v) in want.as_object().unwrap() {
                assert_eq!(got.get(k).unwrap_or(&Value::Null), v, "{desc}: column {k}");
            }
        }
    }
    for q in answers["searches"].as_array().unwrap() {
        let e = Entity::parse(q["entity"].as_str().unwrap()).unwrap();
        let query = q["query"].as_str().unwrap();
        let hits = store.search_traits_with(e, query, 10, q["include_geo"].as_bool().unwrap(), false);
        let codes: Vec<&str> = hits.iter().map(|m| m.trait_.code.as_str()).collect();
        let want: Vec<&str> = q["codes"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        assert_eq!(codes, want, "search {query:?}");
        for (m, w) in hits.iter().zip(q["scores"].as_array().unwrap()) {
            assert!((m.score - w.as_f64().unwrap()).abs() < 1e-6, "search {query:?} score");
        }
    }
    // The same searches blended with the drive's stand-in embedding model (tract vs onnxruntime).
    assert!(store.embedder().is_some(), "the answer-key drive carries the stand-in model");
    for q in answers["model_searches"].as_array().unwrap() {
        let e = Entity::parse(q["entity"].as_str().unwrap()).unwrap();
        let query = q["query"].as_str().unwrap();
        let hits = store.search_traits(e, query, 10, q["include_geo"].as_bool().unwrap());
        let codes: Vec<&str> = hits.iter().map(|m| m.trait_.code.as_str()).collect();
        let want: Vec<&str> = q["codes"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        assert_eq!(codes, want, "model search {query:?}");
        for (m, w) in hits.iter().zip(q["scores"].as_array().unwrap()) {
            assert!((m.score - w.as_f64().unwrap()).abs() < 1e-6, "model search {query:?} score");
        }
    }
    for p in answers["places"].as_array().unwrap() {
        let e = Entity::parse(p["entity"].as_str().unwrap()).unwrap();
        let got: Vec<String> = store
            .list_places(e, p["level"].as_str().unwrap(), p["parent"].as_str())
            .unwrap()
            .into_iter()
            .map(|t| t.code)
            .collect();
        let want: Vec<String> = p["codes"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_string()).collect();
        assert_eq!(got, want, "places {p}");
    }
    // Full CSV exports must be byte-identical to Python's, also when written in small batches.
    use sha2::{Digest, Sha256};
    let dir = std::env::temp_dir().join(format!("aud-golden-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    for x in answers["exports"].as_array().unwrap() {
        let a = &answers["audiences"][x["audience_index"].as_u64().unwrap() as usize];
        let aud = Audience {
            entity: Entity::parse(a["entity"].as_str().unwrap()).unwrap(),
            expr: a["expr"].as_str().map(String::from),
            employer_expr: a["employer_expr"].as_str().map(String::from),
        };
        let columns: Option<Vec<String>> = x["columns"].as_array()
            .map(|c| c.iter().map(|v| v.as_str().unwrap().to_string()).collect());
        let k = x["max_identifiers"].as_u64().unwrap_or(3) as usize;
        for batch in [100_000usize, 7] {
            let path = dir.join(format!("e{batch}.csv"));
            let mut calls = 0;
            let rows = store.export_columns(&aud, &path, columns.as_deref(), k, batch, |_, _| calls += 1).unwrap();
            if let Some(h) = x["header"].as_str() {
                let text = fs::read_to_string(&path).unwrap();
                assert_eq!(text.lines().next().unwrap(), h, "export header {columns:?}");
            }
            assert_eq!(rows, x["rows"].as_u64().unwrap());
            assert!(calls >= 1);
            let digest = hex::encode(Sha256::digest(fs::read(&path).unwrap()));
            assert_eq!(digest, x["sha256"].as_str().unwrap(), "export {} batch {batch}", a["description"]);
        }
    }
    // Other layouts, split files and data sheets (export_layouts.json), byte for byte.
    for x in answers["layout_exports"].as_array().unwrap() {
        let a = &answers["audiences"][x["audience_index"].as_u64().unwrap() as usize];
        let aud = Audience {
            entity: Entity::parse(a["entity"].as_str().unwrap()).unwrap(),
            expr: a["expr"].as_str().map(String::from),
            employer_expr: a["employer_expr"].as_str().map(String::from),
        };
        let layout = x["layout"].as_str().unwrap();
        for batch in [100_000usize, 4] {
            let sub = dir.join(format!("l-{layout}-{batch}"));
            fs::create_dir_all(&sub).unwrap();
            let opts = audience_core::store::ExportOptions {
                layout: layout.to_string(),
                max_identifiers: x["max_identifiers"].as_u64().unwrap() as usize,
                split_rows: x["split_rows"].as_u64(),
                data_sheet: true,
                batch,
                ..Default::default()
            };
            let out = store.export_full(&aud, &sub.join("x.csv"), &opts, |_, _| {}).unwrap();
            let what = format!("{layout} of {} (batch {batch})", a["description"]);
            assert_eq!(out.rows, x["rows"].as_u64().unwrap(), "{what}");
            assert_eq!(out.records, x["records"].as_u64().unwrap(), "{what}");
            let files = x["files"].as_array().unwrap();
            assert_eq!(out.paths.len(), files.len(), "{what}");
            for (p, f) in out.paths.iter().zip(files) {
                assert_eq!(p.file_name().unwrap().to_str().unwrap(), f["name"].as_str().unwrap(), "{what}");
                let data = fs::read(p).unwrap();
                let header = String::from_utf8_lossy(data.split(|b| *b == b'\n').next().unwrap()).to_string();
                assert_eq!(header, f["header"].as_str().unwrap(), "{what}");
                assert_eq!(hex::encode(Sha256::digest(&data)), f["sha256"].as_str().unwrap(), "{what} file {p:?}");
            }
            let sheet = fs::read_to_string(out.data_sheet.unwrap()).unwrap();
            let body: Vec<&str> = sheet.split('\n').filter(|l| !l.starts_with("Exported: ")).collect();
            assert_eq!(hex::encode(Sha256::digest(body.join("\n").as_bytes())), x["data_sheet_sha256"].as_str().unwrap(),
                       "{what} data sheet:\n{sheet}");
            let left: Vec<_> = fs::read_dir(&sub).unwrap().filter_map(|e| e.ok())
                .filter(|e| e.file_name().to_string_lossy().contains("part")).collect();
            assert!(left.is_empty(), "{what}: temporary files left");
        }
    }
    // Audience insight: breakdowns and trait profiles (sampled for people on this drive).
    let auds = answers["audiences"].as_array().unwrap();
    for (a, want) in auds.iter().zip(answers["insights"].as_array().unwrap()) {
        let aud = Audience {
            entity: Entity::parse(a["entity"].as_str().unwrap()).unwrap(),
            expr: a["expr"].as_str().map(String::from),
            employer_expr: a["employer_expr"].as_str().map(String::from),
        };
        let got = store.insight(&aud).unwrap();
        assert_eq!(&got, want, "insight of {}", a["description"]);
    }
    for e in ["person", "business"] {
        let got = serde_json::to_value(store.trait_categories(Entity::parse(e).unwrap())).unwrap();
        assert_eq!(got, answers["categories"][e], "categories of {e}");
    }
    for b in answers["browses"].as_array().unwrap() {
        let a = &b["args"];
        let got = store.browse_traits(Entity::parse(a["entity"].as_str().unwrap()).unwrap(), a["domain"].as_str().unwrap(),
            a["name"].as_str(), a["filter"].as_str().unwrap(), a["sort"].as_str().unwrap(),
            a["offset"].as_u64().unwrap() as usize, a["limit"].as_u64().unwrap() as usize).unwrap();
        assert_eq!(got, b["result"], "browse {a}");
    }
    assert!(store.browse_traits(Entity::Person, "geo", None, "", "size", 0, 10).is_err());
    assert!(store.browse_traits(Entity::Person, "intent", None, "", "size", 0, 501).is_err());
    for x in answers["insight_csvs"].as_array().unwrap() {
        let a = &auds[x["audience_index"].as_u64().unwrap() as usize];
        let aud = Audience {
            entity: Entity::parse(a["entity"].as_str().unwrap()).unwrap(),
            expr: a["expr"].as_str().map(String::from),
            employer_expr: a["employer_expr"].as_str().map(String::from),
        };
        let path = dir.join("insight.csv");
        let rows = store.insight_csv(&aud, &path).unwrap();
        assert_eq!(rows, x["rows"].as_u64().unwrap());
        assert_eq!(hex::encode(Sha256::digest(fs::read(&path).unwrap())), x["sha256"].as_str().unwrap(), "insight csv {}", a["description"]);
    }
    let _ = fs::remove_dir_all(&dir);
}

fn copy_dir(src: &std::path::Path, dst: &std::path::Path) {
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

/// Opt-outs by name and by CSV import match the answer key (run on a private copy).
#[test]
fn optout_cases_match() {
    let Ok(src) = std::env::var("AUD_GOLDEN_DRIVE") else { return };
    let answers: Value = serde_json::from_str(
        &fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/golden/answers.json")).unwrap(),
    )
    .unwrap();
    let dir = std::env::temp_dir().join(format!("aud-golden-optout-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    let drive = dir.join("AUDIENCE");
    copy_dir(std::path::Path::new(&src), &drive);
    let _ = fs::remove_file(drive.join("data").join("optouts.enc"));
    let _ = fs::remove_file(drive.join("data").join("saved.enc"));
    let mut store = Store::open(&drive, answers["passphrase"].as_str().unwrap(), None).unwrap();
    let everyone = Audience { entity: Entity::Person, expr: None, employer_expr: None };
    for step in answers["optouts"].as_array().unwrap() {
        let s = |k: &str| step[k].as_str().unwrap();
        if s("kind") == "name" {
            let m = store.optout_person_by_name(s("first_name"), s("last_name"), s("zip5")).unwrap();
            assert_eq!(m as u64, step["matched"].as_u64().unwrap(), "{step}");
        } else {
            let path = dir.join("optouts.csv");
            fs::write(&path, s("csv")).unwrap();
            let (m, rows) = store.optout_import_csv(&path, Entity::Person).unwrap();
            assert_eq!(m as u64, step["matched"].as_u64().unwrap(), "{step}");
            assert_eq!(rows as u64, step["rows"].as_u64().unwrap(), "{step}");
        }
        assert_eq!(store.count(&everyone).unwrap(), step["count_after"].as_u64().unwrap(), "{step}");
        assert_eq!(store.active_optouts() as u64, step["active_optouts"].as_u64().unwrap(), "{step}");
    }
    let _ = fs::remove_dir_all(&dir);
}
