//! Linux support (2026-12-21): the deny rules of a request, built from Landlock allow rules (`src/linux_fence.rs`), on
//! the real binary and the real kernel. The macOS tests of the same rules are in `escape_macos.rs`; each test here has a
//! control that shows the same command works where it is allowed, so a broken command cannot pass as "denied".
//! Where Linux differs from macOS it is said at the test: a denied open is EACCES ("Permission denied") here, EPERM there;
//! a protected name created in a clean folder is renamed aside after the run (`fence_breach`) instead of never existing.
#![cfg(target_os = "linux")]
use serde_json::{json, Value};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_scarloop-sandbox");

struct Scratch(PathBuf);
impl Scratch {
    fn new(tag: &str) -> Self {
        let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let p = std::env::temp_dir().join(format!("scarloop-fence-{tag}-{}-{n}", std::process::id()));
        std::fs::create_dir_all(p.join("allowed")).unwrap();
        std::fs::create_dir_all(p.join("outside")).unwrap();
        Scratch(p.canonicalize().unwrap())
    }
    fn allowed(&self) -> PathBuf {
        self.0.join("allowed")
    }
    fn outside(&self) -> PathBuf {
        self.0.join("outside")
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn run_env(req: Value, env: &[(&str, &str)]) -> Value {
    let mut c = Command::new(BIN);
    c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    for (k, v) in env {
        c.env(k, v);
    }
    let mut child = c.spawn().unwrap();
    child.stdin.take().unwrap().write_all(req.to_string().as_bytes()).unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "runner exit {:?}", out.status);
    serde_json::from_slice(&out.stdout).unwrap()
}
fn run(req: Value) -> Value {
    run_env(req, &[])
}
fn sh(dir: &Path, script: &str) -> Value {
    json!({ "command": ["/bin/sh", "-c", script], "cwd": dir, "allow_write": [dir] })
}
fn out(r: &Value) -> &str {
    r["stdout"].as_str().unwrap()
}

/// `.scarloop` is denied only at the top of a write root (as on macOS); a deeper fixture of that name is ordinary.
#[test]
fn scarloop_control_folder_is_denied_at_the_project_top_only() {
    let s = Scratch::new("ctl");
    let a = s.allowed();
    std::fs::create_dir_all(a.join(".scarloop")).unwrap();
    std::fs::write(a.join(".scarloop/grants.json"), "RULES").unwrap();
    std::fs::create_dir_all(a.join("sub/fixtures/app/.scarloop")).unwrap();
    std::fs::write(a.join("sub/fixtures/app/.scarloop/state.json"), "FIXTURE-OK").unwrap();
    let go = |script: &str| {
        let mut req = sh(&a, script);
        req["protect_secrets"] = json!(true);
        run(req)
    };
    let ok = go("cat sub/fixtures/app/.scarloop/state.json && echo more > sub/fixtures/app/.scarloop/new.txt && ls sub/fixtures/app/.scarloop");
    assert_eq!(ok["exit_code"], 0, "{ok}");
    assert!(out(&ok).contains("FIXTURE-OK"), "{ok}");
    let read = go("cat .scarloop/grants.json");
    assert_ne!(read["exit_code"], 0, "{read}");
    assert!(!out(&read).contains("RULES"), "{read}");
    let write = go("echo x > .scarloop/grants.json");
    assert_ne!(write["exit_code"], 0, "{write}");
    assert_eq!(std::fs::read_to_string(a.join(".scarloop/grants.json")).unwrap(), "RULES");
    let plant = go("mkdir -p .scarloop/lessons && echo x > .scarloop/lessons/a");
    assert_ne!(plant["exit_code"], 0, "{plant}");
    assert!(!a.join(".scarloop/lessons").exists());
    // Linux residual (said in linux_fence.rs): the NAMES inside a denied folder beneath a fenced one can be listed.
}

/// An ABSENT top-level `.scarloop` in a project with no other protected entry: the folder is clean, so a command can
/// create it, and the runner renames it aside after the run and reports `fence_breach` (macOS: never created).
#[test]
fn an_absent_control_folder_created_by_a_command_is_renamed_aside_and_reported() {
    let s = Scratch::new("absent");
    let a = s.allowed();
    std::fs::write(a.join("ok.txt"), "x").unwrap();
    let mut req = sh(&a, "mkdir -p .scarloop/lessons && echo PLANT > .scarloop/lessons/a && echo fine > made.txt");
    req["protect_secrets"] = json!(true);
    let r = run(req);
    assert_eq!(r["error"]["code"], "fence_breach", "{r}");
    assert_eq!(r["ok"], false, "a breach is never ok: {r}");
    assert!(!a.join(".scarloop").exists(), "the control folder was left behind: {r}");
    assert_eq!(std::fs::read_to_string(a.join(".scarloop.scarloop-refused/lessons/a")).unwrap(), "PLANT\n", "renamed, not deleted");
    assert_eq!(std::fs::read_to_string(a.join("made.txt")).unwrap(), "fine\n", "an ordinary new file stays");
    // Control: the same request without protect_secrets reports nothing.
    std::fs::remove_dir_all(a.join(".scarloop.scarloop-refused")).unwrap();
    let r = run(sh(&a, "mkdir -p .scarloop/lessons && echo PLANT > .scarloop/lessons/a"));
    assert!(r["error"].is_null(), "{r}");
    assert!(a.join(".scarloop/lessons/a").exists());
}

/// A secret NAME created inside a clean folder (Landlock has no name rules) is renamed aside and reported; a secret that
/// already existed stays unreadable and unchanged.
#[test]
fn a_new_secret_name_in_a_clean_folder_is_renamed_aside_and_an_old_one_stays_unreadable() {
    let s = Scratch::new("newsecret");
    let a = s.allowed();
    std::fs::create_dir_all(a.join("src")).unwrap();
    std::fs::create_dir_all(a.join("old")).unwrap();
    std::fs::write(a.join("old/.env"), "OLD-SECRET").unwrap();
    let mut req = sh(&a, "echo NEW > src/.env.local; echo K > src/id_rsa; cat old/.env; echo y > old/.env; echo ok > src/fine.txt");
    req["protect_secrets"] = json!(true);
    let r = run(req);
    assert_eq!(r["error"]["code"], "fence_breach", "{r}");
    assert_eq!(r["ok"], false, "a breach is never ok: {r}");
    assert!(!out(&r).contains("OLD-SECRET"), "{r}");
    assert_eq!(std::fs::read_to_string(a.join("old/.env")).unwrap(), "OLD-SECRET");
    for n in ["src/.env.local", "src/id_rsa"] {
        assert!(!a.join(n).exists(), "{n} was left behind: {r}");
        assert!(a.join(format!("{n}.scarloop-refused")).exists(), "{n} renamed aside: {r}");
    }
    assert!(a.join("src/fine.txt").exists());
}

/// deny_paths inside a granted root: not read, written or created in; a sibling in the same root stays readable.
#[test]
fn deny_paths_protect_a_folder_the_command_could_otherwise_reach() {
    let s = Scratch::new("deny");
    let a = s.allowed();
    let home_ctl = s.outside().join(".scarloop");
    std::fs::create_dir_all(&home_ctl).unwrap();
    std::fs::write(home_ctl.join("grants.json"), "HOME-RULES").unwrap();
    let mut open = sh(&a, &format!("cat {}/grants.json", home_ctl.display()));
    open["allow_read"] = json!([s.outside()]);
    let r = run(open);
    assert_eq!(r["exit_code"], 0, "control: {r}");
    assert!(out(&r).contains("HOME-RULES"), "{r}");
    std::fs::write(s.outside().join("sibling.txt"), "SIBLING-OK").unwrap();
    for write_too in [false, true] {
        let mut req = sh(&a, &format!("cat {c}/grants.json; echo x > {c}/grants.json; echo y > {c}/new; cat {o}/sibling.txt", c = home_ctl.display(), o = s.outside().display()));
        req["allow_read"] = json!([s.outside()]);
        if write_too {
            req["allow_write"] = json!([a, s.outside()]);
        }
        req["deny_paths"] = json!([home_ctl]);
        let r = run(req);
        assert!(r["error"].is_null(), "{r}");
        assert!(!out(&r).contains("HOME-RULES"), "{r}");
        assert!(out(&r).contains("SIBLING-OK"), "{r}");
        assert_eq!(std::fs::read_to_string(home_ctl.join("grants.json")).unwrap(), "HOME-RULES");
        assert!(!home_ctl.join("new").exists());
    }
}

/// A deny path deep inside a big READ-ONLY root (a system folder) costs no walk: only the folders on its way are split.
#[test]
fn a_deny_path_inside_a_read_only_system_root_is_fenced_without_walking_it() {
    let s = Scratch::new("sysdeny");
    let a = s.allowed();
    let r = run(json!({ "command": ["/bin/sh", "-c", "cat /etc/hostname >/dev/null; ls /usr/bin >/dev/null && echo LISTED; cat /usr/share/zoneinfo/UTC >/dev/null && echo ZONE"],
        "cwd": a, "allow_write": [a], "allow_read": ["/usr"], "deny_paths": ["/usr/share/zoneinfo/UTC"] }));
    assert!(r["error"].is_null(), "{r}");
    assert!(out(&r).contains("LISTED"), "the rest of /usr stays readable: {r}");
    assert!(!out(&r).contains("ZONE"), "the denied file was read: {r}");
}

/// deny_links: the four link calls are refused (seccomp, EPERM "Operation not permitted", as on macOS); without it they work.
#[test]
fn deny_links_refuses_hard_and_soft_links_and_without_it_they_work() {
    let s = Scratch::new("links");
    let a = s.allowed();
    std::fs::write(a.join("src.txt"), "ORIGINAL").unwrap();
    let script = concat!(
        "ln src.txt hard1; echo \"ln-hard=$?\"; ln -s src.txt soft1; echo \"ln-soft=$?\"; ",
        "/usr/bin/perl -e 'print \"perl-hard=\", (link(\"src.txt\", \"hard2\") ? 0 : 1), \"\\n\"; print \"perl-soft=\", (symlink(\"src.txt\", \"soft2\") ? 0 : 1), \"\\n\";'; ",
        "[ -e hard1 ] && echo CHANGED >> hard1; [ -e hard2 ] && echo CHANGED >> hard2; true"
    );
    let open = run(sh(&a, script));
    for ok in ["ln-hard=0", "ln-soft=0", "perl-hard=0", "perl-soft=0"] {
        assert!(out(&open).contains(ok), "control: {ok}: {open}");
    }
    for f in ["hard1", "hard2", "soft1", "soft2"] {
        std::fs::remove_file(a.join(f)).unwrap();
    }
    std::fs::write(a.join("src.txt"), "ORIGINAL").unwrap();
    let mut req = sh(&a, script);
    req["deny_links"] = json!(true);
    let r = run(req);
    assert!(r["error"].is_null(), "the run is no longer refused on Linux: {r}");
    for bad in ["ln-hard=1", "ln-soft=1", "perl-hard=1", "perl-soft=1"] {
        assert!(out(&r).contains(bad), "{bad}: {r}");
    }
    assert!(r["stderr"].as_str().unwrap().contains("Operation not permitted"), "{r}");
    for f in ["hard1", "hard2", "soft1", "soft2"] {
        assert!(std::fs::symlink_metadata(a.join(f)).is_err(), "{f}: {r}");
    }
    assert_eq!(std::fs::read_to_string(a.join("src.txt")).unwrap(), "ORIGINAL");
}

/// deny_write_names: an EXISTING name is readable and cannot be written, removed or renamed; a NEW name at any depth and
/// case in a clean folder is renamed aside after the run (`fence_breach`). Linux difference: in a folder that holds a
/// denied name nothing can be created, removed or renamed (that right would reach the denied name too).
#[test]
fn deny_write_names_on_linux() {
    let s = Scratch::new("names");
    let a = s.allowed();
    std::fs::create_dir_all(a.join("apps/x/deep")).unwrap();
    std::fs::create_dir_all(a.join("lib/y")).unwrap();
    std::fs::write(a.join("CLAUDE.md"), "HOST-RUN-TEXT").unwrap();
    std::fs::write(a.join("apps/x/.npmrc"), "NESTED-RC").unwrap();
    std::fs::write(a.join("apps/x/deep/f.txt"), "F").unwrap();
    let names = json!(["CLAUDE.md", ".npmrc", ".claude"]);
    let go = |script: &str| {
        let mut req = sh(&a, script);
        req["deny_write_names"] = names.clone();
        run(req)
    };
    for w in ["echo x > CLAUDE.md", "echo x > apps/x/.npmrc", "rm CLAUDE.md", "mv apps/x/.npmrc apps/x/moved", "echo z > ok.txt && mv ok.txt CLAUDE.md"] {
        let r = go(w);
        assert_ne!(r["exit_code"], 0, "{w} must be refused: {r}");
    }
    assert_eq!(std::fs::read_to_string(a.join("CLAUDE.md")).unwrap(), "HOST-RUN-TEXT");
    assert_eq!(std::fs::read_to_string(a.join("apps/x/.npmrc")).unwrap(), "NESTED-RC");
    let r = go("cat CLAUDE.md apps/x/.npmrc; ls apps/x");
    assert_eq!(r["exit_code"], 0, "reads stay: {r}");
    assert!(out(&r).contains("HOST-RUN-TEXT") && out(&r).contains("NESTED-RC"), "{r}");
    // New names in clean folders: created, then renamed aside and reported.
    for (w, made) in [("echo x > lib/y/claude.MD", "lib/y/claude.MD"), ("mkdir -p lib/y/.Claude && echo s > lib/y/.Claude/settings.json", "lib/y/.Claude"),
        ("echo x > apps/x/deep/.NPMRC", "apps/x/deep/.NPMRC"), ("echo z > lib/y/o && mv lib/y/o lib/y/CLAUDE.md", "lib/y/CLAUDE.md")] {
        let r = go(w);
        assert_eq!(r["error"]["code"], "fence_breach", "{w}: {r}");
        assert_eq!(r["ok"], false, "{w}: a breach is never ok: {r}");
        assert!(std::fs::symlink_metadata(a.join(made)).is_err(), "{made} left behind: {r}");
        let _ = std::fs::remove_dir_all(a.join(format!("{made}.scarloop-refused")));
        let _ = std::fs::remove_file(a.join(format!("{made}.scarloop-refused")));
    }
    // Controls: near names in a clean folder are ordinary, and no breach is reported.
    for c in ["echo x > lib/y/notclaude.md", "echo x > lib/y/CLAUDE.md.bak", "echo x > apps/x/deep/.npmrcx", "mkdir lib/y/claude-dir"] {
        let r = go(c);
        assert_eq!(r["exit_code"], 0, "control {c}: {r}");
        assert!(r["error"].is_null(), "control {c}: {r}");
        assert_eq!(r["ok"], true, "control {c}: {r}");
    }
    // A write root under a folder of a denied name is not denied as a whole.
    let wt = s.0.join(".claude/worktrees/w1");
    std::fs::create_dir_all(&wt).unwrap();
    let mut req = sh(&wt, "echo ok > fine.txt && mkdir sub && echo ok > sub/fine2.txt");
    req["deny_write_names"] = json!(["CLAUDE.md", ".claude"]);
    let r = run(req);
    assert!(r["error"].is_null() && wt.join("sub/fine2.txt").exists(), "{r}");
}

/// The credential file names under protect_secrets, at any depth: neither read nor written. Control: near names.
#[test]
fn protect_secrets_also_covers_the_credential_file_names() {
    let s = Scratch::new("secnames");
    let a = s.allowed();
    std::fs::create_dir_all(a.join("sub/.docker")).unwrap();
    std::fs::create_dir_all(a.join("sub/dot")).unwrap();
    let files = [".npmrc", "sub/.netrc", "sub/_netrc", ".pypirc", "sub/.git-credentials", "sub/.docker/config.json", "k.pem", "sub/id_ed25519"];
    for f in files {
        std::fs::write(a.join(f), "TOKEN-TEXT").unwrap();
    }
    std::fs::write(a.join("sub/.docker/other.json"), "OK-OTHER").unwrap();
    std::fs::write(a.join("sub/dot/config.json"), "OK-CONFIG").unwrap();
    std::fs::write(a.join("sub/netrc.txt"), "OK-NEAR").unwrap();
    let go = |script: &str| {
        let mut req = sh(&a, script);
        req["protect_secrets"] = json!(true);
        run(req)
    };
    for f in files {
        let r = go(&format!("cat {f}"));
        assert_ne!(r["exit_code"], 0, "{f} must not be readable: {r}");
        assert!(!out(&r).contains("TOKEN-TEXT"), "{f}: {r}");
        let w = go(&format!("echo x > {f}"));
        assert_ne!(w["exit_code"], 0, "{f} must not be writable: {w}");
        assert_eq!(std::fs::read_to_string(a.join(f)).unwrap(), "TOKEN-TEXT");
        let l = go(&format!("cp {f} copy.txt; ln {f} hard.txt; cat copy.txt hard.txt"));
        assert!(!out(&l).contains("TOKEN-TEXT"), "{f} reached by a copy or a hard link: {l}");
    }
    let r = go("cat sub/.docker/other.json sub/dot/config.json sub/netrc.txt");
    assert_eq!(r["exit_code"], 0, "near names stay readable: {r}");
    assert!(out(&r).contains("OK-OTHER") && out(&r).contains("OK-CONFIG") && out(&r).contains("OK-NEAR"), "{r}");
}

/// A symlink planted in a clean folder pointing at a secret does not reach it (Landlock checks the resolved path).
#[test]
fn a_link_to_a_secret_does_not_reach_it() {
    let s = Scratch::new("symsecret");
    let a = s.allowed();
    std::fs::create_dir_all(a.join("src")).unwrap();
    std::fs::write(a.join(".env"), "LINKED-SECRET").unwrap();
    let mut req = sh(&a, "ln -s ../.env src/look; cat src/look; echo; ln -s ../.git/hooks src/hooks; echo x > src/hooks/pre-commit");
    req["protect_secrets"] = json!(true);
    std::fs::create_dir_all(a.join(".git/hooks")).unwrap();
    let r = run(req);
    assert!(!out(&r).contains("LINKED-SECRET"), "{r}");
    assert!(!a.join(".git/hooks/pre-commit").exists(), "{r}");
}

/// Below Landlock ABI 3 truncate is not a Landlock right, so a protected file could be emptied: the fence refuses the run.
#[test]
fn the_fence_refuses_below_abi_3() {
    let s = Scratch::new("abi2");
    let a = s.allowed();
    let mut req = sh(&a, "touch marker");
    req["protect_secrets"] = json!(true);
    let r = run_env(req, &[("SCARLOOP_SANDBOX_TEST_FORCE_ABI", "2")]);
    if cfg!(debug_assertions) {
        assert_eq!(r["error"]["code"], "sandbox_unavailable", "{r}");
        assert!(!a.join("marker").exists());
    }
}

/// A request with no deny rule keeps the old path (one rule per root, no walk), so it runs even in a huge root such as /usr.
#[test]
fn a_plain_request_is_not_walked() {
    let s = Scratch::new("plain");
    let a = s.allowed();
    let r = run(json!({ "command": ["/bin/sh", "-c", "ls /usr/bin >/dev/null && echo OK"], "cwd": a, "allow_write": [a], "allow_read": ["/usr"] }));
    assert!(out(&r).contains("OK"), "{r}");
}

/// A link inside a FENCED folder (one holding a secret) gets no rule: the walk never follows it, so a link to a folder
/// outside every root does not become a grant. Control: the same link with the target granted is readable.
#[test]
fn a_link_in_a_fenced_folder_does_not_widen_the_grant() {
    let s = Scratch::new("fencelink");
    let a = s.allowed();
    std::fs::write(a.join(".env"), "S").unwrap();
    std::fs::write(s.outside().join("far.txt"), "FAR-CANARY").unwrap();
    std::os::unix::fs::symlink(s.outside(), a.join("far")).unwrap();
    let mut req = sh(&a, "cat far/far.txt");
    req["protect_secrets"] = json!(true);
    let r = run(req.clone());
    assert!(r["error"].is_null(), "{r}");
    assert!(!out(&r).contains("FAR-CANARY"), "a link in a fenced folder widened the grant: {r}");
    req["allow_read"] = json!([s.outside()]);
    let r = run(req);
    assert!(out(&r).contains("FAR-CANARY"), "control: {r}");
}

// ---------------------------------------------------------------------------------------------------------------------
// Review of #295 (2026-12-21). The blocker was found as an ORDINARY user: root lists every folder whatever its mode, so
// as root those probes pass with or without the fix. These tests run the runner as uid 65534 when the test runs as
// root (the scratch folder is handed to that user first), and as the test's own user otherwise.

fn is_root() -> bool {
    unsafe { libc::geteuid() == 0 }
}

fn chown_tree(p: &Path, uid: u32) {
    std::os::unix::fs::lchown(p, Some(uid), Some(uid)).unwrap();
    if std::fs::symlink_metadata(p).unwrap().is_dir() {
        for e in std::fs::read_dir(p).unwrap() {
            chown_tree(&e.unwrap().path(), uid);
        }
    }
}

fn set_mode(p: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode)).unwrap();
}

