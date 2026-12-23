//! macOS isolation: a `sandbox-exec` (Seatbelt) profile. The profile text is
//! built on every OS so it is unit-tested on Linux; only the exec path is
//! macOS-specific (see `run.rs`).
use crate::request::Plan;
use std::path::Path;

pub const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

const SYSTEM_READ: &[&str] = &[
    "/usr", "/bin", "/sbin", "/System", "/Library/Apple", "/private/var/db/dyld",
    "/dev/null", "/dev/urandom", "/dev/random",
];

fn quote(p: &Path) -> String {
    let s = p.to_string_lossy();
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

pub fn profile(plan: &Plan) -> String {
    let mut s = String::from("(version 1)\n(deny default)\n");
    s.push_str("(allow process-exec)\n(allow process-fork)\n(allow signal (target same-sandbox))\n");
    s.push_str("(allow sysctl-read)\n(allow mach-lookup (global-name \"com.apple.system.opendirectoryd.libinfo\"))\n");
    s.push_str("(allow file-read-metadata)\n");
    s.push_str("(allow file-read*");
    for p in SYSTEM_READ {
        s.push_str(&format!(" (subpath {})", quote(Path::new(p))));
    }
    for p in plan.allow_read.iter().chain(plan.allow_write.iter()) {
        s.push_str(&format!(" (subpath {})", quote(p)));
    }
    s.push_str(")\n");
    // Every process opens "/" itself while starting (dyld, libSystem); without this even `true` aborts
    // with SIGABRT on current macOS. Only the directory node, not anything below it.
    s.push_str("(allow file-read-data (literal \"/\"))\n");
    s.push_str("(allow file-write* (literal \"/dev/null\")");
    for p in &plan.allow_write {
        s.push_str(&format!(" (subpath {})", quote(p)));
    }
    s.push_str(")\n");
    // No leaving the runner's process group: a command that calls setsid/setpgid (a daemon, a double
    // fork) would outlive the kill at the end of the run, and macOS has no subreaper to find it. BSD
    // syscall numbers: setpgid 82, setsid 147. The runner's own setpgid runs before this profile applies.
    s.push_str("(deny syscall-unix (syscall-number 82 147))\n");
    // With `deny_links`, no link of any kind from inside the sandbox: a hard link would reach a file the path rules
    // never name, and a link at a fenced name is what `deny_paths` cannot see. Seatbelt's own operations, not syscall
    // numbers (measured 2026-12-09: no syscall number from 1 to 600 stops `ln`; `file-link` stops link(2) and
    // linkat(2), and a `SYMLINK` vnode-type on `file-write-create` stops symlink(2) and symlinkat(2), while ordinary
    // files and folders still create).
    if plan.deny_links {
        s.push_str("(deny file-link)\n(deny file-write-create (vnode-type SYMLINK))\n");
    }
    if plan.network {
        s.push_str("(allow network*)\n");
    }
    // One connect to one named unix socket each (request.rs checked the path is canonical). Never `(allow network*)`:
    // a sibling socket, another folder's socket and TCP stay refused.
    for p in &plan.unix_sockets {
        s.push_str(&format!("(allow network-outbound (remote unix-socket (path-literal {})))\n", quote(p)));
    }
    // Seatbelt is last-match-wins, so these come after every allow above and override them.
    if plan.protect_secrets {
        let creds = credential_names_regex();
        for root in &plan.allow_write {
            let r = regex_escape(&root.to_string_lossy());
            // `.scarloop` is Scarloop's own control folder ONLY at the top of a writable root (the project's). A folder of that name deeper in the
            // tree (a tracked test fixture) is ordinary project files. `~/.scarloop` and any other control folder come in as `deny_paths`.
            s.push_str(&format!(
                "(deny file-read* file-write* (regex #\"^{r}/(.*/)?(\\.env[^/]*|[^/]*\\.(pem|key|p12|pfx)|id_(rsa|ed25519|ecdsa)[^/]*|{creds})$\") (regex #\"^{r}/\\.scarloop(/|$)\"))\n"
            ));
            if !plan.allow_git_writes {
                s.push_str(&format!("(deny file-write* (regex #\"^{r}/(.*/)?\\.git(/|$)\"))\n"));
            }
        }
    }
    // write-only, any depth, case-folded name deny (D15 e). Anchored at each write root, so a root that itself sits
    // under a folder of that name (a worktree in `.claude/worktrees/`) is not denied as a whole. Seatbelt has no case
    // flag: each letter is a two-letter class.
    if !plan.deny_write_names.is_empty() {
        let names: Vec<String> = plan.deny_write_names.iter().map(|n| fold_regex(n)).collect();
        for root in &plan.allow_write {
            let r = regex_escape(&root.to_string_lossy());
            s.push_str(&format!("(deny file-write* (regex #\"^{r}/(.*/)?({})(/|$)\"))\n", names.join("|")));
        }
    }
    for p in &plan.deny_paths {
        s.push_str(&format!("(deny file-read* file-write* (subpath {}))\n", quote(p)));
    }
    s
}

/// A name as a Seatbelt regex that matches it in any letter case: every letter becomes `[xX]`, every other character is escaped.
fn fold_regex(name: &str) -> String {
    let mut out = String::with_capacity(name.len() * 4);
    for c in name.chars() {
        let (mut l, mut u) = (c.to_lowercase(), c.to_uppercase());
        match (l.next(), u.next()) {
            (Some(lo), Some(up)) if lo != up && l.next().is_none() && u.next().is_none() => {
                out.push('[');
                out.push(lo);
                out.push(up);
                out.push(']');
            }
            _ => out.push_str(&regex_escape(&c.to_string())),
        }
    }
    out
}

/// The credential files a package manager, registry client or git keeps a login in, as alternatives of the secret
/// pattern: `.npmrc`/`_npmrc`, `.netrc`/`_netrc`, `.pypirc`/`_pypirc`, `.git-credentials`, `.docker/config.json`.
/// Case-folded like the JS list (`/i`).
fn credential_names_regex() -> String {
    format!("[._]{}|{}|{}", fold_group(&["npmrc", "netrc", "pypirc"]), fold_regex(".git-credentials"), fold_regex(".docker/config.json"))
}

fn fold_group(names: &[&str]) -> String {
    format!("({})", names.iter().map(|n| fold_regex(n)).collect::<Vec<_>>().join("|"))
}

/// A path as a literal inside a Seatbelt regex: every regex metacharacter and the quote are escaped.
fn regex_escape(p: &str) -> String {
    let mut out = String::with_capacity(p.len() * 2);
    for c in p.chars() {
        if "\\.^$|?*+()[]{}\"".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::path::PathBuf;

    fn plan(network: bool) -> Plan {
        Plan {
            command: vec!["true".into()],
            cwd: PathBuf::from("/w"),
            allow_read: vec![PathBuf::from("/r")],
            allow_write: vec![PathBuf::from("/w\"x")],
            network,
            protect_secrets: false,
            deny_paths: vec![],
            allow_git_writes: false,
            unix_sockets: vec![],
            deny_write_names: vec![],
            deny_links: false,
            env: BTreeMap::new(),
            wall_ms: 1000,
            cpu_s: 1,
            memory_bytes: 1 << 24,
            stdout_cap: 10,
            stderr_cap: 10,
        }
    }

    #[test]
    fn profile_denies_by_default_and_grants_only_what_is_asked() {
        let off = profile(&plan(false));
        assert!(off.starts_with("(version 1)\n(deny default)\n"));
        assert!(!off.contains("network"), "no network rule without the grant");
        assert!(off.contains("(allow file-read-data (literal \"/\"))"));
        assert!(off.contains("(deny syscall-unix (syscall-number 82 147))"));
        assert!(off.contains("(subpath \"/r\")"));
        assert!(off.contains("(allow file-write* (literal \"/dev/null\") (subpath \"/w\\\"x\"))"));
        assert!(!off.contains("file-write* (subpath \"/r\")"));
        assert!(profile(&plan(true)).contains("(allow network*)"));
    }

    #[test]
    fn protect_secrets_denies_secret_files_and_git_writes_after_the_allows() {
        let mut p = plan(false);
        p.allow_write = vec![PathBuf::from("/w/my.proj")];
        p.protect_secrets = true;
        let prof = profile(&p);
        let deny = prof.find("(deny file-read* file-write* (regex").expect("secret deny present");
        assert!(deny > prof.find("(allow file-write*").unwrap(), "deny comes after the allow (last match wins)");
        assert!(prof.contains(r#"^/w/my\.proj/(.*/)?(\.env[^/]*|"#), "{prof}");
        assert!(prof.contains(r#"(deny file-write* (regex #"^/w/my\.proj/(.*/)?\.git(/|$)"))"#), "{prof}");
        assert!(!profile(&plan(false)).contains("(deny file-read*"), "off unless asked");
    }

    #[test]
    fn scarloop_control_folder_is_denied_only_at_the_top_of_a_write_root() {
        let mut p = plan(false);
        p.allow_write = vec![PathBuf::from("/w/proj")];
        p.protect_secrets = true;
        let prof = profile(&p);
        assert!(prof.contains(r#"(regex #"^/w/proj/\.scarloop(/|$)")"#), "top-level .scarloop denied: {prof}");
        assert!(!prof.contains(r#"(.*/)?\.scarloop"#), "a .scarloop deeper in the tree is not denied: {prof}");
    }

    #[test]
    fn deny_paths_are_denied_after_every_allow_and_without_protect_secrets() {
        let mut p = plan(false);
        p.allow_write = vec![PathBuf::from("/w/proj")];
        p.deny_paths = vec![PathBuf::from("/h/.scarloop")];
        let prof = profile(&p);
        let deny = prof.find(r#"(deny file-read* file-write* (subpath "/h/.scarloop"))"#).expect("deny_paths rule present");
        assert!(deny > prof.find("(allow file-write*").unwrap(), "deny comes after the allow (last match wins)");
        assert!(!profile(&plan(false)).contains("(subpath \"/h/.scarloop\")"));
    }

    #[test]
    fn allow_git_writes_lifts_only_the_git_deny() {
        let mut p = plan(false);
        p.allow_write = vec![PathBuf::from("/w/proj")];
        p.protect_secrets = true;
        p.allow_git_writes = true;
        let prof = profile(&p);
        assert!(prof.contains("(deny file-read* file-write* (regex"), "secrets stay denied: {prof}");
        assert!(!prof.contains(r#"\.git(/|$)"))"#), "{prof}");
    }

    #[test]
    fn no_socket_grant_leaves_the_profile_byte_identical() {
        let expected = concat!(
            "(version 1)\n(deny default)\n",
            "(allow process-exec)\n(allow process-fork)\n(allow signal (target same-sandbox))\n",
            "(allow sysctl-read)\n(allow mach-lookup (global-name \"com.apple.system.opendirectoryd.libinfo\"))\n",
            "(allow file-read-metadata)\n",
            "(allow file-read* (subpath \"/usr\") (subpath \"/bin\") (subpath \"/sbin\") (subpath \"/System\") (subpath \"/Library/Apple\")",
            " (subpath \"/private/var/db/dyld\") (subpath \"/dev/null\") (subpath \"/dev/urandom\") (subpath \"/dev/random\")",
            " (subpath \"/r\") (subpath \"/w\\\"x\"))\n",
            "(allow file-read-data (literal \"/\"))\n",
            "(allow file-write* (literal \"/dev/null\") (subpath \"/w\\\"x\"))\n",
            "(deny syscall-unix (syscall-number 82 147))\n",
        );
        assert_eq!(profile(&plan(false)), expected);
    }

    #[test]
    fn each_socket_grant_is_one_path_literal_rule_and_never_network_star() {
        let mut p = plan(false);
        p.allow_write = vec![PathBuf::from("/w/proj")];
        p.protect_secrets = true;
        p.deny_paths = vec![PathBuf::from("/h/.scarloop")];
        p.unix_sockets = vec![PathBuf::from("/s/.s.PGSQL.5432"), PathBuf::from("/t/.s.PGSQL.6543")];
        let prof = profile(&p);
        assert_eq!(prof.matches("remote unix-socket").count(), 2, "{prof}");
        for path in ["/s/.s.PGSQL.5432", "/t/.s.PGSQL.6543"] {
            let line = format!("(allow network-outbound (remote unix-socket (path-literal \"{path}\")))\n");
            assert_eq!(prof.matches(line.as_str()).count(), 1, "{prof}");
            let at = prof.find(line.as_str()).unwrap();
            assert!(at < prof.find("(deny file-read* file-write* (regex").unwrap(), "before the deny rules: {prof}");
            assert!(at < prof.find("(deny file-read* file-write* (subpath").unwrap(), "before the deny rules: {prof}");
        }
        assert!(!prof.contains("(allow network*)"), "a socket grant never implies network: {prof}");
        assert!(!prof.contains("subpath \"/s\""), "no file access to the socket folder: {prof}");

        p.network = true;
        let both = profile(&p);
        assert_eq!(both.matches("(allow network*)").count(), 1);
        assert!(both.find("(allow network*)").unwrap() < both.find("remote unix-socket").unwrap());
    }

    #[test]
    fn deny_links_adds_two_operation_rules_and_off_adds_nothing() {
        let off = profile(&plan(false));
        assert!(!off.contains("file-link") && !off.contains("SYMLINK"), "no link rule unless asked: {off}");
        assert!(off.contains("(deny syscall-unix (syscall-number 82 147))\n"), "setsid/setpgid stay denied");
        let mut p = plan(false);
        p.deny_links = true;
        let on = profile(&p);
        let rules = "(deny file-link)\n(deny file-write-create (vnode-type SYMLINK))\n";
        assert_eq!(on.matches(rules).count(), 1, "{on}");
        assert_eq!(on.replace(rules, ""), off, "the field adds exactly those two lines");
        assert!(on.find(rules).unwrap() > on.find("(allow file-write*").unwrap(), "after the allows: last match wins");
    }

    #[test]
    fn deny_write_names_is_a_write_only_case_folded_any_depth_rule_per_write_root_after_the_allows() {
        let mut p = plan(false);
        p.allow_write = vec![PathBuf::from("/w/my.proj"), PathBuf::from("/s/scratch")];
        p.deny_write_names = vec!["CLAUDE.md".into(), ".claude".into()];
        let prof = profile(&p);
        for r in [r"/w/my\.proj", "/s/scratch"] {
            let line = format!(r#"(deny file-write* (regex #"^{r}/(.*/)?([cC][lL][aA][uU][dD][eE]\.[mM][dD]|\.[cC][lL][aA][uU][dD][eE])(/|$)"))"#);
            assert_eq!(prof.matches(line.as_str()).count(), 1, "{line}\n{prof}");
            assert!(prof.find(line.as_str()).unwrap() > prof.find("(allow file-write*").unwrap(), "after the allow: last match wins");
        }
        assert!(!prof.contains("(deny file-read*"), "write only: reading is not denied: {prof}");
        assert!(!profile(&plan(false)).contains("(deny file-write*"), "off unless asked");
    }

    #[test]
    fn fold_regex_turns_letters_into_classes_and_escapes_the_rest() {
        assert_eq!(fold_regex(".npmrc"), r"\.[nN][pP][mM][rR][cC]");
        assert_eq!(fold_regex("a+b"), r"[aA]\+[bB]");
        assert_eq!(fold_regex("1-_"), r"1-_");
    }

    #[test]
    fn protect_secrets_names_the_credential_files_too() {
        let mut p = plan(false);
        p.allow_write = vec![PathBuf::from("/w/proj")];
        p.protect_secrets = true;
        let prof = profile(&p);
        assert!(prof.contains(r#"id_(rsa|ed25519|ecdsa)[^/]*|[._]([nN][pP][mM][rR][cC]|[nN][eE][tT][rR][cC]|[pP][yY][pP][iI][rR][cC])|\.[gG][iI][tT]-[cC][rR][eE][dD][eE][nN][tT][iI][aA][lL][sS]|\.[dD][oO][cC][kK][eE][rR]/[cC][oO][nN][fF][iI][gG]\.[jJ][sS][oO][nN])$"#), "{prof}");
    }
}
