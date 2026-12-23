//! Linux: chmod and chown under the fence (review of #295, major 4, 2026-12-22).
//!
//! Landlock has no right for mode, owner or group, and a plain seccomp filter cannot see a path, so a protected run could
//! `chmod 644 ~/.ssh/id_rsa`. The macOS profile refuses that (every write outside the write roots is denied). Here the
//! chmod and chown calls of the command are handed to the runner (seccomp user notification). The runner opens the
//! file itself (O_PATH), looks at where it really is, and either makes the change on THAT open file or answers EPERM.
//! The command's own call is never let through, so changing the path in memory after the check gains nothing.
//!
//! Allowed: an entry inside a write root that is not write-denied, and what has no name (a pipe, a socket pair, an unlinked
//! temporary file). Refused (EPERM): everything else, protected entries of the project included. What cannot be read or opened
//! is refused too. Not covered: access and modification TIMES (`touch -d`), said in `linux_fence.rs`.
use crate::linux_fence::Policy;
use std::ffi::{CStr, CString};
use std::fs::File;
use std::io::Error;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::fs::{FileExt, MetadataExt};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// Every call that changes a mode or an owner.
const WATCHED: &[i64] = &[
    #[cfg(target_arch = "x86_64")]
    libc::SYS_chmod,
    #[cfg(target_arch = "x86_64")]
    libc::SYS_chown,
    #[cfg(target_arch = "x86_64")]
    libc::SYS_lchown,
    libc::SYS_fchmod,
    libc::SYS_fchown,
    libc::SYS_fchmodat,
    libc::SYS_fchownat,
    SYS_FCHMODAT2,
];
/// Linux 6.6; the same number on x86_64 and aarch64 (the shared table of every syscall from 424 on).
const SYS_FCHMODAT2: i64 = 452;

#[cfg(target_arch = "x86_64")]
const ARCH: u32 = 0xC000_003E; // AUDIT_ARCH_X86_64
#[cfg(target_arch = "aarch64")]
const ARCH: u32 = 0xC000_00B7; // AUDIT_ARCH_AARCH64

/// The filter: another architecture is killed (as the main filter does), the watched calls go to the runner.
pub fn filter() -> Vec<libc::sock_filter> {
    let stmt = |code: u32, k: u32| libc::sock_filter { code: code as u16, jt: 0, jf: 0, k };
    let jump = |code: u32, k: u32, jt: u8, jf: u8| libc::sock_filter { code: (libc::BPF_JMP | code | libc::BPF_K) as u16, jt, jf, k };
    let load = libc::BPF_LD | libc::BPF_W | libc::BPF_ABS;
    let ret = libc::BPF_RET | libc::BPF_K;
    let mut f = vec![
        stmt(load, 4), // seccomp_data.arch
        jump(libc::BPF_JEQ, ARCH, 1, 0),
        stmt(ret, libc::SECCOMP_RET_KILL_PROCESS),
        stmt(load, 0), // seccomp_data.nr
    ];
    // The x32 spelling of the same calls (bit 30) would not match below: refused.
    #[cfg(target_arch = "x86_64")]
    f.extend([jump(libc::BPF_JGE, 0x4000_0000, 0, 1), stmt(ret, libc::SECCOMP_RET_ERRNO | libc::ENOSYS as u32)]);
    let n = WATCHED.len();
    for (i, nr) in WATCHED.iter().enumerate() {
        f.push(jump(libc::BPF_JEQ, *nr as u32, (n - i) as u8, 0));
    }
    f.push(stmt(ret, libc::SECCOMP_RET_ALLOW));
    f.push(stmt(ret, libc::SECCOMP_RET_USER_NOTIF));
    f
}

/// The pair the child hands its listener over on: (runner's end, child's end), both closed on exec.
pub fn channel() -> std::io::Result<(OwnedFd, OwnedFd)> {
    let mut sv = [0; 2];
    if unsafe { libc::socketpair(libc::AF_UNIX, libc::SOCK_STREAM | libc::SOCK_CLOEXEC, 0, sv.as_mut_ptr()) } != 0 {
        return Err(Error::last_os_error());
    }
    Ok(unsafe { (OwnedFd::from_raw_fd(sv[0]), OwnedFd::from_raw_fd(sv[1])) })
}

const CMSG_LEN: usize = 64;