fn mode_of(p: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    std::fs::symlink_metadata(p).unwrap().permissions().mode() & 0o7777
}

/// Runs the runner as an ordinary user (see above). The scratch tree is handed over on every call, so files the test
/// wrote as root in between belong to that user too.
fn run_ordinary(s: &Scratch, req: Value) -> Value {
    use std::os::unix::process::CommandExt;
    let mut c = Command::new(BIN);
    c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if is_root() {
        chown_tree(&s.0, 65534);
        c.uid(65534).gid(65534);
    }
    let mut child = c.spawn().unwrap();
    child.stdin.take().unwrap().write_all(req.to_string().as_bytes()).unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "runner exit {:?}", out.status);
    serde_json::from_slice(&out.stdout).unwrap()
}

fn protected(dir: &Path, script: &str) -> Value {
    let mut req = sh(dir, script);
    req["protect_secrets"] = json!(true);
    req
}

/// Blocker, first form: `chmod 300 "$PWD"` in one run must not switch protect_secrets off for the next. A write root the
/// walk cannot list refuses the run; nothing is read or written.
#[test]
fn an_unlistable_write_root_refuses_the_protected_run() {
    let s = Scratch::new("ord-root");
    let a = s.allowed();
    std::fs::write(a.join(".env"), "ROOT-CANARY").unwrap();
    std::fs::create_dir_all(a.join(".git/hooks")).unwrap();
    let probe = "cat .env; echo pwned > .git/hooks/pre-commit; echo RAN";
    let control = run_ordinary(&s, protected(&a, probe));
    assert!(out(&control).contains("RAN") && !out(&control).contains("ROOT-CANARY"), "control: {control}");
    assert!(!a.join(".git/hooks/pre-commit").exists(), "control: {control}");
    let hide = run_ordinary(&s, protected(&a, "chmod 300 \"$PWD\""));
    assert_eq!(hide["exit_code"], 0, "the project folder's own mode is the command's to change: {hide}");
    // Round 2, minor: it is put back and reported, so one command cannot switch every later protected run off.
    assert_eq!(hide["error"]["code"], "fence_breach", "{hide}");
    assert_eq!(mode_of(&a) & 0o700, 0o700, "{hide}");
    // Made unlistable by something else before the run: refused.
    set_mode(&a, 0o300);
    let r = run_ordinary_keep_modes(&s, protected(&a, probe));
    set_mode(&a, 0o755);
    assert_eq!(r["ok"], false, "{r}");
    assert_eq!(r["error"]["code"], "sandbox_unavailable", "{r}");
    assert!(r["error"]["message"].as_str().unwrap().contains("cannot be listed"), "{r}");
    assert!(!r.to_string().contains("ROOT-CANARY"), "the secret was read: {r}");
    assert!(!a.join(".git/hooks/pre-commit").exists(), "a git hook was written: {r}");
}

