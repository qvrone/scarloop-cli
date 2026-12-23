//! The request read from stdin, and its validation into a `Plan`.
use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub const WALL_MS_DEFAULT: u64 = 30_000;
pub const WALL_MS_MAX: u64 = 600_000;
pub const CPU_S_MAX: u64 = 600;
/// The address-space cap when a request names none. macOS does not enforce one (RLIMIT_AS is refused there), so its
/// value is unchanged. Linux, measured 2026-12-21 (node 22.23.5, x86_64): `node a.js` needs 768 MiB to start (it
/// reserves ~732 MiB of address space before running a line), `npm test` 1152 MiB, a `node --test` file that starts one
/// worker thread 1536 MiB; 512 MiB stopped every one ("Failed to reserve virtual memory for CodeRange"). 2 GiB covers
/// those with room and equals the builder's own cap (BUILDER_LIMITS). Still a cap, never unlimited.
#[cfg(not(target_os = "linux"))]
pub const MEMORY_DEFAULT: u64 = 512 * 1024 * 1024;
#[cfg(target_os = "linux")]
pub const MEMORY_DEFAULT: u64 = 2 * 1024 * 1024 * 1024;
pub const MEMORY_MIN: u64 = 16 * 1024 * 1024;
pub const MEMORY_MAX: u64 = 8 * 1024 * 1024 * 1024;
pub const OUTPUT_CAP_DEFAULT: usize = 64 * 1024;
pub const OUTPUT_CAP_MAX: usize = 1024 * 1024;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub command: Vec<String>,
    pub cwd: String,
    #[serde(default)]
    pub allow_read: Vec<String>,
    #[serde(default)]
    pub allow_write: Vec<String>,
    #[serde(default)]
    pub network: bool,
    /// Protect the usual secrets and the repository's own machinery inside every allow_write root:
    /// no read or write of `.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`/`id_ed25519*`/`id_ecdsa*`
    /// or `.scarloop/`, and no write under `.git/`. The patterns are the runner's own; the request only asks.
    #[serde(default)]
    pub protect_secrets: bool,
    /// Absolute paths the command may never read or write, whatever else is allowed (Scarloop's own control folders:
    /// the project's `.scarloop/` and `~/.scarloop`). A path that does not exist yet is still denied. Independent of protect_secrets.
    #[serde(default)]
    pub deny_paths: Vec<String>,
    /// With protect_secrets: still let the command write under `.git/` (the governed git tool only, which runs git with
    /// hooks and fsmonitor disabled). Secret files stay denied either way.
    #[serde(default)]
    pub allow_git_writes: bool,
    /// Postgres unix sockets the command may connect to (macOS only): absolute, already canonical paths whose file name is
    /// `.s.PGSQL.<port>`. Each grants exactly that one connect; it never implies `network`.
    #[serde(default)]
    pub unix_sockets: Vec<String>,
    /// Names (one path segment each, no `/`) the command may never WRITE, at any depth under every `allow_write` root,
    /// whatever the letter case: create, change, remove or rename of a path that has one of them as a segment. Reading
    /// is not touched, which `deny_paths` cannot say. Linux (2026-12-21): built from allow rules by `linux_fence` (an
    /// existing name is fenced; a name created in a clean folder is renamed aside after the run and reported as
    /// `fence_breach`).
    #[serde(default)]
    pub deny_write_names: Vec<String>,
    /// Refuse making a hard link or a symbolic link (the four calls `link`, `linkat`, `symlink`, `symlinkat`), the way
    /// `setsid`/`setpgid` are refused. Off by default: a package install or a build makes links, so only a caller that
    /// wants the fence (a builder run) asks. Linux (2026-12-21): seccomp refuses the four calls.
    #[serde(default)]
    pub deny_links: bool,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub limits: Limits,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Limits {
    pub wall_ms: Option<u64>,
    pub cpu_s: Option<u64>,
    pub memory_bytes: Option<u64>,
    pub stdout_bytes: Option<usize>,
    pub stderr_bytes: Option<usize>,
}

/// A validated request: every path absolute, canonical and existing.
#[derive(Debug, Clone)]
pub struct Plan {
    pub command: Vec<String>,
    pub cwd: PathBuf,
    pub allow_read: Vec<PathBuf>,
    pub allow_write: Vec<PathBuf>,
    pub network: bool,
    pub protect_secrets: bool,
    pub deny_paths: Vec<PathBuf>,
    pub allow_git_writes: bool,
    pub unix_sockets: Vec<PathBuf>,
    pub deny_write_names: Vec<String>,
    pub deny_links: bool,
    pub env: BTreeMap<String, String>,
    pub wall_ms: u64,
    pub cpu_s: u64,
    pub memory_bytes: u64,
    pub stdout_cap: usize,
    pub stderr_cap: usize,
}

