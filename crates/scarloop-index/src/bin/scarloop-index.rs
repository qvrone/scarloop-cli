//! `scarloop-index <root> [--repo-map <budget>]`: the index (or the repo map) as JSON on stdout. Used by the benchmark;
//! the TypeScript harness uses the napi addon instead.

use std::io::Write;
use std::path::PathBuf;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(root) = args.first() else {
        eprintln!("usage: scarloop-index <root> [--repo-map <budget>]");
        std::process::exit(2);
    };
    let budget = args.iter().position(|a| a == "--repo-map").and_then(|i| args.get(i + 1)).map(|b| b.parse::<usize>());
    let index = match scarloop_index::index_repo(&PathBuf::from(root)) {
        Ok(i) => i,
        Err(e) => {
            eprintln!("scarloop-index: {e}");
            std::process::exit(1);
        }
    };
    let out = match budget {
        None => serde_json::to_string(&index),
        Some(Ok(b)) => serde_json::to_string(&scarloop_index::repo_map::repo_map(&index, b)),
        Some(Err(_)) => {
            eprintln!("scarloop-index: --repo-map needs a whole number of tokens");
            std::process::exit(2);
        }
    };
    let mut stdout = std::io::stdout().lock();
    stdout.write_all(out.expect("index serialises").as_bytes()).expect("stdout");
}