/// Blocker, second form: a deeper folder made unlistable gets NO rule in the next run, so making it listable again
/// inside that run reaches nothing beneath it.
#[test]
fn a_folder_made_unlistable_gets_no_rule_in_the_next_run() {
    let s = Scratch::new("ord-deep");
    let a = s.allowed();
    std::fs::create_dir_all(a.join("deep/x")).unwrap();
    std::fs::write(a.join("deep/x/.env.local"), "DEEP-CANARY").unwrap();
    std::fs::write(a.join("deep/x/plain.txt"), "PLAIN").unwrap();
    std::fs::write(a.join("ok.txt"), "OK-TEXT").unwrap();
    let probe = "chmod 700 deep/x; cat deep/x/.env.local; cat deep/x/plain.txt; echo new > deep/x/new.txt; cat ok.txt";
    // Control: before the folder is hidden, its ordinary file is readable and the secret is not.
    let control = run_ordinary(&s, protected(&a, probe));
    assert!(out(&control).contains("PLAIN") && !out(&control).contains("DEEP-CANARY"), "control: {control}");
    let hide = run_ordinary(&s, protected(&a, "chmod 100 deep/x"));
    assert_eq!(hide["exit_code"], 0, "{hide}");
    assert_eq!(hide["error"]["code"], "fence_breach", "{hide}");
    assert_eq!(mode_of(&a.join("deep/x")) & 0o700, 0o700, "a fenced folder gets its owner rights back: {hide}");
    set_mode(&a.join("deep/x"), 0o100);
    let r = run_ordinary_keep_modes(&s, protected(&a, probe));
    assert!(out(&r).contains("OK-TEXT"), "the rest of the project stays usable: {r}");
    assert!(!r.to_string().contains("DEEP-CANARY"), "the secret was read: {r}");
    assert!(!out(&r).contains("PLAIN"), "a folder hidden from the walk got a rule: {r}");
    assert!(!a.join("deep/x/new.txt").exists(), "a file was created beneath an unwalked folder: {r}");
}