fn canonical(label: &str, raw: &str) -> Result<PathBuf, String> {
    let p = Path::new(raw);
    if !p.is_absolute() {
        return Err(format!("{label} path must be absolute: {raw}"));
    }
    let c = p
        .canonicalize()
        .map_err(|e| format!("{label} path {raw}: {e}"))?;
    if c == Path::new("/") {
        return Err(format!("{label} may not be the filesystem root"));
    }
    Ok(c)
}

pub const DENY_WRITE_NAMES_MAX: usize = 64;

/// One `deny_write_names` entry: a single path segment (not empty, no `/`, no NUL, not `.` or `..`, at most 255 bytes).
fn write_name(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.len() > 255 || raw.contains('/') || raw.contains('\0') || raw == "." || raw == ".." {
        return Err(format!("deny_write_names entry must be one path segment: {raw:?}"));
    }
    Ok(raw.to_string())
}

/// The longest socket path a unix-domain address can hold (sun_path is 104 bytes on macOS, one is the NUL).
pub const UNIX_SOCKET_PATH_MAX: usize = 103;

/// `.s.PGSQL.` followed by one to five digits, nothing else.
fn is_pg_socket_name(name: &str) -> bool {
    let Some(port) = name.strip_prefix(".s.PGSQL.") else { return false };
    (1..=5).contains(&port.len()) && port.bytes().all(|b| b.is_ascii_digit())
}

/// One unix socket grant: absolute, a Postgres socket name, a parent folder that canonicalises, the full path already
/// in its canonical spelling (Seatbelt matches the real path), and short enough to be a socket address.
fn unix_socket(raw: &str) -> Result<PathBuf, String> {
    let p = Path::new(raw);
    if !p.is_absolute() || raw.contains('\0') {
        return Err(format!("unix_sockets path must be absolute: {raw}"));
    }
    let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if !is_pg_socket_name(name) {
        return Err(format!("unix_sockets file name must be .s.PGSQL.<port>: {raw}"));
    }
    let parent = p.parent().ok_or_else(|| format!("unix_sockets path has no folder: {raw}"))?;
    let c = canonical("unix_sockets folder", &parent.to_string_lossy())?.join(name);
    if c.as_os_str().len() > UNIX_SOCKET_PATH_MAX {
        return Err(format!(
            "unix_sockets path is {} bytes, more than {UNIX_SOCKET_PATH_MAX}: {}",
            c.as_os_str().len(),
            c.display()
        ));
    }
    if c != p {
        return Err(format!("unix_sockets path must be canonical: {raw} is really {}", c.display()));
    }
    Ok(c)
}

