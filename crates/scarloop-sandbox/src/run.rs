//! Spawn the command under the platform sandbox, cap its output, enforce the
//! wall-clock limit by killing its whole process tree, and diff the writable
//! roots. Never runs a command without the sandbox fully applied.
use crate::request::Plan;
use crate::snapshot::{self, FilesChanged};
use serde::Serialize;
use std::io::Read;
use std::process::{Command, Stdio};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

#[derive(Debug, Serialize)]
pub struct ErrorInfo {
    pub code: &'static str,
    pub message: String,
}

#[derive(Debug, Serialize)]
pub struct SandboxInfo {
    pub platform: &'static str,
    pub landlock_abi: Option<i32>,
    pub network_granted: bool,
    /// False where the OS has no address-space cap (macOS): the memory limit was requested, not applied.
    pub memory_limit_enforced: bool,
}

#[derive(Debug, Serialize)]
pub struct RunResult {
    pub ok: bool,
    pub exit_code: Option<i32>,
    pub signal: Option<i32>,
    pub timed_out: bool,
    pub duration_ms: u64,
    pub stdout: String,
    pub stderr: String,
    pub stdout_bytes: u64,
    pub stderr_bytes: u64,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
    pub files_changed: FilesChanged,
    pub sandbox: SandboxInfo,
    pub error: Option<ErrorInfo>,
}

impl RunResult {
    pub fn failed(code: &'static str, message: String, sandbox: SandboxInfo) -> Self {
        RunResult {
            ok: false,
            exit_code: None,
            signal: None,
            timed_out: false,
            duration_ms: 0,
            stdout: String::new(),
            stderr: String::new(),
            stdout_bytes: 0,
            stderr_bytes: 0,
            stdout_truncated: false,
            stderr_truncated: false,
            files_changed: FilesChanged::default(),
            sandbox,
            error: Some(ErrorInfo { code, message }),
        }
    }
}

#[cfg(target_os = "linux")]
pub const PLATFORM: &str = "linux-landlock-seccomp";
#[cfg(target_os = "macos")]
pub const PLATFORM: &str = "macos-sandbox-exec";
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub const PLATFORM: &str = "unsupported";

/// Reads one pipe to EOF, keeping at most `cap` bytes and counting the rest.
fn reader<R: Read + Send + 'static>(mut pipe: R, cap: usize) -> JoinHandle<(Vec<u8>, u64)> {
    std::thread::spawn(move || {
        let mut kept = Vec::new();
        let mut total = 0u64;
        let mut buf = [0u8; 8192];
        loop {
            match pipe.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    total += n as u64;
                    let room = cap.saturating_sub(kept.len());
                    kept.extend_from_slice(&buf[..n.min(room)]);
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        (kept, total)
    })
}

