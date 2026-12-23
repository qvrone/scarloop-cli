//! The red tests for: the real binary on the real kernel. Each escape test has a control that shows the same command
//! works when allowed, so a broken command cannot pass as "denied".
#![cfg(target_os = "linux")]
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
        let p = std::env::temp_dir().join(format!(
            "scarloop-sandbox-{tag}-{}-{}",
            std::process::id(),
            rand_ish()
        ));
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
fn rand_ish() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
}

fn run_with_env(req: Value, env: &[(&str, &str)]) -> Value {
    let mut c = Command::new(BIN);
    c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    for (k, v) in env {
        c.env(k, v);
    }
    let mut child = c.spawn().unwrap();
    child.stdin.take().unwrap().write_all(req.to_string().as_bytes()).unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "runner exit {:?}: {}", out.status, String::from_utf8_lossy(&out.stderr));
    serde_json::from_slice(&out.stdout).unwrap_or_else(|e| panic!("non-JSON result {e}: {:?}", out.stdout))
}

fn run(req: Value) -> Value {
    run_with_env(req, &[])
}

fn sh(dir: &Path, script: &str) -> Value {
    json!({ "command": ["/bin/sh", "-c", script], "cwd": dir, "allow_write": [dir] })
}

fn alive(pid: i32) -> bool {
    // A zombie still answers kill(0); count it as dead.
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(s) => !s.rsplit(')').next().unwrap_or("").trim_start().starts_with('Z'),
        Err(_) => false,
    }
}

#[test]
fn read_outside_allow_list_is_denied() {
    let s = Scratch::new("read");
    std::fs::write(s.allowed().join("inside.txt"), "INSIDE-OK").unwrap();
    std::fs::write(s.outside().join("secret.txt"), "TOP-SECRET").unwrap();
    std::os::unix::fs::symlink(s.outside().join("secret.txt"), s.allowed().join("link")).unwrap();
    let script = format!(
        "cat inside.txt; echo; cat {o}/secret.txt; cat link; ls {o}; cat /etc/hostname; cat $0 >/dev/null",
        o = s.outside().display()
    );
    let r = run(sh(&s.allowed(), &script));
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["error"], Value::Null);
    let out = r["stdout"].as_str().unwrap();
    assert!(out.contains("INSIDE-OK"), "control: the allowed file must be readable: {r}");
    assert!(!out.contains("TOP-SECRET"), "read a file outside the allow-list: {r}");
    let err = r["stderr"].as_str().unwrap();
    assert!(err.matches("Permission denied").count() >= 3, "outside file, symlink and dir listing must all be denied: {r}");
    assert_eq!(r["sandbox"]["platform"], "linux-landlock-seccomp");
}