/// In the child, after the main filter: installs the filter and sends its listener to the runner.
pub fn install_in_child(filter: &mut [libc::sock_filter], to: RawFd) -> std::io::Result<()> {
    let prog = libc::sock_fprog { len: filter.len() as u16, filter: filter.as_mut_ptr() };
    let fd = unsafe { libc::syscall(libc::SYS_seccomp, libc::SECCOMP_SET_MODE_FILTER, libc::SECCOMP_FILTER_FLAG_NEW_LISTENER, &prog) };
    if fd < 0 {
        return Err(Error::last_os_error());
    }
    let listener = unsafe { OwnedFd::from_raw_fd(fd as RawFd) };
    let mut byte = [1u8];
    let mut iov = libc::iovec { iov_base: byte.as_mut_ptr().cast(), iov_len: 1 };
    let mut buf = [0u64; CMSG_LEN / 8];
    unsafe {
        let mut msg: libc::msghdr = std::mem::zeroed();
        msg.msg_iov = &mut iov;
        msg.msg_iovlen = 1;
        msg.msg_control = buf.as_mut_ptr().cast();
        msg.msg_controllen = libc::CMSG_SPACE(4) as _;
        let c = libc::CMSG_FIRSTHDR(&msg);
        (*c).cmsg_level = libc::SOL_SOCKET;
        (*c).cmsg_type = libc::SCM_RIGHTS;
        (*c).cmsg_len = libc::CMSG_LEN(4) as _;
        std::ptr::write_unaligned(libc::CMSG_DATA(c).cast::<RawFd>(), listener.as_raw_fd());
        if libc::sendmsg(to, &msg, 0) != 1 {
            return Err(Error::last_os_error());
        }
    }
    Ok(())
}

/// In the runner, after the command started: the listener the child sent.
fn receive(from: &OwnedFd) -> std::io::Result<OwnedFd> {
    let mut byte = [0u8];
    let mut iov = libc::iovec { iov_base: byte.as_mut_ptr().cast(), iov_len: 1 };
    let mut buf = [0u64; CMSG_LEN / 8];
    unsafe {
        let mut msg: libc::msghdr = std::mem::zeroed();
        msg.msg_iov = &mut iov;
        msg.msg_iovlen = 1;
        msg.msg_control = buf.as_mut_ptr().cast();
        msg.msg_controllen = CMSG_LEN as _;
        if libc::recvmsg(from.as_raw_fd(), &mut msg, libc::MSG_CMSG_CLOEXEC | libc::MSG_DONTWAIT) != 1 {
            return Err(Error::last_os_error());
        }
        let c = libc::CMSG_FIRSTHDR(&msg);
        if c.is_null() || (*c).cmsg_type != libc::SCM_RIGHTS {
            return Err(Error::from_raw_os_error(libc::EPROTO));
        }
        Ok(OwnedFd::from_raw_fd(std::ptr::read_unaligned(libc::CMSG_DATA(c).cast::<RawFd>())))
    }
}

