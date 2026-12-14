//! `audience-core`: command-line front end to the Rust core, mirroring the Python CLI.
//!
//!   AUD_DRIVE=/path/AUDIENCE AUD_PASSPHRASE=... audience-core info
//!   audience-core count   --expr 'geo.state=OH' [--entity business] [--employer 'techstack.Salesforce']
//!   audience-core preview --expr '...' [--limit 20] [--sort last_name] [--desc]
//!   audience-core export  --expr '...' --path out.csv
//!   audience-core optout  --email someone@example.com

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
        println!("commands: info | count | preview | export | optout   (see source header)");
        return Ok(());
    }
    let drive = opts.get("drive").cloned().or_else(|| std::env::var("AUD_DRIVE").ok()).ok_or("set --drive or AUD_DRIVE")?;
    let pw = std::env::var("AUD_PASSPHRASE").map_err(|_| "set AUD_PASSPHRASE")?;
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
        "count" => println!("{}\n{} ({:.3}s)", aud.describe()?, store.count(&aud)?, t0.elapsed().as_secs_f64()),
        "preview" => {
            let limit = opts.get("limit").map(|v| v.parse()).transpose()?.unwrap_or(20);
            let offset = opts.get("offset").map(|v| v.parse()).transpose()?.unwrap_or(0);
            let rows = store.preview(&aud, limit, offset, opts.get("sort").map(String::as_str), flags.iter().any(|f| f == "desc"), flags.iter().any(|f| f == "reveal"))?;
            for r in rows {
                println!("{}", serde_json::to_string(&r)?);
            }
        }
        "export" => {
            let path = PathBuf::from(opts.get("path").ok_or("--path required")?);
            let n = store.export(&aud, &path, 3)?;
            println!("Exported {n} rows to {} in {:.2}s", path.display(), t0.elapsed().as_secs_f64());
        }
        "optout" => {
            let (kind, v) = if let Some(e) = opts.get("email") { ("email", e) } else { ("phone", opts.get("phone").ok_or("--email or --phone")?) };
            println!("Opted out {} record(s).", store.optout(kind, v, aud.entity)?);
        }
        other => return Err(format!("unknown command {other}").into()),
    }
    Ok(())
}