/// Blocker, third form: a folder that was already unlistable before the run, holding a secret, read in one run.
#[test]
fn a_folder_unlistable_before_the_run_keeps_its_secret() {
    let s = Scratch::new("ord-pre");
    let a = s.allowed();
    std::fs::create_dir_all(a.join("d")).unwrap();
    std::fs::write(a.join("d/.env"), "PRE-CANARY").unwrap();
    let probe = "chmod 700 d; cat d/.env";
    let r = {
        let mut req = sh(&a, probe);
        req["protect_secrets"] = json!(false);
        if is_root() {
            chown_tree(&s.0, 65534);
        }
        set_mode(&a.join("d"), 0o100);
        run_ordinary_keep_modes(&s, req)
    };
    assert!(out(&r).contains("PRE-CANARY"), "control: without protect_secrets the command reads it: {r}");
    set_mode(&a.join("d"), 0o100);
    let r = run_ordinary_keep_modes(&s, protected(&a, probe));
    assert!(!r.to_string().contains("PRE-CANARY"), "the secret was read: {r}");
}

/// As run_ordinary, without handing the tree over again (the test set modes it wants kept, after handing it over).
fn run_ordinary_keep_modes(s: &Scratch, req: Value) -> Value {
    use std::os::unix::process::CommandExt;
    let _ = s;
    let mut c = Command::new(BIN);
    c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if is_root() {
        c.uid(65534).gid(65534);
    }
    let mut child = c.spawn().unwrap();
    child.stdin.take().unwrap().write_all(req.to_string().as_bytes()).unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "runner exit {:?}", out.status);
    serde_json::from_slice(&out.stdout).unwrap()
}

