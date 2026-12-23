//! Linux isolation: Landlock filesystem (and TCP, ABI >= 4) rules plus a
//! seccomp filter, built in the parent and applied in the child between fork
//! and exec. Anything short of full enforcement refuses the run.
use crate::request::Plan;
use landlock::{
    Access, AccessFs, AccessNet, PathBeneath, PathFd, Ruleset, RulesetAttr, RulesetCreated,
    RulesetCreatedAttr, RulesetStatus, Scope, ABI,
};
use landlock::BitFlags;
use seccompiler::{BpfProgram, SeccompAction, SeccompFilter, SeccompRule, TargetArch};
use std::collections::BTreeMap;
use std::path::Path;

/// errno the child returns from `pre_exec` when the sandbox did not apply;
/// the parent maps it to `sandbox_unavailable`.
pub const SANDBOX_ERRNO: i32 = libc::ENOTRECOVERABLE;

/// Read + exec roots every dynamically linked program needs. Only those that
/// exist are added; `/etc` as a whole is deliberately NOT here.
///
/// 2026-12-21 (Linux support, diagnosis finding 10): plus the OpenSSL config FILES. node, and every program linked with
/// OpenSSL 3, opens its config at start and exits ("OpenSSL configuration error ... fopen(/etc/ssl/openssl.cnf)
/// Permission denied") without it. Files only, never their folders: /etc/ssl and /etc/pki/tls also hold private keys,
/// which the system's own permissions do not keep from a command run as root. CA certificates are not needed (no
/// network). Measured on Debian/Ubuntu: /etc/ssl/openssl.cnf is enough for node 22. The RHEL/Fedora spellings come
/// from those distributions' layout and were not run here.
const SYSTEM_READ: &[&str] = &[
    "/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/etc/ld.so.cache",
    "/etc/ssl/openssl.cnf", "/etc/pki/tls/openssl.cnf", "/etc/crypto-policies/back-ends/opensslcnf.config",
];

/// Syscalls refused (EPERM) on every run.
const ALWAYS_DENIED: &[i64] = &[
    libc::SYS_setsid,
    libc::SYS_setpgid,
    libc::SYS_ptrace,
    libc::SYS_process_vm_readv,
    libc::SYS_process_vm_writev,
    libc::SYS_mount,
    libc::SYS_umount2,
    libc::SYS_pivot_root,
    libc::SYS_chroot,
    libc::SYS_unshare,
    libc::SYS_setns,
    libc::SYS_kexec_load,
    libc::SYS_init_module,
    libc::SYS_finit_module,
    libc::SYS_delete_module,
    libc::SYS_bpf,
    libc::SYS_perf_event_open,
    libc::SYS_keyctl,
    libc::SYS_add_key,
    libc::SYS_request_key,
    libc::SYS_userfaultfd,
    libc::SYS_io_uring_setup,
    libc::SYS_reboot,
    libc::SYS_swapon,
    libc::SYS_swapoff,
];

/// Syscalls refused unless the request carries the network grant. `socket`
/// covers every family, AF_UNIX included: a unix socket can reach
/// `/var/run/docker.sock`. `socketpair` (unnamed) stays allowed.
const NETWORK_DENIED: &[i64] = &[libc::SYS_socket];

pub struct Prepared {
    pub ruleset: RulesetCreated,
    pub filter: BpfProgram,
    /// Under the fence: the chmod/chown filter and the child's end of the channel its listener goes out on.
    pub meta: Option<(Vec<libc::sock_filter>, std::os::fd::OwnedFd)>,
    #[allow(dead_code)]
    pub abi: i32,
}

/// The Landlock ABI the running kernel supports (0 = none).
pub fn kernel_abi() -> i32 {
    // Debug builds only: a test names the ABI to pretend ("0" = none; "2" = below the fence's minimum).
    #[cfg(debug_assertions)]
    if let Some(n) = std::env::var("SCARLOOP_SANDBOX_TEST_FORCE_ABI").ok().and_then(|v| v.parse::<i32>().ok()) {
        return n;
    }
    // landlock_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION)
    let v = unsafe {
        libc::syscall(libc::SYS_landlock_create_ruleset, std::ptr::null::<u8>(), 0usize, 1u32)
    };
    if v < 0 { 0 } else { v as i32 }
}