impl Request {
    pub fn validate(self) -> Result<Plan, String> {
        if self.command.is_empty() || self.command[0].is_empty() {
            return Err("command must be a non-empty argv".into());
        }
        if self.command.iter().any(|a| a.contains('\0')) {
            return Err("command may not contain NUL".into());
        }
        let allow_read = self
            .allow_read
            .iter()
            .map(|p| canonical("allow_read", p))
            .collect::<Result<Vec<_>, _>>()?;
        let allow_write = self
            .allow_write
            .iter()
            .map(|p| canonical("allow_write", p))
            .collect::<Result<Vec<_>, _>>()?;
        // A denied path may not exist (a control folder not made yet): keep it as given when it cannot be resolved, so a deny still holds.
        let mut deny_paths = Vec::new();
        for raw in &self.deny_paths {
            let p = Path::new(raw);
            if !p.is_absolute() || raw.contains('\0') {
                return Err(format!("deny_paths path must be absolute: {raw}"));
            }
            let c = p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
            if c == Path::new("/") {
                return Err("deny_paths may not be the filesystem root".into());
            }
            deny_paths.push(c);
        }
        let unix_sockets = self
            .unix_sockets
            .iter()
            .map(|p| unix_socket(p))
            .collect::<Result<Vec<_>, _>>()?;
        if self.deny_write_names.len() > DENY_WRITE_NAMES_MAX {
            return Err(format!("deny_write_names may hold at most {DENY_WRITE_NAMES_MAX} names"));
        }
        let deny_write_names = self.deny_write_names.iter().map(|n| write_name(n)).collect::<Result<Vec<_>, _>>()?;
        let cwd = canonical("cwd", &self.cwd)?;
        if !cwd.is_dir() {
            return Err("cwd must be a directory".into());
        }
        if !allow_read
            .iter()
            .chain(allow_write.iter())
            .any(|root| cwd.starts_with(root))
        {
            return Err("cwd must sit inside allow_read or allow_write".into());
        }
        for k in self.env.keys() {
            if k.is_empty() || k.contains('=') || k.contains('\0') {
                return Err(format!("bad env key: {k:?}"));
            }
        }
        if self.env.values().any(|v| v.contains('\0')) {
            return Err("env values may not contain NUL".into());
        }
        let l = self.limits;
        let wall_ms = l.wall_ms.unwrap_or(WALL_MS_DEFAULT);
        if wall_ms == 0 || wall_ms > WALL_MS_MAX {
            return Err(format!("wall_ms must be 1..={WALL_MS_MAX}"));
        }
        let cpu_s = l.cpu_s.unwrap_or_else(|| wall_ms.div_ceil(1000));
        if cpu_s == 0 || cpu_s > CPU_S_MAX {
            return Err(format!("cpu_s must be 1..={CPU_S_MAX}"));
        }
        let memory_bytes = l.memory_bytes.unwrap_or(MEMORY_DEFAULT);
        if !(MEMORY_MIN..=MEMORY_MAX).contains(&memory_bytes) {
            return Err(format!("memory_bytes must be {MEMORY_MIN}..={MEMORY_MAX}"));
        }
        let stdout_cap = l.stdout_bytes.unwrap_or(OUTPUT_CAP_DEFAULT);
        let stderr_cap = l.stderr_bytes.unwrap_or(OUTPUT_CAP_DEFAULT);
        if stdout_cap > OUTPUT_CAP_MAX || stderr_cap > OUTPUT_CAP_MAX {
            return Err(format!("output caps must be <= {OUTPUT_CAP_MAX}"));
        }
        Ok(Plan {
            command: self.command,
            cwd,
            allow_read,
            allow_write,
            network: self.network,
            protect_secrets: self.protect_secrets,
            deny_paths,
            allow_git_writes: self.allow_git_writes,
            unix_sockets,
            deny_write_names,
            deny_links: self.deny_links,
            env: self.env,
            wall_ms,
            cpu_s,
            memory_bytes,
            stdout_cap,
            stderr_cap,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(json: &str) -> Result<Plan, String> {
        serde_json::from_str::<Request>(json)
            .map_err(|e| e.to_string())?
            .validate()
    }

    #[test]
    fn rejects_unknown_fields_relative_paths_root_and_cwd_outside() {
        assert!(req(r#"{"command":["true"],"cwd":"/tmp","allow_read":["/tmp"],"nope":1}"#).is_err());
        assert!(req(r#"{"command":["true"],"cwd":"tmp","allow_read":["/tmp"]}"#).is_err());
        assert!(req(r#"{"command":["true"],"cwd":"/tmp","allow_write":["/"]}"#).is_err());
        assert!(req(r#"{"command":["true"],"cwd":"/tmp","allow_read":["/usr"]}"#).is_err());
        assert!(req(r#"{"command":[],"cwd":"/tmp","allow_read":["/tmp"]}"#).is_err());
        assert!(req(r#"{"command":["true"],"cwd":"/tmp","allow_read":["/tmp"],"limits":{"wall_ms":0}}"#).is_err());
        let ok = req(r#"{"command":["true"],"cwd":"/tmp","allow_read":["/tmp"]}"#).unwrap();
        assert_eq!(ok.wall_ms, WALL_MS_DEFAULT);
        assert_eq!(ok.cpu_s, 30);
        assert!(!ok.network);
        assert!(ok.unix_sockets.is_empty(), "old requests parse with no socket grants");
    }

    fn sock(path: &str) -> Result<Plan, String> {
        let body = serde_json::json!({"command":["true"],"cwd":"/usr","allow_read":["/usr"],"unix_sockets":[path]});
        req(&body.to_string())
    }

    #[test]
    fn unix_socket_grant_accepts_only_a_canonical_pg_socket_path() {
        let tmp = std::env::temp_dir().canonicalize().unwrap();
        let good = tmp.join(".s.PGSQL.5432");
        let ok = sock(good.to_str().unwrap()).unwrap();
        assert_eq!(ok.unix_sockets, vec![good.clone()]);
        assert!(!ok.network, "a socket grant never implies network");

        let e = sock(".s.PGSQL.5432").unwrap_err();
        assert!(e.contains("absolute"), "{e}");
        let e = sock("tmp/.s.PGSQL.5432").unwrap_err();
        assert!(e.contains("absolute"), "{e}");

        for bad in ["docker.sock", ".s.PGSQL.", ".s.PGSQL.123456", ".s.PGSQL.54a2", ".s.PGSQL.5432.lock", "x.s.PGSQL.5432"] {
            let e = sock(tmp.join(bad).to_str().unwrap()).unwrap_err();
            assert!(e.contains("file name"), "{bad}: {e}");
        }

        let long_dir = tmp.join(format!("qvs-long-{}-{}", std::process::id(), "a".repeat(100)));
        std::fs::create_dir_all(&long_dir).unwrap();
        let e = sock(long_dir.join(".s.PGSQL.5432").to_str().unwrap()).unwrap_err();
        let _ = std::fs::remove_dir_all(&long_dir);
        assert!(e.contains("more than 103"), "{e}");

        let dotted = format!("{}/../{}/.s.PGSQL.5432", tmp.display(), tmp.file_name().unwrap().to_str().unwrap());
        let e = sock(&dotted).unwrap_err();
        assert!(e.contains("canonical"), "{e}");

        let e = sock(&format!("{}/no-such-folder-qvs/.s.PGSQL.5432", tmp.display())).unwrap_err();
        assert!(e.contains("unix_sockets folder"), "{e}");
    }

    #[test]
    fn deny_write_names_and_deny_links_parse_validate_and_default_off() {
        let ok = req(r#"{"command":["true"],"cwd":"/tmp","allow_read":["/tmp"]}"#).unwrap();
        assert!(ok.deny_write_names.is_empty() && !ok.deny_links, "old requests parse with both off");
        let ok = req(r#"{"command":["true"],"cwd":"/tmp","allow_read":["/tmp"],"deny_write_names":["CLAUDE.md",".claude"],"deny_links":true}"#).unwrap();
        assert_eq!(ok.deny_write_names, vec!["CLAUDE.md".to_string(), ".claude".to_string()]);
        assert!(ok.deny_links);
        for bad in [r#""""#, r#""a/b""#, r#"".""#, r#""..""#, r#""a\u0000b""#, "1"] {
            let body = format!(r#"{{"command":["true"],"cwd":"/tmp","allow_read":["/tmp"],"deny_write_names":[{bad}]}}"#);
            let e = req(&body).unwrap_err();
            assert!(e.contains("deny_write_names") || e.contains("invalid type"), "{bad}: {e}");
        }
        let long = format!(r#"{{"command":["true"],"cwd":"/tmp","allow_read":["/tmp"],"deny_write_names":["{}"]}}"#, "a".repeat(256));
        assert!(req(&long).unwrap_err().contains("one path segment"));
        let many = (0..=DENY_WRITE_NAMES_MAX).map(|i| format!("\"n{i}\"")).collect::<Vec<_>>().join(",");
        let e = req(&format!(r#"{{"command":["true"],"cwd":"/tmp","allow_read":["/tmp"],"deny_write_names":[{many}]}}"#)).unwrap_err();
        assert!(e.contains("at most 64"), "{e}");
        assert!(req(r#"{"command":["true"],"cwd":"/tmp","allow_read":["/tmp"],"deny_links":"yes"}"#).is_err());
    }

    /// Review of #295, major 6: the Linux default address-space cap is pinned at 2 GiB (swarm decision 32), never raised
    /// silently (8 GiB is the most a caller may ask), and macOS keeps 512 MiB. A request with no limit gets the default.
    #[test]
    fn the_memory_default_is_pinned() {
        #[cfg(target_os = "linux")]
        assert_eq!(MEMORY_DEFAULT, 2 * 1024 * 1024 * 1024);
        #[cfg(not(target_os = "linux"))]
        assert_eq!(MEMORY_DEFAULT, 512 * 1024 * 1024);
        assert!(MEMORY_DEFAULT < MEMORY_MAX);
        let ok = req(r#"{"command":["true"],"cwd":"/tmp","allow_read":["/tmp"]}"#).unwrap();
        assert_eq!(ok.memory_bytes, MEMORY_DEFAULT);
        let lower = req(r#"{"command":["true"],"cwd":"/tmp","allow_read":["/tmp"],"limits":{"memory_bytes":67108864}}"#).unwrap();
        assert_eq!(lower.memory_bytes, 64 * 1024 * 1024, "a caller may ask lower");
    }
}