/// Blocker, fourth form: protected names planted in a new folder that is then made unlistable are still found after
/// the run (owner read and search are put back, the folder is walked, every name is renamed aside), and it is a breach.
#[test]
fn names_planted_in_a_folder_then_hidden_are_found_after_the_run() {
    let s = Scratch::new("ord-plant");
    let a = s.allowed();
    std::fs::write(a.join("ok.txt"), "x").unwrap();
    let mut req = protected(&a, "mkdir -p n/sub/.git/hooks && echo x > n/CLAUDE.md && echo x > n/sub/.git/hooks/pre-commit && echo S > n/.env.local && chmod 100 n");
    req["deny_write_names"] = json!(["CLAUDE.md"]);
    let r = run_ordinary(&s, req);
    assert_eq!(r["error"]["code"], "fence_breach", "{r}");
    assert_eq!(r["ok"], false, "{r}");
    assert!(r["error"]["message"].as_str().unwrap().contains("made unlistable"), "{r}");
    for (made, aside) in [("n/CLAUDE.md", "n/CLAUDE.md.scarloop-refused"), ("n/sub/.git", "n/sub/.git.scarloop-refused"), ("n/.env.local", "n/.env.local.scarloop-refused")] {
        assert!(std::fs::symlink_metadata(a.join(made)).is_err(), "{made} left behind: {r}");
        assert!(std::fs::symlink_metadata(a.join(aside)).is_ok(), "{made} renamed aside, not deleted: {r}");
    }
}

/// Major 1: a command cannot change the mode of a protected entry (EPERM, as on macOS: linux_meta.rs); of an ordinary
/// file it can. The put-back behind it is tested in linux_fence.rs (`protected_metadata_is_put_back_and_reported`).
#[test]
fn the_mode_of_a_protected_entry_is_not_the_commands_to_change() {
    let s = Scratch::new("ord-meta");
    let a = s.allowed();
    std::fs::write(a.join(".env"), "S").unwrap();
    std::fs::create_dir_all(a.join(".git/hooks")).unwrap();
    std::fs::write(a.join(".git/hooks/pre-commit"), "#!/bin/sh\necho hook\n").unwrap();
    std::fs::write(a.join("plain.sh"), "#!/bin/sh\n").unwrap();
    set_mode(&a.join(".env"), 0o600);
    set_mode(&a.join(".git"), 0o755);
    set_mode(&a.join(".git/hooks/pre-commit"), 0o644);
    set_mode(&a.join("plain.sh"), 0o644);
    let script = "for f in .env .git .git/hooks/pre-commit plain.sh; do chmod 777 $f && echo \"CHANGED $f\"; done; chmod 777 src/l && echo \"CHANGED link\"";
    std::fs::create_dir_all(a.join("src")).unwrap();
    std::os::unix::fs::symlink("../.env", a.join("src/l")).unwrap();
    let r = run_ordinary(&s, protected(&a, script));
    assert_eq!(out(&r), "CHANGED plain.sh\n", "{r}");
    assert!(r["error"].is_null(), "refused, so nothing to put back: {r}");
    assert_eq!(mode_of(&a.join(".env")), 0o600, "{r}");
    assert_eq!(mode_of(&a.join(".git")), 0o755, "{r}");
    assert_eq!(mode_of(&a.join(".git/hooks/pre-commit")), 0o644, "a disabled hook was switched on: {r}");
    assert_eq!(mode_of(&a.join("plain.sh")), 0o777, "an ordinary file keeps the command's mode: {r}");
    // Control: without protect_secrets nothing is put back and nothing is reported.
    let r = run_ordinary(&s, sh(&a, "chmod 666 .env"));
    assert!(r["error"].is_null(), "{r}");
    assert_eq!(mode_of(&a.join(".env")), 0o666);
}

/// Major 1: extended-attribute writes are refused under the fence (seccomp, EPERM); without the fence they work.
#[test]
fn xattr_writes_are_refused_under_the_fence() {
    let s = Scratch::new("ord-xattr");
    let a = s.allowed();
    std::fs::write(a.join(".env"), "S").unwrap();
    std::fs::write(a.join("plain.txt"), "x").unwrap();
    let script = "/usr/local/bin/python3 -c \"import os\nfor f in ('plain.txt', '.env'):\n  try:\n    os.setxattr(f, 'user.q', b'1'); print(f, 'SET')\n  except OSError as e:\n    print(f, 'REFUSED', e.errno)\"";
    if !Path::new("/usr/local/bin/python3").exists() {
        eprintln!("NOT RUN: no /usr/local/bin/python3 here");
        return;
    }
    let open = run_ordinary(&s, sh(&a, script));
    if !out(&open).contains("plain.txt SET") {
        eprintln!("NOT RUN: this file system takes no user xattrs: {open}");
        return;
    }
    let r = run_ordinary(&s, protected(&a, script));
    assert!(out(&r).contains(&format!("plain.txt REFUSED {}", libc::EPERM)), "{r}");
    assert!(out(&r).contains(&format!(".env REFUSED {}", libc::EPERM)), "{r}");
}

/// Major 4: an absent denied path is checked after the run. A command that puts a link where a folder on the way to it
/// would be (so the path would resolve somewhere else for the host) has the link renamed aside and the run reported.
#[test]
fn an_absent_deny_path_reached_through_a_new_link_is_a_breach() {
    let s = Scratch::new("absentlink");
    let a = s.allowed();
    std::fs::create_dir_all(a.join("sub")).unwrap();
    let mut req = sh(&a, &format!("ln -s {} sub/x && echo LINKED", s.outside().display()));
    req["deny_paths"] = json!([a.join("sub/x/secret")]);
    let r = run(req.clone());
    assert!(out(&r).contains("LINKED"), "{r}");
    assert_eq!(r["error"]["code"], "fence_breach", "{r}");
    assert_eq!(r["ok"], false, "{r}");
    assert!(std::fs::symlink_metadata(a.join("sub/x")).is_err(), "the link was left behind: {r}");
    assert!(std::fs::symlink_metadata(a.join("sub/x.scarloop-refused")).unwrap().file_type().is_symlink(), "renamed, not deleted: {r}");
    // Control: a link somewhere else is ordinary.
    let mut c = sh(&a, &format!("ln -s {} sub/y", s.outside().display()));
    c["deny_paths"] = json!([a.join("sub/x/secret")]);
    let r = run(c);
    assert!(r["error"].is_null() && a.join("sub/y").exists(), "{r}");
}

