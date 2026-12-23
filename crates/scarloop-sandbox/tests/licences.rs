//! G7: every crate scarloop-sandbox depends on may be used under MIT or Apache-2.0. Since the Cargo workspace the lock
//! file is shared with other crates, so the check lists only what scarloop-sandbox itself depends on (cargo tree -p).
//! One named exception: `unicode-ident`'s extra `AND Unicode-3.0` term covers Unicode data tables used only at compile
//! time by proc macros.
use std::process::Command;

const ALLOWED: &[&str] = &["MIT", "Apache-2.0"];
const DATA_TERM_EXCEPTIONS: &[(&str, &str)] = &[("unicode-ident", "Unicode-3.0")];

fn term_ok(name: &str, term: &str) -> bool {
    let t = term.trim().trim_start_matches('(').trim_end_matches(')');
    if DATA_TERM_EXCEPTIONS.iter().any(|(n, l)| *n == name && *l == t) {
        return true;
    }
    t.split(" OR ").any(|alt| ALLOWED.contains(&alt.trim()))
}

pub fn licence_ok(name: &str, expr: &str) -> bool {
    !expr.trim().is_empty() && expr.split(" AND ").all(|term| term_ok(name, term))
}

#[test]
fn every_dependency_is_mit_or_apache() {
    let out = Command::new(env!("CARGO"))
        .args(["metadata", "--format-version", "1", "--locked", "--manifest-path"])
        .arg(concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml"))
        .output()
        .expect("cargo metadata runs");
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let meta: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    // What scarloop-sandbox itself pulls in, on every platform. `cargo metadata`
    // resolves features across the whole workspace, which would also count crates
    // that only scarloop-index enables; `cargo tree -p` is per package.
    let tree = Command::new(env!("CARGO"))
        .args(["tree", "-p", "scarloop-sandbox", "--target", "all", "-e", "normal,build"])
        .args(["--prefix", "none", "--locked", "--manifest-path"])
        .arg(concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml"))
        .output()
        .expect("cargo tree runs");
    assert!(tree.status.success(), "{}", String::from_utf8_lossy(&tree.stderr));
    let used: std::collections::HashSet<(String, String)> = String::from_utf8_lossy(&tree.stdout)
        .lines()
        .filter_map(|l| {
            let mut it = l.split_whitespace();
            let name = it.next()?.to_string();
            let ver = it.next()?.trim_start_matches('v').to_string();
            Some((name, ver))
        })
        .collect();
    let pkgs: Vec<&serde_json::Value> = meta["packages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|p| used.contains(&(p["name"].as_str().unwrap().to_string(), p["version"].as_str().unwrap().to_string())))
        .collect();
    assert!(pkgs.len() > 5,"metadata listed too few packages: {}", pkgs.len());
    let bad: Vec<String> = pkgs
        .iter()
        .filter_map(|p| {
            let name = p["name"].as_str().unwrap();
            let lic = p["license"].as_str().unwrap_or("");
            (!licence_ok(name, lic)).then(|| format!("{name}: {lic:?}"))
        })
        .collect();
    assert!(bad.is_empty(), "non MIT/Apache dependencies: {bad:?}");
}

#[test]
fn the_check_rejects_other_licences() {
    assert!(!licence_ok("x", "GPL-3.0"));
    assert!(!licence_ok("x", "BSD-3-Clause"));
    assert!(!licence_ok("x", ""));
    assert!(!licence_ok("x", "(MIT OR Apache-2.0) AND Unicode-3.0"));
    assert!(licence_ok("x", "Apache-2.0 OR BSD-3-Clause"));
    assert!(licence_ok("unicode-ident", "(MIT OR Apache-2.0) AND Unicode-3.0"));
}