/// The thread that answers the command's calls, until `stop` (or until no process of the command is left).
pub struct Keeper {
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Keeper {
    pub fn start(from: &OwnedFd, policy: Policy) -> std::io::Result<Keeper> {
        let listener = receive(from)?;
        let stop = Arc::new(AtomicBool::new(false));
        let seen = stop.clone();
        let thread = std::thread::Builder::new().spawn(move || serve(&listener, &policy, &seen))?;
        Ok(Keeper { stop, thread: Some(thread) })
    }
}
impl Drop for Keeper {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

fn serve(listener: &OwnedFd, policy: &Policy, stop: &AtomicBool) {
    let fd = listener.as_raw_fd();
    while !stop.load(Ordering::Relaxed) {
        let mut p = libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
        if unsafe { libc::poll(&mut p, 1, 50) } <= 0 {
            continue;
        }
        if p.revents & libc::POLLIN == 0 {
            return; // no process of the command is left
        }
        let mut n: libc::seccomp_notif = unsafe { std::mem::zeroed() };
        if unsafe { libc::ioctl(fd, libc::SECCOMP_IOCTL_NOTIF_RECV, &mut n) } != 0 {
            continue; // the caller died meanwhile
        }
        let alive = || unsafe { libc::ioctl(fd, libc::SECCOMP_IOCTL_NOTIF_ID_VALID, &n.id) } == 0;
        let error = match answer(n.pid, i64::from(n.data.nr), &n.data.args, policy, &alive) {
            Ok(()) => 0,
            Err(e) => -e.raw_os_error().unwrap_or(libc::EPERM),
        };
        let mut r = libc::seccomp_notif_resp { id: n.id, val: 0, error, flags: 0 };
        unsafe { libc::ioctl(fd, libc::SECCOMP_IOCTL_NOTIF_SEND, &mut r) };
    }
}

fn refused() -> Error {
    Error::from_raw_os_error(libc::EPERM)
}

enum Change {
    Mode(u32),
    Owner(u32, u32),
}

/// Makes one change, or says why not. `alive` is asked after the caller's memory and descriptors were opened: a pid that
/// was reused meanwhile would otherwise name another process.
fn answer(pid: u32, nr: i64, a: &[u64; 6], policy: &Policy, alive: &dyn Fn() -> bool) -> std::io::Result<()> {
    const CWD: u64 = libc::AT_FDCWD as u32 as u64;
    // (folder descriptor, path pointer or None for the descriptor itself, flags, change)
    let (dir, path, flags, change) = match nr {
        #[cfg(target_arch = "x86_64")]
        libc::SYS_chmod => (CWD, Some(a[0]), 0, Change::Mode(a[1] as u32)),
        #[cfg(target_arch = "x86_64")]
        libc::SYS_chown => (CWD, Some(a[0]), 0, Change::Owner(a[1] as u32, a[2] as u32)),
        #[cfg(target_arch = "x86_64")]
        libc::SYS_lchown => (CWD, Some(a[0]), libc::AT_SYMLINK_NOFOLLOW, Change::Owner(a[1] as u32, a[2] as u32)),
        libc::SYS_fchmod => (a[0], None, 0, Change::Mode(a[1] as u32)),
        libc::SYS_fchown => (a[0], None, 0, Change::Owner(a[1] as u32, a[2] as u32)),
        libc::SYS_fchmodat => (a[0], Some(a[1]), 0, Change::Mode(a[2] as u32)),
        SYS_FCHMODAT2 => (a[0], Some(a[1]), a[3] as i32, Change::Mode(a[2] as u32)),
        libc::SYS_fchownat => (a[0], Some(a[1]), a[4] as i32, Change::Owner(a[2] as u32, a[3] as u32)),
        _ => return Err(refused()),
    };
    if flags & !(libc::AT_SYMLINK_NOFOLLOW | libc::AT_EMPTY_PATH) != 0 {
        return Err(Error::from_raw_os_error(libc::EINVAL));
    }
    let text = match path {
        Some(at) => read_path(pid, at)?,
        None => CString::default(),
    };
    if text.is_empty() && path.is_some() && flags & libc::AT_EMPTY_PATH == 0 {
        return Err(Error::from_raw_os_error(libc::ENOENT));
    }
    let nofollow = flags & libc::AT_SYMLINK_NOFOLLOW != 0;
    let file = if text.as_bytes().first() == Some(&b'/') {
        open_at(libc::AT_FDCWD, &text, nofollow)?
    } else {
        let base = if dir as u32 == CWD as u32 { format!("/proc/{pid}/cwd") } else { format!("/proc/{pid}/fd/{}", dir as i32) };
        let base = CString::new(base).map_err(|_| refused())?;
        let fd = unsafe { libc::open(base.as_ptr(), libc::O_PATH | libc::O_CLOEXEC) };
        if fd < 0 {
            return Err(Error::from_raw_os_error(libc::EBADF));
        }
        let base = unsafe { OwnedFd::from_raw_fd(fd) };
        if text.is_empty() { base } else { open_at(base.as_raw_fd(), &text, nofollow)? }
    };
    if !alive() {
        return Err(refused());
    }
    let link = format!("/proc/self/fd/{}", file.as_raw_fd());
    let md = std::fs::metadata(&link)?;
    // What has no name in any folder is the command's own: an unlinked temporary file, or a pipe or a socket whose place
    // is no path (`pipe:[1]`, `socket:[2]`). A named pipe or a named socket (an ssh-agent, a database) is a file like any other.
    let kind = md.mode() & libc::S_IFMT;
    let real: PathBuf = std::fs::read_link(&link)?;
    let nameless = md.nlink() == 0 || ((kind == libc::S_IFSOCK || kind == libc::S_IFIFO) && !real.is_absolute());
    if !nameless && !policy.may_change(&real) {
        return Err(refused());
    }
    let done = match change {
        Change::Mode(m) => {
            let c = CString::new(link).map_err(|_| refused())?;
            unsafe { libc::chmod(c.as_ptr(), m & 0o7777) }
        }
        Change::Owner(u, g) => unsafe { libc::fchownat(file.as_raw_fd(), c"".as_ptr(), u, g, libc::AT_EMPTY_PATH) },
    };
    if done == 0 { Ok(()) } else { Err(Error::last_os_error()) }
}

/// Opens `path` as a place only (O_PATH). No magic links: `/proc/self/fd/3` would name the runner's own descriptor here.
fn open_at(dir: RawFd, path: &CStr, nofollow: bool) -> std::io::Result<OwnedFd> {
    let mut how: libc::open_how = unsafe { std::mem::zeroed() };
    how.flags = (libc::O_PATH | libc::O_CLOEXEC | if nofollow { libc::O_NOFOLLOW } else { 0 }) as u64;
    how.resolve = libc::RESOLVE_NO_MAGICLINKS;
    let fd = unsafe { libc::syscall(libc::SYS_openat2, dir, path.as_ptr(), &how, std::mem::size_of::<libc::open_how>()) };
    if fd < 0 { Err(Error::last_os_error()) } else { Ok(unsafe { OwnedFd::from_raw_fd(fd as RawFd) }) }
}

/// The path text at `at` in the caller's memory.
fn read_path(pid: u32, at: u64) -> std::io::Result<CString> {
    let mem = File::open(format!("/proc/{pid}/mem")).map_err(|_| refused())?;
    let mut out = Vec::new();
    let mut at = at;
    while out.len() < libc::PATH_MAX as usize {
        // One page at most per read: the next page may not be mapped.
        let mut buf = [0u8; 256];
        let room = (4096 - (at % 4096) as usize).min(buf.len());
        let n = mem.read_at(&mut buf[..room], at).map_err(|_| Error::from_raw_os_error(libc::EFAULT))?;
        if n == 0 {
            return Err(Error::from_raw_os_error(libc::EFAULT));
        }
        if let Some(end) = buf[..n].iter().position(|b| *b == 0) {
            out.extend_from_slice(&buf[..end]);
            return CString::new(out).map_err(|_| refused());
        }
        out.extend_from_slice(&buf[..n]);
        at += n as u64;
    }
    Err(Error::from_raw_os_error(libc::ENAMETOOLONG))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What the kernel would answer for one call: the few instructions `filter()` uses, carried out here.
    fn verdict(arch: u32, nr: u32) -> u32 {
        let f = filter();
        let (mut at, mut a) = (0usize, 0u32);
        loop {
            let i = f[at];
            at += 1;
            let code = u32::from(i.code);
            if code == libc::BPF_LD | libc::BPF_W | libc::BPF_ABS {
                a = if i.k == 4 { arch } else { nr };
            } else if code == libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K {
                at += usize::from(if a == i.k { i.jt } else { i.jf });
            } else if code == libc::BPF_JMP | libc::BPF_JGE | libc::BPF_K {
                at += usize::from(if a >= i.k { i.jt } else { i.jf });
            } else {
                assert_eq!(code, libc::BPF_RET | libc::BPF_K);
                return i.k;
            }
        }
    }

    /// Round 3 of the review of #295, major 3: another architecture is killed and the x32 spelling is refused by THIS
    /// filter too. The main filter does the same first, so no command can show it: the filter is read here.
    #[test]
    fn the_filter_alone_refuses_other_architectures_and_x32() {
        for nr in WATCHED {
            assert_eq!(verdict(ARCH, *nr as u32), libc::SECCOMP_RET_USER_NOTIF, "{nr}");
            assert_eq!(verdict(0x4000_0003, *nr as u32), libc::SECCOMP_RET_KILL_PROCESS, "{nr} as a 32-bit call");
            #[cfg(target_arch = "x86_64")]
            assert_eq!(verdict(ARCH, *nr as u32 | 0x4000_0000), libc::SECCOMP_RET_ERRNO | libc::ENOSYS as u32, "{nr} as x32");
        }
        assert_eq!(verdict(ARCH, libc::SYS_read as u32), libc::SECCOMP_RET_ALLOW);
    }
}