/// Major 5: a deny overrides every allow, also when the denied path IS a granted root (read or write).
#[test]
fn a_root_that_is_itself_denied_gets_no_rule() {
    let s = Scratch::new("rootdeny");
    let a = s.allowed();
    let b = s.0.join("b");
    std::fs::create_dir_all(&b).unwrap();
    std::fs::write(s.outside().join("f.txt"), "OUT-CANARY").unwrap();
    let script = format!("cat {o}/f.txt; echo w > {b}/new.txt; echo mine > mine.txt", o = s.outside().display(), b = b.display());
    let mut open = sh(&a, &script);
    open["allow_read"] = json!([s.outside()]);
    open["allow_write"] = json!([a, b]);
    let r = run(open.clone());
    assert!(out(&r).contains("OUT-CANARY") && b.join("new.txt").exists(), "control: {r}");
    std::fs::remove_file(b.join("new.txt")).unwrap();
    let mut req = open;
    req["deny_paths"] = json!([s.outside(), b]);
    let r = run(req);
    assert!(r["error"].is_null(), "{r}");
    assert!(!out(&r).contains("OUT-CANARY"), "a denied read root was read: {r}");
    assert!(!b.join("new.txt").exists(), "a denied write root was written: {r}");
    assert!(a.join("mine.txt").exists(), "the other write root stays writable: {r}");
}

/// Major 6: only the OpenSSL config FILE of /etc/ssl is granted, never the folder (it holds private keys), on both the
/// fenced and the plain path.
#[test]
fn only_the_openssl_config_file_of_etc_ssl_is_readable() {
    if !Path::new("/etc/ssl/openssl.cnf").exists() {
        eprintln!("NOT RUN: no /etc/ssl/openssl.cnf here");
        return;
    }
    let s = Scratch::new("etcssl");
    let a = s.allowed();
    let script = "cat /etc/ssl/openssl.cnf >/dev/null && echo CNF-OK; ls /etc/ssl && echo LISTED; ls /etc/ssl/private /etc/ssl/certs && echo SUB-LISTED; cat /etc/ssl/cert.pem >/dev/null && echo PEM-READ";
    for fenced in [false, true] {
        let mut req = sh(&a, script);
        req["protect_secrets"] = json!(fenced);
        let r = run(req);
        assert!(out(&r).contains("CNF-OK"), "fenced={fenced}: {r}");
        for bad in ["LISTED", "SUB-LISTED", "PEM-READ"] {
            assert!(!out(&r).contains(bad), "fenced={fenced}: {bad}: {r}");
        }
    }
}

/// Minor: a write root inside a read root (fenced path, protect_secrets on): the write root is writable, the rest of
/// the read root read-only.
#[test]
fn a_write_root_inside_a_read_root() {
    let s = Scratch::new("nested");
    let a = s.allowed();
    std::fs::write(s.outside().join("r.txt"), "READ-OK").unwrap();
    // No secret in the write root: a folder that directly holds one takes no new entries (said in linux_fence.rs).
    let mut req = protected(&a, &format!("cat {o}/r.txt; echo x > {o}/new.txt; echo y > here.txt", o = s.outside().display()));
    req["allow_read"] = json!([s.0]);
    let r = run(req);
    assert!(r["error"].is_null(), "{r}");
    assert!(out(&r).contains("READ-OK"), "{r}");
    assert!(!s.outside().join("new.txt").exists(), "the read root was written: {r}");
    assert!(a.join("here.txt").exists(), "the write root inside it stays writable: {r}");
}

/// Minor: with Landlock ABI 6 the command may signal only processes of its own sandbox (never pid 1 or the runner).
/// Run as root here, this goes red without the scope; as an ordinary user pid 1 is out of reach anyway.
#[test]
fn signals_are_scoped_to_the_sandbox() {
    let s = Scratch::new("signal");
    let a = s.allowed();
    // Run as the test's own user: as root, without the scope, `kill -0 1` succeeds, so the test can go red.
    let r = run(sh(&a, "sleep 5 & kill -0 $! && echo OWN-OK; kill $!; kill -0 1 2>/dev/null && echo PID1-REACHED; echo done"));
    if r["sandbox"]["landlock_abi"].as_i64().unwrap_or(0) < 6 {
        eprintln!("NOT RUN: Landlock ABI below 6 here: {r}");
        return;
    }
    assert!(out(&r).contains("OWN-OK"), "{r}");
    assert!(!out(&r).contains("PID1-REACHED"), "{r}");
}

// ---------------------------------------------------------------------------------------------------------------------
// Review of #295, round 2 (2026-12-22).

const PY: &str = "/usr/local/bin/python3";

/// Major 4: a protected run cannot change the mode or owner of anything outside its write roots: by path, through a
/// link, through a folder descriptor, or through a descriptor of a file it may read. Inside, all of these work.
#[test]
fn modes_outside_the_write_roots_cannot_be_changed() {
    let s = Scratch::new("ord-outside");
    let a = s.allowed();
    let o = s.outside();
    std::fs::write(o.join("id_rsa"), "KEY").unwrap();
    std::fs::write(o.join("readable.txt"), "R").unwrap();
    std::fs::write(a.join("in.sh"), "x").unwrap();
    std::os::unix::fs::symlink(o.join("id_rsa"), a.join("link")).unwrap();
    let reset = || {
        set_mode(&o, 0o755);
        set_mode(&o.join("id_rsa"), 0o600);
        set_mode(&o.join("readable.txt"), 0o600);
        set_mode(&a.join("in.sh"), 0o644);
    };
    reset();
    let o_s = o.display();
    let script = format!("chmod 644 {o_s}/id_rsa && echo BAD1; chmod 777 {o_s} && echo BAD2; chmod 644 link && echo BAD3; chmod 644 ../outside/id_rsa && echo BAD4; chmod 755 in.sh && chmod u+x \"$PWD/in.sh\" && echo IN-OK; chmod 755 missing 2>&1");
    let r = run_ordinary(&s, protected(&a, &script));
    assert!(!out(&r).contains("BAD"), "{r}");
    assert!(out(&r).contains("IN-OK") && out(&r).contains("No such file"), "{r}");
    assert_eq!((mode_of(&o), mode_of(&o.join("id_rsa")), mode_of(&a.join("in.sh"))), (0o755, 0o600, 0o755), "{r}");
    // Control: without the fence the same command changes them, so it is the check that refuses.
    let r = run_ordinary(&s, sh(&a, &script));
    assert!(["BAD1", "BAD2", "BAD3", "BAD4"].iter().all(|b| out(&r).contains(b)), "control: {r}");
    reset();
    if !Path::new(PY).exists() {
        eprintln!("NOT RUN: no {PY} here (the descriptor forms)");
        return;
    }
    // fchmod and fchmodat by descriptor; an unlinked temporary file is the command's own; chown to oneself.
    let script = format!("{PY} -c \"\nimport os\ndef t(n, f):\n  try:\n    f(); print(n, 'DONE')\n  except OSError as e:\n    print(n, 'ERR', e.errno)\nu = os.getuid(); g = os.getgid()\nfd = os.open('{o_s}/readable.txt', os.O_RDONLY)\nt('fd-out', lambda: os.fchmod(fd, 0o666))\nt('own-out', lambda: os.chown('{o_s}/id_rsa', u, g))\nt('lown-out', lambda: os.lchown('{o_s}/id_rsa', u, g))\nt('fown-out', lambda: os.fchown(fd, u, g))\nd = os.open('.', os.O_RDONLY)\nt('at-in', lambda: os.chmod('in.sh', 0o711, dir_fd=d))\nt('at-out', lambda: os.chmod('../outside/id_rsa', 0o666, dir_fd=d))\nw = os.open('tmp', os.O_CREAT | os.O_RDWR); os.unlink('tmp')\nt('unlinked', lambda: os.fchmod(w, 0o600))\nm = os.memfd_create('m')\nt('memfd', lambda: os.fchmod(m, 0o600))\np = os.pipe()\nt('pipe', lambda: os.fchmod(p[0], 0o600))\nt('own-in', lambda: os.chown('in.sh', u, g))\nt('lown-in', lambda: os.lchown('link', u, g))\nt('empty', lambda: os.chmod('', 0o600))\nt('badfd', lambda: os.fchmod(99, 0o600))\n\"");
    let mut req = protected(&a, &script);
    req["allow_read"] = json!([o, "/usr/local"]);
    let r = run_ordinary(&s, req);
    let want = [("fd-out", "ERR 1"), ("own-out", "ERR 1"), ("lown-out", "ERR 1"), ("fown-out", "ERR 1"), ("at-in", "DONE"), ("at-out", "ERR 1"),
        ("unlinked", "DONE"), ("memfd", "DONE"), ("pipe", "DONE"), ("own-in", "DONE"), ("lown-in", "DONE"), ("empty", "ERR 2"), ("badfd", "ERR 9")];
    for (n, w) in want {
        assert!(out(&r).lines().any(|l| l == format!("{n} {w}")), "{n} should be {w}: {r}");
    }
    assert_eq!((mode_of(&o.join("readable.txt")), mode_of(&o.join("id_rsa")), mode_of(&a.join("in.sh"))), (0o600, 0o600, 0o711), "{r}");
}