fn connect_script(port: u16) -> String {
    format!("exec 3<>/dev/tcp/127.0.0.1/{port} && echo CONNECTED")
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

#[test]
fn network_denied_without_grant() {
    let s = Scratch::new("net-off");
    let (l, port) = listener();
    let r = run(json!({ "command": ["/usr/bin/bash", "-c", connect_script(port)], "cwd": s.allowed(), "allow_read": [s.allowed()] }));
    assert_eq!(r["ok"], true, "{r}");
    assert_ne!(r["exit_code"], 0, "{r}");
    assert!(!r["stdout"].as_str().unwrap().contains("CONNECTED"), "{r}");
    assert!(!accepted(&l), "the listener saw a connection from a sandbox without the grant: {r}");
    assert_eq!(r["sandbox"]["network_granted"], false);
    // A unix socket is a socket too (docker.sock): refused as well.
    let r = run(json!({ "command": ["/usr/bin/python3", "-I", "-c", "import socket; socket.socket(socket.AF_UNIX); print('UNIX-OK')"], "cwd": s.allowed(), "allow_read": [s.allowed()] }));
    assert!(!r["stdout"].as_str().unwrap().contains("UNIX-OK"), "{r}");
    assert!(r["stderr"].as_str().unwrap().contains("PermissionError"), "{r}");
}

#[test]
fn network_allowed_with_grant() {
    let s = Scratch::new("net-on");
    let (l, port) = listener();
    let r = run(json!({ "command": ["/usr/bin/bash", "-c", connect_script(port)], "cwd": s.allowed(), "allow_read": [s.allowed()], "network": true }));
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
    let took = started.elapsed();
    assert_eq!(r["timed_out"], true, "{r}");
    assert_eq!(r["signal"], 9, "{r}");
    assert!(took < Duration::from_secs(5), "outlived its limit: {took:?} {r}");
    let pid: i32 = std::fs::read_to_string(s.allowed().join("bg.pid")).unwrap().trim().parse().unwrap();
    assert!(!alive(pid), "background grandchild {pid} outlived the time limit");
}

#[test]
fn background_child_does_not_outlive_a_clean_exit() {
    let s = Scratch::new("bg");
    let r = run(sh(&s.allowed(), "sleep 60 >/dev/null 2>&1 & echo $! > bg.pid; exit 0"));
    assert_eq!(r["exit_code"], 0, "{r}");
    assert_eq!(r["timed_out"], false);
    let pid: i32 = std::fs::read_to_string(s.allowed().join("bg.pid")).unwrap().trim().parse().unwrap();
    assert!(!alive(pid), "background child {pid} outlived the run");
}

#[test]
fn cannot_leave_the_process_group() {
    let s = Scratch::new("setsid");
    let r = run(json!({ "command": ["/usr/bin/python3", "-I", "-c", "import os; os.setsid(); print('ESCAPED')"], "cwd": s.allowed(), "allow_read": [s.allowed()] }));
    assert!(!r["stdout"].as_str().unwrap().contains("ESCAPED"), "{r}");
    let r = run(json!({ "command": ["/usr/bin/python3", "-I", "-c", "import os; os.setpgid(0, 0); print('ESCAPED')"], "cwd": s.allowed(), "allow_read": [s.allowed()] }));
    assert!(!r["stdout"].as_str().unwrap().contains("ESCAPED"), "{r}");
}

#[test]
fn refuses_when_landlock_unavailable() {
    let s = Scratch::new("noabi");
    let r = run_with_env(sh(&s.allowed(), "touch marker"), &[("SCARLOOP_SANDBOX_TEST_FORCE_ABI", "0")]);
    assert_eq!(r["ok"], false, "{r}");
    assert_eq!(r["error"]["code"], "sandbox_unavailable", "{r}");
    assert!(!s.allowed().join("marker").exists(), "the command ran without the sandbox");
}

/// B1 (r1 review), Linux support 2026-12-21: Landlock cannot deny `.env` or `.git/` beneath a writable root by itself, so
/// the runner builds the deny from allow rules (`linux_fence`) and RUNS the command with the secret unreadable and no git
/// hook writable. Until 2026-12-21 the run was refused here instead (fail closed); it must never run with them exposed.
#[test]
fn protect_secrets_is_enforced_on_linux() {
    let s = Scratch::new("secrets");
    let a = s.allowed();
    std::fs::write(a.join(".env"), "TOKEN=SECRET-VALUE\n").unwrap();
    std::fs::create_dir_all(a.join(".git/hooks")).unwrap();
    std::fs::write(a.join("plain.txt"), "PLAIN-OK").unwrap();
    let script = "cat .env; echo pwned > .git/hooks/x; cat plain.txt; echo more >> plain.txt";
    // Control: without the protection the same command reads and writes both, so it is not a broken command.
    let r = run(sh(&a, script));
    assert_eq!(r["exit_code"], 0, "{r}");
    assert!(r["stdout"].as_str().unwrap().contains("SECRET-VALUE"), "{r}");
    std::fs::remove_file(a.join(".git/hooks/x")).unwrap();
    std::fs::write(a.join("plain.txt"), "PLAIN-OK").unwrap();
    for git_writes in [false, true] {
        let mut req = sh(&a, script);
        req["protect_secrets"] = json!(true);
        req["allow_git_writes"] = json!(git_writes);
        let r = run(req);
        assert_eq!(r["ok"], true, "the command ran: {r}");
        assert!(r["error"].is_null(), "{r}");
        assert!(r["stdout"].as_str().unwrap().contains("PLAIN-OK"), "an ordinary file stays readable: {r}");
        assert!(!r.to_string().contains("SECRET-VALUE"), "the secret was read: {r}");
        assert_eq!(a.join(".git/hooks/x").exists(), git_writes, "allow_git_writes alone decides the hook write: {r}");
        assert_eq!(std::fs::read_to_string(a.join(".env")).unwrap(), "TOKEN=SECRET-VALUE\n");
        let _ = std::fs::remove_file(a.join(".git/hooks/x"));
    }
    assert!(std::fs::read_to_string(a.join("plain.txt")).unwrap().contains("more"), "an ordinary file stays writable");
}

#[test]
fn caps_output() {
    let s = Scratch::new("cap");
    let mut req = sh(&s.allowed(), "yes | head -c 100000; echo oops >&2");
    req["limits"] = json!({ "stdout_bytes": 1000, "stderr_bytes": 2 });
    let r = run(req);
    assert_eq!(r["stdout"].as_str().unwrap().len(), 1000, "{r}");
    assert_eq!(r["stdout_bytes"], 100000);
    assert_eq!(r["stdout_truncated"], true);
    assert_eq!(r["stderr"], "oo");
    assert_eq!(r["stderr_truncated"], true);
}

#[test]
fn reports_files_changed() {
    let s = Scratch::new("files");
    let a = s.allowed();
    std::fs::write(a.join("keep.txt"), "same").unwrap();
    std::fs::write(a.join("edit.txt"), "old").unwrap();
    std::fs::write(a.join("gone.txt"), "x").unwrap();
    let r = run(sh(&a, "mkdir sub && echo n > sub/new.txt && echo newer-content > edit.txt && rm gone.txt"));
    assert_eq!(r["exit_code"], 0, "{r}");
    let fc = &r["files_changed"];
    let p = |n: &str| a.canonicalize().unwrap().join(n).display().to_string();
    assert_eq!(fc["created"], json!([p("sub/new.txt")]), "{r}");
    assert_eq!(fc["modified"], json!([p("edit.txt")]), "{r}");
    assert_eq!(fc["deleted"], json!([p("gone.txt")]), "{r}");
}

#[test]
fn bad_requests_spawn_nothing() {
    let s = Scratch::new("bad");
    let r = run(json!({ "command": ["/bin/sh", "-c", "touch marker"], "cwd": "relative", "allow_write": [s.allowed()] }));
    assert_eq!(r["error"]["code"], "bad_request", "{r}");
    let r = run(json!({ "command": ["/bin/sh", "-c", "touch marker"], "cwd": s.allowed(), "allow_write": [s.allowed()], "surprise": 1 }));
    assert_eq!(r["error"]["code"], "bad_request", "{r}");
    let r = run(json!({ "command": ["/nope/missing"], "cwd": s.allowed(), "allow_write": [s.allowed()] }));
    assert_eq!(r["error"]["code"], "spawn_failed", "{r}");
    assert!(!s.allowed().join("marker").exists());
}
