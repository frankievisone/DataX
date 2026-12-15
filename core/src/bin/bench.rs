//! Rust counterpart of bench/benchmark.py: same operations, same audiences.
//!   AUD_PASSPHRASE=... audience-bench /path/AUDIENCE [--low-memory]

use audience_core::store::{Audience, Entity, Store};
use std::time::Instant;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let drive = args.first().ok_or("usage: audience-bench <AUDIENCE folder> [--low-memory]")?;
    let low = args.iter().any(|a| a == "--low-memory");
    let pw = std::env::var("AUD_PASSPHRASE")?;
    let t = Instant::now();
    let mut s = Store::open(drive, &pw, if low { Some(true) } else { None })?;
    let unlock = t.elapsed().as_secs_f64();
    let mut big: Vec<_> = s.traits(Entity::Person).iter().filter(|t| t.domain != "geo").cloned().collect();
    big.sort_by(|a, b| b.size.cmp(&a.size));
    let five = format!("\"{}\" AND \"{}\" AND \"{}\" AND (geo.state=CA OR geo.state=TX)", big[0].code, big[3].code, big[6].code);
    let aud5 = Audience { entity: Entity::Person, expr: Some(five), employer_expr: None };
    let t = Instant::now();
    let n = s.count(&aud5)?;
    let cold = t.elapsed().as_secs_f64();
    let t = Instant::now();
    s.count(&aud5)?;
    let warm = t.elapsed().as_secs_f64();
    let emp = Audience {
        entity: Entity::Person,
        expr: Some("employment.job_level=Director OR employment.job_level=VP".into()),
        employer_expr: Some("techstack.Salesforce OR techstack.HubSpot".into()),
    };
    // Skipped (null) on a drive with no employment links, such as a wide delivery.
    let (m, emp_s) = match s.count(&emp) {
        Ok(_) => {
            let t = Instant::now();
            let m = s.count(&emp)?;
            (Some(m), Some(t.elapsed().as_secs_f64()))
        }
        Err(_) => (None, None),
    };
    let t = Instant::now();
    s.preview(&aud5, 100, 0, None, false, false)?;
    let prev = t.elapsed().as_secs_f64();
    let wide = Audience { entity: Entity::Person, expr: Some(format!("\"{}\"", big[0].code)), employer_expr: None };
    let t = Instant::now();
    s.preview(&wide, 100, 0, Some("last_name"), false, false)?;
    let sort = t.elapsed().as_secs_f64();
    let exp = Audience { entity: Entity::Person, expr: Some(format!("\"{}\" AND \"{}\"", big[1].code, big[0].code)), employer_expr: None };
    let path = std::env::temp_dir().join("audience-bench.csv");
    let t = Instant::now();
    let rows = s.export(&exp, &path, 3)?;
    let export = t.elapsed().as_secs_f64();
    let _ = std::fs::remove_file(path);
    // Trait search, as typed in the app (first search also loads the model, if any).
    let queries = ["homeowners in ohio", "fishing", "people interested in solar energy",
                   "luxury car buyers", "pet owners with dogs", "small business owners texas",
                   "retired golf", "new parents", "outdoor hunting camping", "cleveland"];
    let t = Instant::now();
    s.search_traits(Entity::Person, queries[0], 15, true);
    let search_first = t.elapsed().as_secs_f64();
    let mut search_max = 0f64;
    let t = Instant::now();
    for q in queries {
        let t1 = Instant::now();
        s.search_traits(Entity::Person, q, 15, true);
        search_max = search_max.max(t1.elapsed().as_secs_f64());
    }
    let search_avg = t.elapsed().as_secs_f64() / queries.len() as f64;
    let n_traits = s.traits(Entity::Person).len();
    println!("{}", serde_json::json!({
        "unlock_and_open_s": unlock, "first_count_cold_s": cold, "count_5_traits_warm_s": warm,
        "count_5_traits_rows": n, "count_people_at_business_warm_s": emp_s, "people_at_business_rows": m,
        "preview_100_s": prev, "sort_wide_top_100_s": sort, "export_s": export, "export_rows": rows,
        "search_first_s": search_first, "search_avg_s": search_avg, "search_max_s": search_max,
        "person_traits_incl_geo": n_traits, "low_memory_mode": s.low_memory,
    }));
    Ok(())
}
