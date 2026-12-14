//! `audience-core`: command-line front end to the Rust core, mirroring the Python CLI.
//!
//!   AUD_DRIVE=/path/AUDIENCE AUD_PASSPHRASE=... audience-core info
//!   audience-core count   --expr 'geo.state=OH' [--entity business] [--employer 'techstack.Salesforce']
//!   audience-core preview --expr '...' [--limit 20] [--sort last_name] [--desc]
//!   audience-core export  --expr '...' [--path out.csv | --label Ohio] [--columns first_name,last_name,emails]
//!                         [--max-identifiers 3]      (default file: exports/<label>-<date>.csv on the drive)
//!   audience-core traits  "homeowners in ohio"       (plain-words trait search)
//!   audience-core places  --level county --parent OH
//!   audience-core optout  --email someone@example.com | --phone 2165551234
//!                         | --first Jane --last Doe --zip 44101 | --csv optouts.csv  (columns kind,value)
//!   audience-core log     [--limit 20]               (export log, newest first)
//!
//! The passphrase is asked for without echo; AUD_PASSPHRASE is read instead when set
//! (for scripts and tests).

use audience_core::store::{Audience, Entity, Store};
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::Instant;

fn main() {
    if let Err(e) = run() {
        eprintln!("Error: {e}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = args.first().cloned().unwrap_or_else(|| "help".into());
    let mut opts: HashMap<String, String> = HashMap::new();
    let mut flags = Vec::new();
    let mut i = 1;
    while i < args.len() {
        let a = &args[i];
        if let Some(name) = a.strip_prefix("--") {
            if i + 1 < args.len() && !args[i + 1].starts_with("--") {
                opts.insert(name.into(), args[i + 1].clone());
                i += 2;
                continue;
            }
            flags.push(name.to_string());
        }
        i += 1;
    }
    if cmd == "help" {
        println!("commands: info | count | preview | export | traits | places | optout | log");
        println!("options:  --drive PATH (or AUD_DRIVE), --entity person|business, --expr EXPR, --employer EXPR");
        println!("see the header of core/src/bin/cli.rs for every option");
        return Ok(());
    }
    let drive = opts.get("drive").cloned().or_else(|| std::env::var("AUD_DRIVE").ok()).ok_or("set --drive or AUD_DRIVE")?;
    let pw = match std::env::var("AUD_PASSPHRASE") {
        Ok(p) => p,
        Err(_) => rpassword::prompt_password("Passphrase: ")?,
    };
    let t0 = Instant::now();
    let mut store = Store::open(&drive, &pw, if flags.iter().any(|f| f == "low-memory") { Some(true) } else { None })?;
    eprintln!("[unlocked in {:.2}s]", t0.elapsed().as_secs_f64());
    let aud = Audience {
        entity: Entity::parse(opts.get("entity").map(String::as_str).unwrap_or("person"))?,
        expr: opts.get("expr").cloned(),
        employer_expr: opts.get("employer").cloned(),
    };
    let t0 = Instant::now();
    match cmd.as_str() {
        "info" => println!("{}", serde_json::to_string_pretty(&store.meta)?),
        "count" => {
            let (n, reach) = store.count_with_reach(&aud)?;
            println!("{}\n{} ({:.3}s)", aud.describe()?, n, t0.elapsed().as_secs_f64());
            if let Some(r) = reach {
                println!("with email {} · with phone {}", r.email, r.phone);
            }
        }
        "preview" => {
            let limit = opts.get("limit").map(|v| v.parse()).transpose()?.unwrap_or(20);
            let offset = opts.get("offset").map(|v| v.parse()).transpose()?.unwrap_or(0);
            let rows = store.preview(&aud, limit, offset, opts.get("sort").map(String::as_str), flags.iter().any(|f| f == "desc"), flags.iter().any(|f| f == "reveal"))?;
            for r in rows {
                println!("{}", serde_json::to_string(&r)?);
            }
        }
        "export" => {
            let path = match opts.get("path") {
                Some(p) => PathBuf::from(p),
                None => {
                    let label = opts.get("label").map(String::as_str).unwrap_or("audience");
                    let safe: String = label.chars().filter(|c| c.is_ascii_alphanumeric() || " ._-".contains(*c)).collect();
                    let safe = if safe.trim().is_empty() { "audience".to_string() } else { safe.trim().replace(' ', "-") };
                    let day = &audience_core::store::iso_utc(
                        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_secs())[..10];
                    store.root().join("exports").join(format!("{safe}-{day}.csv"))
                }
            };
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let columns: Option<Vec<String>> = opts.get("columns").map(|c| c.split(',').map(|x| x.trim().to_string()).collect());
            let k = opts.get("max-identifiers").map(|v| v.parse()).transpose()?.unwrap_or(3usize).clamp(1, 10);
            let n = store.export_columns(&aud, &path, columns.as_deref(), k, audience_core::store::EXPORT_BATCH, |done, total| {
                eprint!("\r{done} / {total}");
            })?;
            eprintln!();
            println!("Exported {n} rows to {} in {:.2}s", path.display(), t0.elapsed().as_secs_f64());
            println!("Exports are not encrypted. Delete the file once you have used it.");
        }
        "traits" => {
            let q = args.get(1).filter(|a| !a.starts_with("--")).ok_or("give the words to search for")?;
            for m in store.search_traits(aud.entity, q, 15, true) {
                let note = m.trait_.availability_note.map(|n| format!("  [{n}]")).unwrap_or_default();
                println!("{:>10}  {:<45} {}{note}", m.trait_.size, m.trait_.code, m.trait_.label);
            }
        }
        "places" => {
            let level = opts.get("level").map(String::as_str).unwrap_or("state");
            for t in store.list_places(aud.entity, level, opts.get("parent").map(String::as_str))? {
                println!("{:>10}  {:<30} {}", t.size, t.code, t.label);
            }
        }
        "optout" => {
            let n = if let Some(csv) = opts.get("csv") {
                let (m, rows) = store.optout_import_csv(std::path::Path::new(csv), aud.entity)?;
                println!("Read {rows} row(s) from the CSV.");
                m
            } else if let Some(first) = opts.get("first") {
                store.optout_person_by_name(first, opts.get("last").ok_or("--last required")?, opts.get("zip").ok_or("--zip required")?)?
            } else {
                let (kind, v) = if let Some(e) = opts.get("email") { ("email", e) } else { ("phone", opts.get("phone").ok_or("--email, --phone, --first or --csv")?) };
                store.optout(kind, v, aud.entity)?
            };
            println!("Opted out {n} matching record(s).");
        }
        "log" => {
            let limit = opts.get("limit").map(|v| v.parse()).transpose()?.unwrap_or(20);
            for e in store.export_log(limit)? {
                println!("{}  {:>9} rows  {}  {}", e["time"].as_str().unwrap_or(""), e["rows"], e["file"].as_str().unwrap_or(""),
                         e["audience"].as_str().unwrap_or(""));
            }
        }
        other => return Err(format!("unknown command {other}").into()),
    }
    Ok(())
}