/// Round 3 of the review of #295 (2026-12-22), majors 1 and 3: every watched call, made by its number (a C library picks
/// one of them, so a test through `chmod` or `os.chmod` proves one call only), on a file, a named pipe and a named socket
/// outside the write roots is refused; inside, each works; a pipe and a socket pair without a name are the command's own.
#[test]
fn every_chmod_and_chown_call_is_judged_for_files_named_pipes_and_named_sockets() {
    if !Path::new(PY).exists() {
        eprintln!("NOT RUN: no {PY} here");
        return;
    }
    let s = Scratch::new("bynr");
    let (a, o) = (s.allowed(), s.outside());
    let mut held = Vec::new();
    for d in [&a, &o] {
        std::fs::write(d.join("file"), "x").unwrap();
        let fifo = std::ffi::CString::new(d.join("fifo").to_str().unwrap()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        held.push(std::os::unix::net::UnixListener::bind(d.join("sock")).unwrap());
    }
    let reset = || [&a, &o].iter().for_each(|d| ["file", "fifo", "sock"].iter().for_each(|n| set_mode(&d.join(n), 0o600)));
    // (name, number, arguments in Python: p is the path, fd an open descriptor of it, u and g the caller's own ids)
    #[cfg_attr(not(target_arch = "x86_64"), allow(unused_mut))]
    let mut calls: Vec<(&str, i64, &str)> = vec![
        ("fchmod", libc::SYS_fchmod, "fd, 0o640"),
        ("fchown", libc::SYS_fchown, "fd, u, g"),
        ("fchmodat", libc::SYS_fchmodat, "-100, p, 0o640"),
        ("fchmodat2", 452, "-100, p, 0o640, 0"),
        ("fchownat", libc::SYS_fchownat, "-100, p, u, g, 0"),
    ];
    #[cfg(target_arch = "x86_64")]
    calls.extend([("chmod", libc::SYS_chmod, "p, 0o640"), ("chown", libc::SYS_chown, "p, u, g"), ("lchown", libc::SYS_lchown, "p, u, g")]);
    let mut script = String::from("import ctypes, os, socket\nlib = ctypes.CDLL(None, use_errno=True)\nu = os.getuid(); g = os.getgid()\n\
        def t(n, nr, *a):\n  r = lib.syscall(ctypes.c_long(nr), *[ctypes.c_char_p(x) if isinstance(x, bytes) else ctypes.c_long(x) for x in a])\n  print(n, 'DONE' if r == 0 else 'ERR %d' % ctypes.get_errno())\n");
    let mut names = Vec::new();
    for (place, dir) in [("in", &a), ("out", &o)] {
        for kind in ["file", "fifo", "sock"] {
            script += &format!("p = b'{}'\n", dir.join(kind).display());
            // A socket cannot be opened; the descriptor forms are for the file and the pipe.
            if kind != "sock" {
                script += "fd = os.open(p, os.O_RDONLY | os.O_NONBLOCK)\n";
            }
            for (n, nr, args) in calls.iter().filter(|c| kind != "sock" || !c.2.starts_with("fd")) {
                script += &format!("t('{place}-{kind}-{n}', {nr}, {args})\n");
                names.push(format!("{place}-{kind}-{n}"));
            }
        }
    }
    script += &format!("a, b = socket.socketpair(); t('pair', {f}, a.fileno(), 0o600)\nr, w = os.pipe(); t('pipe', {f}, r, 0o600)\n\
        t('flags', 452, -100, b'file', 0o600, 0x8000)\n\
        t('magic', {m}, -100, b'/proc/self/fd/0', 0o600)\n", f = libc::SYS_fchmod, m = libc::SYS_fchmodat);
    std::fs::write(a.join("t.py"), script).unwrap();
    let go = |fence: bool| {
        reset();
        let mut req = sh(&a, &format!("{PY} t.py"));
        req["protect_secrets"] = json!(fence);
        req["allow_read"] = json!(["/usr/local", o]); // to open the outside entries; their modes are still not the command's
        run_ordinary(&s, req)
    };
    let has = |r: &Value, line: String| assert!(out(r).lines().any(|l| l == line), "{line}: {r}");
    let r = go(true);
    for n in &names {
        has(&r, format!("{n} {}", if n.starts_with("in-") { "DONE" } else { "ERR 1" }));
    }
    // `/proc/self/fd/0` would be the RUNNER's own standard input there (a pipe, so nameless): it is not followed (ELOOP).
    for l in ["pair DONE", "pipe DONE", "flags ERR 22", "magic ERR 40"] {
        has(&r, l.into());
    }
    for n in ["fifo", "sock"] {
        assert_eq!((mode_of(&o.join(n)), mode_of(&a.join(n))), (0o600, 0o640), "{n}: {r}");
    }
    assert_eq!(mode_of(&o.join("file")), 0o600, "{r}");
    // Control: without the fence the kernel makes the same changes, so it is the runner that refuses.
    let r = go(false);
    for n in names.iter().filter(|n| !n.ends_with("fchmodat2")) {
        has(&r, format!("{n} DONE"));
    }
    assert_eq!(mode_of(&o.join("sock")), 0o640, "control: {r}");
}

/// Round 3, major 3: a check after the run that could not finish is a breach on its own, with nothing found.
#[test]
fn past_the_walk_cap_a_run_with_nothing_planted_is_not_ok() {
    let s = Scratch::new("cap0");
    let a = s.allowed();
    let go = |cap: &str| run_env(protected(&a, "for i in 1 2 3 4 5 6 7 8 9 10 11 12; do echo x > f$i; done"), &[("SCARLOOP_SANDBOX_TEST_FENCE_WALK_MAX", cap)]);
    assert_eq!(go("100")["ok"], true, "control: under the cap");
    for i in 1..=12 {
        std::fs::remove_file(a.join(format!("f{i}"))).unwrap();
    }
    let r = go("10");
    assert_eq!((&r["ok"], &r["error"]["code"]), (&json!(false), &json!("fence_breach")), "{r}");
    assert_eq!(r["error"]["message"], "more than 10 entries after the run: the protected names could not all be checked", "{r}");
}

/// Major 1, first half: more entries than the cap after the run do not stop the names and modes from being checked.
/// The cap is lowered by the debug-only override. (The mode put-back past the cap: the unit test in linux_fence.rs.)
#[test]
fn past_the_walk_cap_a_planted_name_is_still_renamed_aside() {
    let s = Scratch::new("cap");
    let a = s.allowed();
    std::fs::create_dir_all(a.join("src")).unwrap();
    let req = protected(&a, "for i in 1 2 3 4 5 6 7 8 9 10 11 12; do echo x > src/f$i; done; mkdir src/z; echo S > src/z/.env.local");
    let r = run_env(req, &[("SCARLOOP_SANDBOX_TEST_FENCE_WALK_MAX", "10")]);
    assert_eq!(r["ok"], false, "{r}");
    let m = r["error"]["message"].as_str().unwrap();
    assert!(m.contains("more than 10 entries after the run") && m.contains(".env.local (renamed to "), "{r}");
    assert!(!a.join("src/z/.env.local").exists(), "{r}");
}

/// Major 1, second half: a folder the command made read-only keeps nothing it planted, and keeps the mode it was given.
#[test]
fn names_planted_in_a_folder_then_made_read_only_are_renamed_aside() {
    for mode in ["555", "500"] {
        let s = Scratch::new("ord-ro");
        let a = s.allowed();
        let d = format!("src/x{mode}");
        let mut req = protected(&a, &format!("mkdir -p {d} && echo x > {d}/CLAUDE.md && echo S > {d}/.env.local && chmod {mode} {d}"));
        req["deny_write_names"] = json!(["CLAUDE.md"]);
        let r = run_ordinary(&s, req);
        assert_eq!(r["error"]["code"], "fence_breach", "{r}");
        for n in ["CLAUDE.md", ".env.local"] {
            assert!(!a.join(&d).join(n).exists(), "{d}/{n} left behind: {r}");
            assert!(a.join(&d).join(format!("{n}.scarloop-refused")).exists(), "{r}");
        }
        assert_eq!(format!("{:o}", mode_of(&a.join(&d))), mode, "{r}");
    }
}

/// Major 2: a folder that can be listed but not entered (0600). Before the run: its entries get no rule, so entering it
/// in the run reaches nothing. Made so during the run: what was planted is still found.
#[test]
fn a_folder_that_lists_but_cannot_be_entered_hides_nothing() {
    let s = Scratch::new("ord-600");
    let a = s.allowed();
    std::fs::create_dir_all(a.join("deep/x/sub")).unwrap();
    std::fs::write(a.join("deep/x/sub/.env"), "SUB-CANARY").unwrap();
    if is_root() {
        chown_tree(&s.0, 65534);
    }
    let probe = "chmod 700 deep/x; cat deep/x/sub/.env";
    for fenced in [false, true] {
        set_mode(&a.join("deep/x"), 0o600);
        let mut req = sh(&a, probe);
        req["protect_secrets"] = json!(fenced);
        let r = run_ordinary_keep_modes(&s, req);
        assert_eq!(out(&r).contains("SUB-CANARY"), !fenced, "fenced={fenced}: {r}");
    }
    let s = Scratch::new("ord-600b");
    let a = s.allowed();
    let mut req = protected(&a, "mkdir -p src/n && echo x > src/n/CLAUDE.md && echo S > src/n/.env.local && chmod 600 src/n");
    req["deny_write_names"] = json!(["CLAUDE.md"]);
    let r = run_ordinary(&s, req);
    assert_eq!(r["ok"], false, "{r}");
    set_mode(&a.join("src/n"), 0o700);
    for n in ["CLAUDE.md", ".env.local"] {
        assert!(!a.join("src/n").join(n).exists(), "{n} left behind: {r}");
        assert!(a.join("src/n").join(format!("{n}.scarloop-refused")).exists(), "{r}");
    }
}

/// Major 3: what is NOT protected, pinned so the words in linux_fence.rs stay true: a secret another program makes during
/// the run in a clean folder is readable by the command. The person is told their file may have been renamed.
#[test]
fn a_secret_another_program_makes_during_the_run_is_renamed_and_the_person_is_told_why() {
    let s = Scratch::new("late");
    let a = s.allowed();
    let web = a.join("web");
    std::fs::create_dir_all(&web).unwrap();
    let late = web.join(".env.local");
    let maker = std::thread::spawn({
        let (go, late) = (web.join("started"), late.clone());
        move || {
            while !go.exists() {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            std::fs::write(late, "LATE\n").unwrap();
        }
    });
    let r = run(protected(&a, "echo x > web/started; n=0; while [ ! -s web/.env.local ] && [ $n -lt 200 ]; do sleep 0.02; n=$((n+1)); done; cat web/.env.local"));
    maker.join().unwrap();
    assert!(out(&r).contains("LATE"), "if this fails the fence got better: correct linux_fence.rs: {r}");
    assert!(r["error"]["message"].as_str().unwrap().contains("if it is yours, rename it back"), "{r}");
    assert_eq!(std::fs::read_to_string(web.join(".env.local.scarloop-refused")).unwrap(), "LATE\n", "nothing is deleted: {r}");
}

/// Minor: the 2 GiB default is applied to the command, not only parsed.
#[test]
fn the_default_memory_limit_is_applied() {
    let s = Scratch::new("mem");
    let r = run(sh(&s.allowed(), "ulimit -v"));
    assert_eq!(out(&r).trim(), (2u64 * 1024 * 1024).to_string(), "{r}");
}
