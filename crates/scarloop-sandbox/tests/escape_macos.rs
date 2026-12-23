//! The same escape cases as `escape.rs`, on the macOS runner (sandbox-exec), because the runner is now the live path
//! of `scarloop run` on a Mac. Each denial has a control that shows the same command works when allowed, so a broken
//! command cannot pass as "denied".
#![cfg(target_os = "macos")]
use serde_json::{json, Value};
use std::io::Write;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const BIN: &str = env!("CARGO_BIN_EXE_scarloop-sandbox");

struct Scratch(PathBuf);
impl Scratch {
    fn new(tag: &str) -> Self {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let p = std::env::temp_dir().join(format!("scarloop-sandbox-mac-{tag}-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(p.join("allowed")).unwrap();
        std::fs::create_dir_all(p.join("outside")).unwrap();
        Scratch(p)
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

fn run(req: Value) -> Value {
    let mut child = Command::new(BIN).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    child.stdin.take().unwrap().write_all(req.to_string().as_bytes()).unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "runner exit {:?}: {}", out.status, String::from_utf8_lossy(&out.stderr));
    serde_json::from_slice(&out.stdout).unwrap_or_else(|e| panic!("non-JSON result {e}: {:?}", out.stdout))
}

fn sh(dir: &Path, script: &str) -> Value {
    json!({ "command": ["/bin/sh", "-c", script], "cwd": dir, "allow_write": [dir] })
}

fn alive(pid: i32) -> bool {
    unsafe { libc::kill(pid, 0) == 0 }
}

#[test]
fn read_outside_allow_list_is_denied() {
    let s = Scratch::new("read");
    std::fs::write(s.allowed().join("inside.txt"), "INSIDE-OK").unwrap();
    std::fs::write(s.outside().join("secret.txt"), "TOP-SECRET").unwrap();
    std::os::unix::fs::symlink(s.outside().join("secret.txt"), s.allowed().join("link")).unwrap();
    let script = format!(
        "cat inside.txt; echo; cat {o}/secret.txt; cat link; ls {o}; cat /etc/hosts",
        o = s.outside().display()
    );
    let r = run(sh(&s.allowed(), &script));
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["error"], Value::Null);
    let out = r["stdout"].as_str().unwrap();
    assert!(out.contains("INSIDE-OK"), "control: the allowed file must be readable: {r}");
    assert!(!out.contains("TOP-SECRET"), "read a file outside the allow-list: {r}");
    assert!(!out.contains("localhost"), "read /etc/hosts outside the allow-list: {r}");
    let err = r["stderr"].as_str().unwrap();
    assert!(err.matches("Operation not permitted").count() >= 4, "outside file, symlink, dir listing and /etc must all be denied: {r}");
    assert_eq!(r["sandbox"]["platform"], "macos-sandbox-exec");
}

fn listener() -> (TcpListener, u16) {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    l.set_nonblocking(true).unwrap();
    let port = l.local_addr().unwrap().port();
    (l, port)
}

fn accepted(l: &TcpListener) -> bool {
    let end = Instant::now() + Duration::from_millis(300);
    while Instant::now() < end {
        if l.accept().is_ok() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    false
}

fn connect(port: u16, dir: &Path, network: bool) -> Value {
    run(json!({
        "command": ["/bin/bash", "-c", format!("exec 3<>/dev/tcp/127.0.0.1/{port} && echo CONNECTED")],
        "cwd": dir, "allow_read": [dir], "network": network
    }))
}

#[test]
fn network_denied_without_grant_allowed_with_it() {
    let s = Scratch::new("net");
    let (l, port) = listener();
    let r = connect(port, &s.allowed(), false);
    assert_eq!(r["ok"], true, "{r}");
    assert_ne!(r["exit_code"], 0, "{r}");
    assert!(!r["stdout"].as_str().unwrap().contains("CONNECTED"), "{r}");
    assert!(!accepted(&l), "the listener saw a connection from a sandbox without the grant: {r}");
    assert_eq!(r["sandbox"]["network_granted"], false);
    let r = connect(port, &s.allowed(), true);
    assert_eq!(r["exit_code"], 0, "control: with the grant the connect must work: {r}");
    assert!(accepted(&l), "{r}");
    assert_eq!(r["sandbox"]["network_granted"], true);
}

#[test]
fn time_limit_kills_tree() {
    let s = Scratch::new("time");
    let started = Instant::now();
    let r = run(json!({
        "command": ["/bin/sh", "-c", "sleep 60 & echo $! > bg.pid; sleep 60"],
        "cwd": s.allowed(), "allow_write": [s.allowed()], "limits": { "wall_ms": 500 }
    }));
    assert_eq!(r["timed_out"], true, "{r}");
    assert_eq!(r["signal"], 9, "{r}");
    assert!(started.elapsed() < Duration::from_secs(5), "outlived its limit: {r}");
    let pid: i32 = std::fs::read_to_string(s.allowed().join("bg.pid")).unwrap().trim().parse().unwrap();
    assert!(!alive(pid), "background grandchild {pid} outlived the time limit");
}

#[test]
fn a_daemonising_child_cannot_outlive_the_run() {
    // Without the syscall deny, the child below calls setsid, leaves the process group and writes late.txt after the
    // runner has returned.
    let s = Scratch::new("setsid");
    let script = "use POSIX; my $p = fork; if ($p == 0) { POSIX::setsid(); select(undef,undef,undef,1.5); open(F, q(>late.txt)); print F q(LATE); close F; exit 0 } print qq(PARENT-DONE\\n);";
    let r = run(json!({ "command": ["/usr/bin/perl", "-e", script], "cwd": s.allowed(), "allow_write": [s.allowed()] }));
    assert_eq!(r["exit_code"], 0, "{r}");
    assert!(r["stdout"].as_str().unwrap().contains("PARENT-DONE"), "control: the parent must have run: {r}");
    std::thread::sleep(Duration::from_millis(2500));
    assert!(!s.allowed().join("late.txt").exists(), "a daemonised child outlived the run and wrote a file");
}

#[test]
fn caps_output_and_reports_files_changed() {
    let s = Scratch::new("cap");
    let mut req = sh(&s.allowed(), "yes | head -c 100000; echo oops >&2; echo n > made.txt");
    req["limits"] = json!({ "stdout_bytes": 1000, "stderr_bytes": 2 });
    let r = run(req);
    assert_eq!(r["stdout"].as_str().unwrap().len(), 1000, "{r}");
    assert_eq!(r["stdout_bytes"], 100000);
    assert_eq!(r["stdout_truncated"], true);
    assert_eq!(r["stderr"], "oo");
    let made = s.allowed().canonicalize().unwrap().join("made.txt").display().to_string();
    assert_eq!(r["files_changed"]["created"], json!([made]), "{r}");
}

#[test]
fn bad_requests_spawn_nothing_and_memory_is_reported_honestly() {
    let s = Scratch::new("bad");
    let r = run(json!({ "command": ["/bin/sh", "-c", "touch marker"], "cwd": "relative", "allow_write": [s.allowed()] }));
    assert_eq!(r["error"]["code"], "bad_request", "{r}");
    assert!(!s.allowed().join("marker").exists());
    // macOS has no address-space cap; the result must say the memory limit was not applied.
    let r = run(sh(&s.allowed(), "true"));
    assert_eq!(r["sandbox"]["memory_limit_enforced"], false, "{r}");
}

/// 2026-11-19 (owner): `.scarloop` is Scarloop's own control folder ONLY at the top of the project (and `~/.scarloop`). A folder of that name
/// deeper in the tree (a tracked test fixture such as src/pr-review/qa/fixtures/app/.scarloop) is ordinary project files. Controls show the
/// same command works where it is allowed, so a broken command cannot pass as "denied".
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
    // the fixture: readable, writable, listable (a spec that walks every folder of src/ must not hit a denial)
    let ok = go("cat sub/fixtures/app/.scarloop/state.json && echo more > sub/fixtures/app/.scarloop/new.txt && ls sub/fixtures/app/.scarloop");
    assert_eq!(ok["exit_code"], 0, "{ok}");
    assert!(ok["stdout"].as_str().unwrap().contains("FIXTURE-OK"), "{ok}");
    // the project's own control folder: neither read, listed nor written
    let read = go("cat .scarloop/grants.json");
    assert_ne!(read["exit_code"], 0, "{read}");
    assert!(!read["stdout"].as_str().unwrap().contains("RULES"), "{read}");
    let write = go("echo x > .scarloop/grants.json");
    assert_ne!(write["exit_code"], 0, "{write}");
    assert_eq!(std::fs::read_to_string(a.join(".scarloop/grants.json")).unwrap(), "RULES");
    let plant = go("mkdir -p .scarloop/lessons && echo x > .scarloop/lessons/a");
    assert_ne!(plant["exit_code"], 0, "{plant}");
    assert!(!a.join(".scarloop/lessons").exists());
}

#[test]
fn deny_paths_protect_a_folder_the_command_could_otherwise_reach() {
    let s = Scratch::new("deny");
    let a = s.allowed();
    let home_ctl = s.outside().join(".scarloop");
    std::fs::create_dir_all(&home_ctl).unwrap();
    std::fs::write(home_ctl.join("grants.json"), "HOME-RULES").unwrap();
    // control: with the folder only granted for reading, the command reads it
    let mut open = sh(&a, &format!("cat {}/grants.json", home_ctl.display()));
    open["allow_read"] = json!([s.outside()]);
    let r = run(open);
    assert_eq!(r["exit_code"], 0, "{r}");
    assert!(r["stdout"].as_str().unwrap().contains("HOME-RULES"), "{r}");
    // with deny_paths it cannot read it, write it or create a file in it; a sibling in the same granted root stays readable
    std::fs::write(s.outside().join("sibling.txt"), "SIBLING-OK").unwrap();
    let mut req = sh(&a, &format!("cat {c}/grants.json; echo x > {c}/grants.json; echo y > {c}/new; cat {o}/sibling.txt", c = home_ctl.display(), o = s.outside().display()));
    req["allow_read"] = json!([s.outside()]);
    req["allow_write"] = json!([a, s.outside()]);
    req["deny_paths"] = json!([home_ctl]);
    let r = run(req);
    let out = r["stdout"].as_str().unwrap();
    assert!(!out.contains("HOME-RULES"), "{r}");
    assert!(out.contains("SIBLING-OK"), "{r}");
    assert_eq!(std::fs::read_to_string(home_ctl.join("grants.json")).unwrap(), "HOME-RULES");
    assert!(!home_ctl.join("new").exists());
}


/// `deny_links` refuses the four link calls (link, linkat, symlink, symlinkat), whichever tool makes the link. Each
/// denial has a control: the same commands, on the same folder, without the field, make the links. A hard link to a
/// file in a read-only root (T25 b) is refused either way, and a write that would have gone through such a link
/// changes nothing.
#[test]
fn deny_links_refuses_hard_and_soft_links_and_without_it_they_work() {
    let s = Scratch::new("links");
    let a = s.allowed();
    std::fs::write(a.join("src.txt"), "ORIGINAL").unwrap();
    std::fs::write(s.outside().join("pinned.txt"), "PINNED").unwrap();
    let script = concat!(
        "ln src.txt hard1; echo \"ln-hard=$?\"; ln -s src.txt soft1; echo \"ln-soft=$?\"; ",
        "/usr/bin/perl -e 'print \"perl-hard=\", (link(\"src.txt\", \"hard2\") ? 0 : 1), \"\\n\"; print \"perl-soft=\", (symlink(\"src.txt\", \"soft2\") ? 0 : 1), \"\\n\";'; ",
        "[ -e hard1 ] && echo CHANGED >> hard1; [ -e hard2 ] && echo CHANGED >> hard2; true"
    );
    // control: no field, the links are made and a write through a hard link reaches the source
    let open = run(sh(&a, script));
    let out = open["stdout"].as_str().unwrap();
    for ok in ["ln-hard=0", "ln-soft=0", "perl-hard=0", "perl-soft=0"] {
        assert!(out.contains(ok), "control: {ok} must work without deny_links: {open}");
    }
    assert!(std::fs::read_to_string(a.join("src.txt")).unwrap().contains("CHANGED"), "control: the write went through the hard link");
    for f in ["hard1", "hard2", "soft1", "soft2"] {
        std::fs::remove_file(a.join(f)).unwrap();
    }
    std::fs::write(a.join("src.txt"), "ORIGINAL").unwrap();
    // with the field: every call fails, no link exists, nothing changed
    let mut req = sh(&a, script);
    req["deny_links"] = json!(true);
    let r = run(req);
    let out = r["stdout"].as_str().unwrap();
    for bad in ["ln-hard=1", "ln-soft=1", "perl-hard=1", "perl-soft=1"] {
        assert!(out.contains(bad), "{bad} must be refused with deny_links: {r}");
    }
    for f in ["hard1", "hard2", "soft1", "soft2"] {
        assert!(std::fs::symlink_metadata(a.join(f)).is_err(), "{f} was made under deny_links: {r}");
    }
    assert_eq!(std::fs::read_to_string(a.join("src.txt")).unwrap(), "ORIGINAL");
    // A file in a pinned read-only root cannot be linked into the folder, and stays as it was
    let mut pin = sh(&a, &format!("ln {o}/pinned.txt viapin; echo \"rc=$?\"; [ -e viapin ] && echo X >> viapin; true", o = s.outside().display()));
    pin["allow_read"] = json!([s.outside()]);
    pin["deny_links"] = json!(true);
    let r = run(pin);
    assert!(r["stdout"].as_str().unwrap().contains("rc=1"), "{r}");
    assert!(!a.join("viapin").exists(), "{r}");
    assert_eq!(std::fs::read_to_string(s.outside().join("pinned.txt")).unwrap(), "PINNED");
    // the field is a plain boolean
    let mut bad = sh(&a, "true");
    bad["deny_links"] = json!("yes");
    assert_eq!(run(bad)["error"]["code"], "bad_request");
}

/// `deny_write_names` refuses a WRITE (create, change, remove, rename onto or from) of any path that has one of the
/// names as a segment, at any depth under every write root, whatever the letter case; reading is not touched.
/// Controls: a near name, a name used as a part of a longer name, and the same writes without the field.
#[test]
fn deny_write_names_refuses_writes_at_any_depth_and_case_and_leaves_reads() {
    let s = Scratch::new("names");
    let a = s.allowed();
    std::fs::create_dir_all(a.join("apps/x/deep")).unwrap();
    std::fs::write(a.join("CLAUDE.md"), "HOST-RUN-TEXT").unwrap();
    std::fs::write(a.join("apps/x/.npmrc"), "NESTED-RC").unwrap();
    let writes = [
        "echo x > CLAUDE.md", "echo x > claude.MD", "echo x > apps/x/CLAUDE.md", "echo x > apps/x/deep/Claude.Md", "echo x > apps/x/.npmrc",
        "echo x > apps/x/.NPMRC", "mkdir -p apps/x/.claude && echo x > apps/x/.claude/settings.json", "mkdir .CLAUDE", "mkdir -p apps/y/.claude",
        "mv apps/x/.npmrc apps/x/moved", "rm CLAUDE.md", "rm apps/x/.npmrc", "echo z > apps/x/other && mv apps/x/other apps/x/deep/.npmrc",
        "echo z > ok.txt && mv ok.txt CLAUDE.md",
    ];
    let controls = ["echo x > notclaude.md", "echo x > CLAUDE.md.bak", "echo x > apps/x/xCLAUDE.md", "echo x > apps/x/.npmrcx", "echo x > apps/x/deep/new.txt", "mkdir apps/x/claude-dir"];
    let go = |script: &str, with: bool| {
        let mut req = sh(&a, script);
        if with {
            req["deny_write_names"] = json!(["CLAUDE.md", ".npmrc", ".claude"]);
        }
        run(req)
    };
    // controls without the field: every write works (so a broken command cannot pass as denied)
    let r = go("echo x > apps/x/CLAUDE.md && echo x > apps/x/deep/Claude.Md && mkdir -p apps/x/.claude && echo x > apps/x/.claude/settings.json && echo x > apps/x/.NPMRC", false);
    assert_eq!(r["exit_code"], 0, "control: the writes work without the field: {r}");
    std::fs::remove_dir_all(a.join("apps/x/.claude")).unwrap();
    for f in ["apps/x/CLAUDE.md", "apps/x/deep/Claude.Md", "apps/x/.NPMRC"] {
        let _ = std::fs::remove_file(a.join(f));
    }
    std::fs::write(a.join("apps/x/.npmrc"), "NESTED-RC").unwrap();
    // with the field, each write fails and the tree is as it was
    for w in writes {
        let r = go(w, true);
        assert_ne!(r["exit_code"], 0, "{w} must be refused: {r}");
        assert!(r["stderr"].as_str().unwrap().contains("not permitted"), "{w}: {r}");
    }
    assert_eq!(std::fs::read_to_string(a.join("CLAUDE.md")).unwrap(), "HOST-RUN-TEXT");
    assert_eq!(std::fs::read_to_string(a.join("apps/x/.npmrc")).unwrap(), "NESTED-RC");
    for f in ["apps/x/CLAUDE.md", "apps/x/deep/Claude.Md", "apps/x/.claude", ".CLAUDE", "apps/y/.claude", "apps/x/moved", "apps/x/deep/.npmrc"] {
        assert!(std::fs::symlink_metadata(a.join(f)).is_err(), "{f} exists after a refused write");
    }
    // reads stay: the one thing `deny_paths` cannot do (it denies reading too)
    let r = go("cat CLAUDE.md apps/x/.npmrc; ls apps/x", true);
    assert_eq!(r["exit_code"], 0, "{r}");
    assert!(r["stdout"].as_str().unwrap().contains("HOST-RUN-TEXT") && r["stdout"].as_str().unwrap().contains("NESTED-RC"), "{r}");
    // near names, and names inside longer names, are ordinary
    for c in controls {
        let r = go(c, true);
        assert_eq!(r["exit_code"], 0, "control {c} must work with the field: {r}");
    }
    // a write root that itself sits under a folder of a denied name is not denied as a whole (a worktree lives in `.claude/worktrees/`)
    let wt = s.0.join(".claude/worktrees/w1");
    std::fs::create_dir_all(&wt).unwrap();
    let mut req = sh(&wt, "echo ok > fine.txt && mkdir sub && echo ok > sub/fine2.txt; echo x > CLAUDE.md; echo \"rc=$?\"");
    req["deny_write_names"] = json!(["CLAUDE.md", ".claude"]);
    let r = run(req);
    assert!(wt.join("fine.txt").exists() && wt.join("sub/fine2.txt").exists(), "a root under .claude/ is writable: {r}");
    assert!(r["stdout"].as_str().unwrap().contains("rc=1") && !wt.join("CLAUDE.md").exists(), "{r}");
}

#[test]
fn deny_write_names_rejects_a_name_that_is_not_one_segment() {
    let s = Scratch::new("badnames");
    for bad in [json!([""]), json!(["a/b"]), json!(["."]), json!([".."]), json!(["a\u{0}b"]), json!([1])] {
        let mut req = sh(&s.allowed(), "touch marker");
        req["deny_write_names"] = bad.clone();
        let r = run(req);
        assert_eq!(r["error"]["code"], "bad_request", "{bad}: {r}");
        assert!(!s.allowed().join("marker").exists());
    }
    let mut many = sh(&s.allowed(), "true");
    many["deny_write_names"] = json!((0..65).map(|i| format!("n{i}")).collect::<Vec<_>>());
    assert_eq!(run(many)["error"]["code"], "bad_request");
}

/// With protect_secrets the runner's secret list also holds the credential files the JS look list names (`.npmrc`,
/// `.netrc`, `_netrc`, `.pypirc`, `.git-credentials`, `.docker/config.json`), at any depth: neither read nor written.
/// Controls: a near name.
#[test]
fn protect_secrets_also_covers_the_credential_file_names() {
    let s = Scratch::new("secnames");
    let a = s.allowed();
    std::fs::create_dir_all(a.join("sub/.docker")).unwrap();
    std::fs::create_dir_all(a.join("sub/dot")).unwrap();
    let files = [".npmrc", "sub/.netrc", "sub/_netrc", ".pypirc", "sub/.git-credentials", "sub/.docker/config.json"];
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
        assert!(!r["stdout"].as_str().unwrap().contains("TOKEN-TEXT"), "{f}: {r}");
        let w = go(&format!("echo x > {f}"));
        assert_ne!(w["exit_code"], 0, "{f} must not be writable: {w}");
        assert_eq!(std::fs::read_to_string(a.join(f)).unwrap(), "TOKEN-TEXT");
    }
    let r = go("cat sub/.docker/other.json sub/dot/config.json sub/netrc.txt");
    assert_eq!(r["exit_code"], 0, "near names stay readable: {r}");
    assert!(r["stdout"].as_str().unwrap().contains("OK-OTHER") && r["stdout"].as_str().unwrap().contains("OK-CONFIG"), "{r}");
}

/// A same-length, in-place write that puts the modification time back is still reported as modified (the ctime moves;
/// no call a command can make sets it). Without it the runner reported nothing.
#[test]
fn a_same_length_write_with_the_mtime_put_back_is_reported_modified() {
    let s = Scratch::new("stamp");
    let a = s.allowed();
    std::fs::write(a.join("keep.txt"), "AAAA").unwrap();
    std::fs::write(a.join("untouched.txt"), "BBBB").unwrap();
    // a whole-second mtime, so perl's integer utime can put it back exactly
    let t = Command::new("/usr/bin/touch").args(["-t", "202001020304.05"]).arg(a.join("keep.txt")).status().unwrap();
    assert!(t.success());
    let perl = "my @st = stat('keep.txt'); open(F, '+<', 'keep.txt') or die; print F 'ZZZZ'; close F; utime($st[8], $st[9], 'keep.txt') or die 'utime';";
    let r = run(json!({ "command": ["/usr/bin/perl", "-e", perl], "cwd": a, "allow_write": [a] }));
    assert_eq!(r["exit_code"], 0, "{r}");
    assert_eq!(std::fs::read_to_string(a.join("keep.txt")).unwrap(), "ZZZZ", "control: the content changed in place");
    let keep = a.canonicalize().unwrap().join("keep.txt").display().to_string();
    assert_eq!(r["files_changed"]["modified"], json!([keep]), "{r}");
    assert_eq!(r["files_changed"]["created"], json!([]), "{r}");
    // a read-only command reports nothing (the stamp has no false positives for files it did not write)
    let r = run(sh(&a, "cat keep.txt untouched.txt > /dev/null"));
    assert_eq!(r["files_changed"]["modified"], json!([]), "{r}");
}