fn set_rlimits(cpu_s: u64, memory_bytes: u64) -> std::io::Result<()> {
    let set = |res, soft: u64, hard: u64| {
        let lim = libc::rlimit { rlim_cur: soft as libc::rlim_t, rlim_max: hard as libc::rlim_t };
        if unsafe { libc::setrlimit(res, &lim) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    };
    set(libc::RLIMIT_CPU, cpu_s, cpu_s + 1)?;
    // macOS refuses RLIMIT_AS with EINVAL (the kernel does not support an address-space cap), so
    // there the memory limit is NOT enforced and the result says so (`memory_limit_enforced`).
    // Elsewhere a failure to set it still stops the command from running.
    #[cfg(not(target_os = "macos"))]
    set(libc::RLIMIT_AS, memory_bytes, memory_bytes)?;
    #[cfg(target_os = "macos")]
    let _ = memory_bytes;
    set(libc::RLIMIT_CORE, 0, 0)?;
    Ok(())
}

/// Pids whose parent is this runner (orphans reparent here: we are a
/// child subreaper on Linux).
#[cfg(target_os = "linux")]
fn own_children() -> Vec<i32> {
    let me = std::process::id() as i32;
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir("/proc") else { return out };
    for e in rd.flatten() {
        let Some(pid) = e.file_name().to_str().and_then(|s| s.parse::<i32>().ok()) else { continue };
        let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else { continue };
        // Fields after the last ')': state ppid ...
        let Some(rest) = stat.rfind(')').map(|i| &stat[i + 1..]) else { continue };
        let mut f = rest.split_whitespace();
        let ppid = f.nth(1).and_then(|s| s.parse::<i32>().ok());
        if ppid == Some(me) {
            out.push(pid);
        }
    }
    out
}

#[cfg(not(target_os = "linux"))]
fn own_children() -> Vec<i32> {
    Vec::new()
}

/// Kills the command's process group, then every process still parented to
/// the runner, and reaps until nothing is left (bounded).
fn kill_tree(pgid: i32) {
    for _ in 0..200 {
        unsafe { libc::kill(-pgid, libc::SIGKILL) };
        let kids = own_children();
        for k in &kids {
            unsafe { libc::kill(*k, libc::SIGKILL) };
        }
        loop {
            let r = unsafe { libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) };
            if r <= 0 {
                break;
            }
        }
        let group_gone = unsafe { libc::kill(-pgid, 0) } != 0;
        if group_gone && own_children().is_empty() {
            return;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn base_command(plan: &Plan) -> Command {
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = Command::new(crate::macos::SANDBOX_EXEC);
        c.arg("-p").arg(crate::macos::profile(plan)).arg("--").args(&plan.command);
        c
    };
    #[cfg(not(target_os = "macos"))]
    let mut cmd = {
        let mut c = Command::new(&plan.command[0]);
        c.args(&plan.command[1..]);
        c
    };
    cmd.current_dir(&plan.cwd)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", &plan.cwd)
        .envs(&plan.env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    cmd
}

pub fn execute(plan: Plan) -> RunResult {
    #[cfg(target_os = "linux")]
    let abi = crate::linux::kernel_abi();
    #[cfg(not(target_os = "linux"))]
    let abi: i32 = 0;
    let info = || SandboxInfo {
        platform: PLATFORM,
        landlock_abi: if cfg!(target_os = "linux") { Some(abi) } else { None },
        network_granted: plan.network,
        memory_limit_enforced: cfg!(not(target_os = "macos")),
    };
    if cfg!(not(any(target_os = "linux", target_os = "macos"))) {
        return RunResult::failed("unsupported_platform", format!("no sandbox for {}", std::env::consts::OS), info());
    }
    #[cfg(target_os = "macos")]
    if !std::path::Path::new(crate::macos::SANDBOX_EXEC).exists() {
        return RunResult::failed("sandbox_unavailable", "sandbox-exec not found".into(), info());
    }

    let mut cmd = base_command(&plan);
    let (cpu_s, mem) = (plan.cpu_s, plan.memory_bytes);
    #[cfg(target_os = "linux")]
    let fence: Option<crate::linux_fence::Fence>;
    #[cfg(target_os = "linux")]
    let mut meta_from: Option<std::os::fd::OwnedFd> = None;

    #[cfg(target_os = "linux")]
    {
        let (mut prepared, fence_plan) = match crate::linux::prepare(&plan) {
            Ok(p) => p,
            Err(m) => return RunResult::failed("sandbox_unavailable", m, info()),
        };
        fence = fence_plan;
        if fence.is_some() {
            match crate::linux_meta::channel() {
                Ok((ours, theirs)) => {
                    prepared.meta = Some((crate::linux_meta::filter(), theirs));
                    meta_from = Some(ours);
                }
                Err(e) => return RunResult::failed("sandbox_unavailable", format!("the chmod check could not be set up: {e}"), info()),
            }
        }
        unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) };
        let mut prepared = Some(prepared);
        unsafe {
            use std::os::unix::process::CommandExt;
            cmd.pre_exec(move || {
                // Group first: seccomp below forbids setpgid/setsid, so the
                // whole tree stays in this group and one kill reaches it.
                if libc::setpgid(0, 0) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                set_rlimits(cpu_s, mem)?;
                let p = prepared
                    .take()
                    .ok_or_else(|| std::io::Error::from_raw_os_error(crate::linux::SANDBOX_ERRNO))?;
                crate::linux::apply_in_child(p)
            });
        }
    }
    #[cfg(target_os = "macos")]
    unsafe {
        use std::os::unix::process::CommandExt;
        cmd.pre_exec(move || {
            if libc::setpgid(0, 0) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            set_rlimits(cpu_s, mem)
        });
    }

    let before = snapshot::take(&plan.allow_write);
    let started = Instant::now();
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            #[cfg(target_os = "linux")]
            if e.raw_os_error() == Some(crate::linux::SANDBOX_ERRNO) {
                return RunResult::failed("sandbox_unavailable", "the sandbox could not be fully applied".into(), info());
            }
            return RunResult::failed("spawn_failed", format!("{}: {e}", plan.command[0]), info());
        }
    };
    let pgid = child.id() as i32;
    // Under the fence the command's chmod and chown calls wait for this thread (linux_meta.rs); without it they never end.
    #[cfg(target_os = "linux")]
    let keeper = match (&fence, &meta_from) {
        (Some(f), Some(from)) => match crate::linux_meta::Keeper::start(from, f.policy()) {
            Ok(k) => Some(k),
            Err(e) => {
                kill_tree(pgid);
                let _ = child.wait();
                return RunResult::failed("sandbox_unavailable", format!("the chmod check could not be started: {e}"), info());
            }
        },
        _ => None,
    };
    let out = reader(child.stdout.take().expect("piped"), plan.stdout_cap);
    let err = reader(child.stderr.take().expect("piped"), plan.stderr_cap);

    let deadline = started + Duration::from_millis(plan.wall_ms);
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Some(s),
            Ok(None) => {}
            Err(_) => break None,
        }
        if Instant::now() >= deadline {
            timed_out = true;
            unsafe { libc::kill(-pgid, libc::SIGKILL) };
            break child.wait().ok();
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    // Nothing the command started may outlive it: kill what is left of the
    // tree whether it timed out or exited, then the pipes reach EOF.
    kill_tree(pgid);
    #[cfg(target_os = "linux")]
    drop(keeper);
    let duration_ms = started.elapsed().as_millis() as u64;
    let (so, so_n) = out.join().unwrap_or_default();
    let (se, se_n) = err.join().unwrap_or_default();
    // Linux fence: a protected name created in a clean writable folder is renamed aside before the result is read, and
    // the run reports it (every process of the command is gone, so nothing can race the rename).
    #[cfg(target_os = "linux")]
    let breach = fence.as_ref().and_then(fence_breach);
    #[cfg(not(target_os = "linux"))]
    let breach: Option<ErrorInfo> = None;
    let after = snapshot::take(&plan.allow_write);

    use std::os::unix::process::ExitStatusExt;
    RunResult {
        ok: status.is_some() && breach.is_none(),
        exit_code: status.and_then(|s| s.code()),
        signal: status.and_then(|s| s.signal()),
        timed_out,
        duration_ms,
        stdout_truncated: so_n > so.len() as u64,
        stderr_truncated: se_n > se.len() as u64,
        stdout: String::from_utf8_lossy(&so).into_owned(),
        stderr: String::from_utf8_lossy(&se).into_owned(),
        stdout_bytes: so_n,
        stderr_bytes: se_n,
        files_changed: snapshot::diff(&before, &after),
        sandbox: info(),
        error: if status.is_none() { Some(ErrorInfo { code: "spawn_failed", message: "lost the child".into() }) } else { breach },
    }
}

/// The `fence_breach` error for protected names a run created (renamed aside), or for a check that could not finish.
#[cfg(target_os = "linux")]
fn fence_breach(f: &crate::linux_fence::Fence) -> Option<ErrorInfo> {
    let done = f.check();
    if done.breaches.is_empty() && done.unfinished.is_none() {
        return None;
    }
    let mut parts: Vec<String> = done.unfinished.into_iter().collect();
    if !done.breaches.is_empty() {
        let list: Vec<String> = done.breaches.iter().take(20).map(|x| match (&x.moved_to, x.note) {
            (Some(to), _) => format!("{} (renamed to {})", x.path.display(), to.display()),
            (None, Some(note)) => format!("{} ({note})", x.path.display()),
            (None, None) => format!("{} (could not be renamed)", x.path.display()),
        }).collect();
        parts.push(format!("the command broke a protected entry; what was found and done: {}", list.join("; ")));
        if done.breaches.iter().any(|x| x.moved_to.is_some()) {
            parts.push("a name another program made during the run cannot be told apart and is renamed too: if it is yours, rename it back".into());
        }
    }
    Some(ErrorInfo { code: "fence_breach", message: parts.join(". ") })
}