/// With `deny_links`: the four link calls (macOS: `file-link` and a SYMLINK create), refused EPERM like `setsid`.
/// arm64 has only the `*at` forms.
const LINKS_DENIED: &[i64] = &[
    #[cfg(target_arch = "x86_64")]
    libc::SYS_link,
    #[cfg(target_arch = "x86_64")]
    libc::SYS_symlink,
    libc::SYS_linkat,
    libc::SYS_symlinkat,
];

/// Under the fence (review of #295, major 1): the extended-attribute writes, refused EPERM. Landlock has no right for
/// them, and the macOS profile denies them on protected entries; seccomp cannot see a path, so they are refused for the
/// whole run. `setxattrat`/`removexattrat` (Linux 6.13) are named by number: the libc crate has no constant for them yet,
/// and the number is the same on x86_64 and aarch64 (the shared table of every syscall from 424 on).
const XATTR_WRITES_DENIED: &[i64] = &[
    libc::SYS_setxattr, libc::SYS_lsetxattr, libc::SYS_fsetxattr, libc::SYS_removexattr, libc::SYS_lremovexattr, libc::SYS_fremovexattr,
    SYS_SETXATTRAT, SYS_REMOVEXATTRAT,
];
const SYS_SETXATTRAT: i64 = 463;
const SYS_REMOVEXATTRAT: i64 = 466;

pub fn seccomp_filter(network: bool, deny_links: bool, fence: bool) -> Result<BpfProgram, String> {
    let mut rules: BTreeMap<i64, Vec<SeccompRule>> = BTreeMap::new();
    for nr in ALWAYS_DENIED {
        rules.insert(*nr, vec![]);
    }
    if deny_links {
        for nr in LINKS_DENIED {
            rules.insert(*nr, vec![]);
        }
    }
    if fence {
        for nr in XATTR_WRITES_DENIED {
            rules.insert(*nr, vec![]);
        }
    }
    if !network {
        for nr in NETWORK_DENIED {
            rules.insert(*nr, vec![]);
        }
    }
    let arch = TargetArch::try_from(std::env::consts::ARCH).map_err(|e| format!("seccomp arch: {e:?}"))?;
    let filter = SeccompFilter::new(
        rules,
        SeccompAction::Allow,
        SeccompAction::Errno(libc::EPERM as u32),
        arch,
    )
    .map_err(|e| format!("seccomp filter: {e}"))?;
    filter.try_into().map_err(|e: seccompiler::BackendError| format!("seccomp compile: {e}"))
}

/// Why a plan cannot be enforced on Linux, or None. Landlock only ever adds access: a rule on a writable root covers
/// everything beneath it, and no nested rule can take that back. The deny rules of `protect_secrets`, `deny_paths` inside
/// a granted root and `deny_write_names` are therefore built from allow rules by `linux_fence` (2026-12-21); what that
/// cannot say still refuses the run (fail closed).
pub fn unenforceable(plan: &Plan) -> Option<String> {
    // seccomp denies `socket` for every family (AF_UNIX included) without the network grant, and Landlock has no
    // per-path connect rule for unix sockets: a single-socket grant cannot be expressed, so refuse rather than widen it.
    if !plan.unix_sockets.is_empty() {
        return Some("unix socket grants are macOS only".into());
    }
    // The fence needs truncate governed (ABI 3): below it `truncate` on a protected file is not a Landlock right at all,
    // so a secret could be emptied. Refuse rather than run without it.
    if crate::linux_fence::needed(plan) && kernel_abi() < FENCE_MIN_ABI {
        return Some(format!(
            "protect_secrets, deny_paths inside a granted root and deny_write_names need Landlock ABI {FENCE_MIN_ABI} or newer (this kernel has {}), so the run is refused",
            kernel_abi()
        ));
    }
    None
}

/// The lowest Landlock ABI the fence runs on (ABI 3, Linux 6.2: truncate is governed).
pub const FENCE_MIN_ABI: i32 = 3;

