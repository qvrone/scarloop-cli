//! One narrow unix-socket grant on macOS. With the grant for `<dir>/.s.PGSQL.5432` the command can connect to exactly
//! that socket; without it, to a sibling socket, or over TCP it cannot.
#![cfg(target_os = "macos")]

use std::io::Write;
use std::net::TcpListener;
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// Removes the temp folders (and the sockets in them) however the test ends.
struct Cleanup(Vec<PathBuf>);

impl Drop for Cleanup {
    fn drop(&mut self) {
        for p in &self.0 {
            let _ = std::fs::remove_dir_all(p);
        }
    }
}

/// A fresh folder under /tmp, returned in its real spelling (/private/tmp/...): Seatbelt matches the real path.
fn fresh(tag: &str, cleanup: &mut Cleanup) -> PathBuf {
    let p = PathBuf::from(format!("/tmp/qvs-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).unwrap();
    let real = p.canonicalize().unwrap();
    cleanup.0.push(real.clone());
    real
}

const GREETING: &[u8] = b"hello-from-listener\n";

/// Answers every connection with a greeting and closes it, so `nc` sees EOF and exits 0.
fn serve_unix(path: &Path) {
    let l = UnixListener::bind(path).unwrap();
    std::thread::spawn(move || {
        for mut s in l.incoming().flatten() {
            let _ = s.write_all(GREETING);
        }
    });
}

fn serve_tcp() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for mut s in l.incoming().flatten() {
            let _ = s.write_all(GREETING);
        }
    });
    port
}

fn run(work: &Path, command: &[&str], sockets: &[&Path]) -> serde_json::Value {
    let req = serde_json::json!({
        "command": command,
        "cwd": work,
        "allow_write": [work],
        "unix_sockets": sockets,
        "limits": { "wall_ms": 15000 },
    });
    let mut child = Command::new(env!("CARGO_BIN_EXE_scarloop-sandbox"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(req.to_string().as_bytes()).unwrap();
    let out = child.wait_with_output().unwrap();
    serde_json::from_slice(&out.stdout).unwrap_or_else(|e| panic!("bad result {e}: {}", String::from_utf8_lossy(&out.stdout)))
}

/// The command ran under the sandbox (no refusal) and reached the listener.
fn connected(v: &serde_json::Value) -> bool {
    v["error"].is_null()
        && v["exit_code"] == 0
        && v["stdout"].as_str().unwrap_or("").contains("hello-from-listener")
}

/// The command ran under the sandbox (no refusal) and did NOT reach the listener.
fn refused(v: &serde_json::Value) -> bool {
    v["error"].is_null()
        && v["exit_code"] != 0
        && !v["stdout"].as_str().unwrap_or("").contains("hello-from-listener")
}

fn nc_unix(path: &Path) -> Vec<String> {
    vec!["/usr/bin/nc".into(), "-w".into(), "3".into(), "-U".into(), path.to_string_lossy().into_owned()]
}

fn argv(v: &[String]) -> Vec<&str> {
    v.iter().map(String::as_str).collect()
}

#[test]
fn a_unix_socket_grant_reaches_exactly_that_socket() {
    let mut cleanup = Cleanup(Vec::new());
    let work = fresh("work", &mut cleanup);
    // Outside every allow root: the command gets no file access here, only the connect grant.
    let dir = fresh("sock", &mut cleanup);
    let granted = dir.join(".s.PGSQL.5432");
    let sibling = dir.join(".s.PGSQL.5433");
    serve_unix(&granted);
    serve_unix(&sibling);
    let port = serve_tcp();

    let to_granted = nc_unix(&granted);
    let with = run(&work, &argv(&to_granted), &[granted.as_path()]);
    assert!(connected(&with), "connect WITH the grant must succeed: {with}");

    let without = run(&work, &argv(&to_granted), &[]);
    assert!(refused(&without), "connect WITHOUT the grant must fail: {without}");

    let to_sibling = nc_unix(&sibling);
    let sib = run(&work, &argv(&to_sibling), &[granted.as_path()]);
    assert!(refused(&sib), "a sibling socket stays refused under the 5432 grant: {sib}");

    let port_s = port.to_string();
    let tcp = run(&work, &["/usr/bin/nc", "-w", "3", "127.0.0.1", &port_s], &[granted.as_path()]);
    assert!(refused(&tcp), "TCP stays refused under a socket grant: {tcp}");
    assert_eq!(tcp["sandbox"]["network_granted"], false);

    // The grant must be the real spelling: /tmp is a symlink to /private/tmp on macOS, so the /tmp form is refused.
    let alias = format!("/tmp/{}/.s.PGSQL.5432", dir.file_name().unwrap().to_string_lossy());
    let bad = run(&work, &argv(&to_granted), &[Path::new(&alias)]);
    assert_eq!(bad["error"]["code"], "bad_request", "{bad}");
    assert!(bad["error"]["message"].as_str().unwrap_or("").contains("canonical"), "{bad}");
}