pub fn prepare(plan: &Plan) -> Result<(Prepared, Option<crate::linux_fence::Fence>), String> {
    if let Some(why) = unenforceable(plan) {
        return Err(why);
    }
    let abi_n = kernel_abi();
    if abi_n < 1 {
        return Err("Landlock is not available on this kernel".into());
    }
    let abi = ABI::from(abi_n);
    let mut ruleset = Ruleset::default()
        .handle_access(AccessFs::from_all(abi))
        .map_err(|e| format!("landlock: {e}"))?;
    if !plan.network && abi_n >= 4 {
        ruleset = ruleset
            .handle_access(AccessNet::from_all(abi))
            .map_err(|e| format!("landlock net: {e}"))?;
    }
    // ABI 6 (Linux 6.12): the command may signal only processes of its own sandbox, never the runner, the person's
    // other programs or pid 1 (review of #295, minor). Older kernels keep the earlier behaviour.
    if abi_n >= 6 {
        ruleset = ruleset.scope(Scope::Signal).map_err(|e| format!("landlock scope: {e}"))?;
    }
    let mut created = ruleset.create().map_err(|e| format!("landlock create: {e}"))?;
    let read = AccessFs::from_read(abi);
    let all = AccessFs::from_all(abi);
    let mut entries: Vec<(std::path::PathBuf, BitFlags<AccessFs>)> = Vec::new();
    let mut fence = None;
    if crate::linux_fence::needed(plan) {
        use crate::linux_fence::Grant;
        // The system roots, resolved (`/lib` is often a link to `usr/lib`; the fence never follows a link).
        let system: Vec<std::path::PathBuf> = SYSTEM_READ.iter().filter_map(|p| Path::new(p).canonicalize().ok()).collect();
        let f = crate::linux_fence::plan_fence(&system, plan)?;
        for (p, g) in &f.rules {
            let access = match g {
                Grant::ReadBeneath | Grant::FileRead => read,
                Grant::AllBeneath | Grant::FileWrite => all,
                Grant::ListOnly => BitFlags::from(AccessFs::ReadDir),
            };
            entries.push((p.clone(), access));
        }
        fence = Some(f);
    } else {
        for p in SYSTEM_READ.iter().map(Path::new).filter(|p| p.exists()) {
            entries.push((p.to_path_buf(), read));
        }
        entries.extend(plan.allow_read.iter().map(|p| (p.clone(), read)));
        entries.extend(plan.allow_write.iter().map(|p| (p.clone(), all)));
    }
    entries.push((Path::new("/dev/null").to_path_buf(), AccessFs::ReadFile | AccessFs::WriteFile));
    for (path, mut access) in entries {
        if !path.is_dir() {
            // Directory-only rights on a file are rejected by the kernel.
            access &= AccessFs::from_file(abi);
        }
        let fd = PathFd::new(&path).map_err(|e| format!("landlock path {}: {e}", path.display()))?;
        created = created
            .add_rule(PathBeneath::new(fd, access))
            .map_err(|e| format!("landlock rule {}: {e}", path.display()))?;
    }
    let filter = seccomp_filter(plan.network, plan.deny_links, crate::linux_fence::needed(plan))?;
    Ok((Prepared { ruleset: created, filter, meta: None, abi: abi_n }, fence))
}

/// Runs in the child after fork: Landlock first (it also sets no_new_privs),
/// then seccomp. Any shortfall returns `SANDBOX_ERRNO` so exec never happens.
pub fn apply_in_child(p: Prepared) -> std::io::Result<()> {
    let fail = || std::io::Error::from_raw_os_error(SANDBOX_ERRNO);
    let status = p.ruleset.restrict_self().map_err(|_| fail())?;
    if status.ruleset != RulesetStatus::FullyEnforced || !status.no_new_privs {
        return Err(fail());
    }
    seccompiler::apply_filter(&p.filter).map_err(|_| fail())?;
    if let Some((mut filter, to)) = p.meta {
        use std::os::fd::AsRawFd;
        crate::linux_meta::install_in_child(&mut filter, to.as_raw_fd()).map_err(|_| fail())?;
    }
    Ok(())
}
