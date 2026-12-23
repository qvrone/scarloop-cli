//! Linux: the deny rules of a request (`protect_secrets`, `deny_paths` inside a granted root, `deny_write_names`) built
//! from Landlock's allow-only rules (2026-12-21, Linux support).
//!
//! Landlock can only ADD access, and a rule on a folder covers everything beneath it, so "allow this folder except
//! `.env`" cannot be said directly. This module says it the other way round: it walks the granted roots and grants
//! every part that holds nothing protected with one rule, and for a folder that does hold something protected (a
//! "fenced folder") it grants only what is beside the protected entry, one rule per file or clean sub-folder. A
//! protected entry gets no rule at all (read-denied) or a read-only rule (write-denied).
//!
//! What follows from that, for a fenced folder (one that directly or deeper holds a protected entry):
//! - its own files keep read (and write, in a write root) one by one; its clean sub-folders keep everything;
//! - nothing can be created, removed or renamed directly in it (that right would reach the protected entry too);
//! - its entries can be listed (the list right covers the protected folders beneath it as well: their NAMES are
//!   listable, never their contents).
//!
//! A protected name can still be CREATED inside a clean writable folder (Landlock has no name rules). Those are found
//! after the run ([`Fence::check`]): every one is renamed aside to `<name>.scarloop-refused` (nothing is deleted)
//! and the run reports `fence_breach`, so a command can never leave one behind for the host to load. The check cannot
//! tell who made the name: one another program creates in a clean folder of a write root DURING the run is renamed
//! aside too (measured 2026-12-21: a run with /tmp as its write root renamed two `.git` folders other test runs were
//! making there), and the message says so. The CLI's write roots are the project, its build cache and private scratch
//! folders, not shared ones.
//!
//! NOT protected: a secret that ANOTHER program creates in a clean folder of a write root DURING the run. The rules
//! are fixed when the command starts and a clean folder has one rule for everything beneath it, so the command can
//! read that file for as long as it runs, however long that is (a dev server: hours), and the file is renamed aside
//! afterwards. Only a folder that already holds a protected entry when the run starts is safe from this. macOS denies
//! by name when a file is opened and has neither effect.
//!
//! Fail closed on what cannot be seen (review of #295, 2026-12-21). Landlock does not govern `chmod`, so a command
//! can make a folder unlistable (`chmod 300 .`, `chmod 100 deep/x`) and so hide what is beneath it from the NEXT run's
//! walk. Therefore: a write root the walk cannot list refuses the run; any other folder (or entry) inside a write root
//! that the walk cannot list or stat gets NO rule at all, so nothing beneath it can be read, written or created, even
//! after the command makes it listable again; and after the run, a folder in a clean writable tree that cannot be
//! listed is a breach (the runner adds owner read and search back, walks it, and renames what it finds aside).
//!
//! Metadata (review of #295, major 1). Landlock has no right for chmod, chown, utime or xattr writes. Under the fence,
//! seccomp refuses the xattr writes (`linux.rs`), and every chmod and chown is made by the runner or refused
//! (`linux_meta.rs`): refused on protected entries and on everything outside the write roots, as on macOS. Behind that,
//! the mode, owner and group of every protected entry inside a write root are recorded before the run and put back after
//! it, and a change is reported as `fence_breach`. A fenced folder whose owner rights were taken away is
//! given them back first, so what it holds can be checked. Not covered (a Linux limit; macOS denies it): access and
//! modification TIMES of any entry the person owns (`touch -d`), protected or outside the write roots.
use crate::request::Plan;
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

/// The most entries the walk of the write roots may visit. Past it the run is refused: what was not walked cannot be
/// fenced (fail closed, as the builder's own secret walk is).
pub const FENCE_WALK_MAX: usize = 200_000;

/// The walk cap in use: FENCE_WALK_MAX; debug builds only, a test may lower it (SCARLOOP_SANDBOX_TEST_FENCE_WALK_MAX).
pub fn walk_max() -> usize {
    #[cfg(debug_assertions)]
    if let Some(n) = std::env::var("SCARLOOP_SANDBOX_TEST_FENCE_WALK_MAX").ok().and_then(|v| v.parse::<usize>().ok()) {
        return n;
    }
    FENCE_WALK_MAX
}

/// The suffix a protected name created during a run is renamed to.
pub const REFUSED_SUFFIX: &str = ".scarloop-refused";

/// What one Landlock rule grants.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Grant {
    /// Read (and execute) everything beneath.
    ReadBeneath,
    /// Every right beneath (a clean writable folder).
    AllBeneath,
    /// A fenced folder: list it, nothing else on the folder itself.
    ListOnly,
    /// One file: read and execute.
    FileRead,
    /// One file: read, execute, write and truncate.
    FileWrite,
}

/// The metadata of one protected entry the command must not change (Landlock does not govern it).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Meta {
    mode: u32,
    uid: u32,
    gid: u32,
    link: bool,
}

fn meta_of(md: &std::fs::Metadata) -> Meta {
    use std::os::unix::fs::MetadataExt;
    Meta { mode: md.mode() & 0o7777, uid: md.uid(), gid: md.gid(), link: md.file_type().is_symlink() }
}

#[derive(Debug, Default)]
pub struct Fence {
    pub rules: Vec<(PathBuf, Grant)>,
    /// The clean writable folders: a protected name can be created in them, so they are checked after the run.
    pub watch: Vec<PathBuf>,
    /// Denied paths that did not exist before the run and sit in a writable root: checked after the run.
    pub absent: Vec<PathBuf>,
    /// Folders and entries inside a write root the walk could not list or stat: they get no rule (nothing beneath them
    /// is reachable), never a rule granted without knowing what is beneath.
    pub unlisted: HashSet<PathBuf>,
    /// Every write-denied entry inside a write root with its mode, owner and group before the run: put back after it.
    pub meta: Vec<(PathBuf, Meta)>,
    /// Every fenced folder of a write root with its mode before the run: owner rights it lost are given back before the
    /// check (a clean one is in `watch`, which does the same for a folder that cannot be listed).
    pub folders: Vec<(PathBuf, Meta)>,
    /// The walk cap this fence was planned with (the check after the run uses the same).
    walk_max: usize,
    /// The policy, kept for the check after the run.
    policy: Policy,
}

/// The deny rules of one request, as path tests.
#[derive(Debug, Default, Clone)]
pub struct Policy {
    write_roots: Vec<PathBuf>,
    /// deny_paths, plus `<write root>/.scarloop` for every write root when protect_secrets is on (macOS: the top-level rule).
    deny: Vec<PathBuf>,
    protect: bool,
    git_writes: bool,
    /// deny_write_names, lower-cased.
    names: Vec<String>,
}

/// True when the request carries a deny rule Landlock cannot say without this module.
pub fn needed(plan: &Plan) -> bool {
    plan.protect_secrets || !plan.deny_write_names.is_empty() || plan.deny_paths.iter().any(|d| {
        plan.allow_read.iter().chain(plan.allow_write.iter()).any(|root| d.starts_with(root))
    })
}

fn fold(s: &str) -> String {
    s.to_lowercase()
}

/// The secret leaf names of the macOS profile (`macos.rs`, protect_secrets), the same cases: `.env*`, `*.pem|key|p12|pfx`,
/// `id_rsa*|id_ed25519*|id_ecdsa*` exact case; the credential files (`.npmrc`, `_npmrc`, `.netrc`, `_netrc`, `.pypirc`,
/// `_pypirc`, `.git-credentials`, `.docker/config.json`) in any letter case.
pub fn secret_name(path: &Path, root: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else { return false };
    if name.starts_with(".env") || ["rsa", "ed25519", "ecdsa"].iter().any(|k| name.starts_with(&format!("id_{k}"))) {
        return true;
    }
    if [".pem", ".key", ".p12", ".pfx"].iter().any(|e| name.ends_with(e)) {
        return true;
    }
    let f = fold(name);
    if ["npmrc", "netrc", "pypirc"].iter().any(|n| f == format!(".{n}") || f == format!("_{n}")) || f == ".git-credentials" {
        return true;
    }
    if f == "config.json" {
        if let Some(parent) = path.parent() {
            let pn = parent.file_name().and_then(|n| n.to_str()).map(fold);
            return pn.as_deref() == Some(".docker") && parent.starts_with(root) && parent != root;
        }
    }
    false
}

impl Policy {
    pub fn of(plan: &Plan) -> Policy {
        let mut deny = plan.deny_paths.clone();
        if plan.protect_secrets {
            deny.extend(plan.allow_write.iter().map(|w| w.join(".scarloop")));
        }
        Policy {
            write_roots: plan.allow_write.clone(),
            deny,
            protect: plan.protect_secrets,
            git_writes: plan.allow_git_writes,
            names: plan.deny_write_names.iter().map(|n| fold(n)).collect(),
        }
    }

    fn writable(&self, p: &Path) -> bool {
        self.write_roots.iter().any(|w| p.starts_with(w))
    }

    /// Neither read nor written: under a denied path, or a secret name strictly inside a write root (protect_secrets).
    pub fn read_denied(&self, p: &Path) -> bool {
        if self.deny.iter().any(|d| p.starts_with(d)) {
            return true;
        }
        self.protect && self.write_roots.iter().any(|w| p.starts_with(w) && p != w && secret_name(p, w))
    }

    /// Not written (reading may stay): read-denied, or a segment below a write root is `.git` (protect_secrets without
    /// allow_git_writes) or one of deny_write_names in any letter case. Segment tests run against EVERY write root that
    /// holds the path, as the macOS regexes do (each write root gets its own deny rule there).
    pub fn write_denied(&self, p: &Path) -> bool {
        if self.read_denied(p) {
            return true;
        }
        self.write_roots.iter().any(|w| {
            let Ok(rel) = p.strip_prefix(w) else { return false };
            rel.components().any(|c| match c {
                Component::Normal(s) => {
                    let s = s.to_string_lossy();
                    (self.protect && !self.git_writes && s == ".git") || self.names.contains(&fold(&s))
                }
                _ => false,
            })
        })
    }

    /// May the command change the mode or owner of `p`: an entry of a write root that is not protected.
    pub fn may_change(&self, p: &Path) -> bool {
        self.eff_write(p)
    }

    /// May be written: inside a write root and not write-denied.
    fn eff_write(&self, p: &Path) -> bool {
        self.writable(p) && !self.write_denied(p)
    }
}

/// Builds the rules for every root of the plan (SYSTEM_READ entries included by the caller in `read_roots`).
pub fn plan_fence(read_roots: &[PathBuf], plan: &Plan) -> Result<Fence, String> {
    plan_fence_capped(read_roots, plan, walk_max())
}

/// [`plan_fence`] with an explicit walk cap (the unit tests use a small one).
pub fn plan_fence_capped(read_roots: &[PathBuf], plan: &Plan, walk_max: usize) -> Result<Fence, String> {
    let policy = Policy::of(plan);
    // Every root, dropping one that is itself denied (macOS: a deny overrides every allow).
    let mut roots: Vec<PathBuf> = read_roots.iter().chain(plan.allow_read.iter()).chain(plan.allow_write.iter()).cloned().collect();
    roots.sort();
    roots.dedup();
    roots.retain(|r| !policy.read_denied(r));
    let tops: Vec<PathBuf> = roots.iter().filter(|r| !roots.iter().any(|o| o != *r && r.starts_with(o))).cloned().collect();

    // Phase 1: walk every write root once; a folder is "dirty" when a protected entry sits beneath it whose rights
    // differ from the folder's own (a read-denied entry anywhere; a write-denied entry under a writable folder).
    // A folder (or entry) the walk cannot list or stat is never granted blind: it gets no rule and its parent is fenced
    // (review of #295, blocker: a command could `chmod 100` a folder so that the next run's walk skipped it).
    let mut dirty: HashSet<PathBuf> = HashSet::new();
    let mut unlisted: HashSet<PathBuf> = HashSet::new();
    let mut meta: Vec<(PathBuf, Meta)> = Vec::new();
    let mut seen = 0usize;
    let too_many = || format!("the write roots hold more than {walk_max} entries, so their protected files cannot all be fenced on Linux; the run is refused");
    for w in &plan.allow_write {
        if policy.read_denied(w) {
            continue;
        }
        let mut stack = vec![w.clone()];
        while let Some(dir) = stack.pop() {
            let rd = match std::fs::read_dir(&dir) {
                Ok(rd) => rd,
                Err(e) if dir == *w => {
                    return Err(format!("fence: the write root {} cannot be listed ({e}), so its protected files cannot be fenced; the run is refused", w.display()));
                }
                Err(_) => {
                    unlisted.insert(dir.clone());
                    if let Some(parent) = dir.parent() {
                        mark(&mut dirty, parent, w);
                    }
                    continue;
                }
            };
            let dir_w = policy.eff_write(&dir);
            for e in rd {
                let e = e.map_err(|err| format!("fence: cannot list {} ({err}); the run is refused", dir.display()))?;
                seen += 1;
                if seen > walk_max {
                    return Err(too_many());
                }
                let p = e.path();
                let protected = policy.read_denied(&p) || (dir_w && policy.write_denied(&p));
                if protected {
                    mark(&mut dirty, &dir, w);
                }
                let Ok(md) = std::fs::symlink_metadata(&p) else {
                    // Listed but not stat-able (a folder with read and no search right): what it is cannot be known.
                    unlisted.insert(p);
                    mark(&mut dirty, &dir, w);
                    continue;
                };
                if policy.write_denied(&p) {
                    meta.push((p.clone(), meta_of(&md)));
                }
                // Read-denied folders are walked too (for their entries' metadata); they get no rule either way.
                if md.is_dir() {
                    stack.push(p);
                }
            }
        }
    }

    let mut fence = Fence { policy: policy.clone(), unlisted, meta, walk_max, ..Fence::default() };
    for t in &tops {
        visit(t, &roots, &policy, &dirty, &mut fence)?;
    }
    // Denied paths that do not exist yet, inside a write root: a command could create them; checked after the run.
    // Spelled from the nearest folder that exists, resolved, so no link from before the run is mistaken for a new one.
    for d in &policy.deny {
        if std::fs::symlink_metadata(d).is_ok() {
            continue;
        }
        let c = resolved_absent(d);
        if policy.write_roots.iter().any(|w| c.starts_with(w) && c != *w) {
            fence.absent.push(c);
        }
    }
    Ok(fence)
}

/// `d` (which does not exist) with its nearest existing folder resolved: `/a/link/x` becomes `/real/x`.
fn resolved_absent(d: &Path) -> PathBuf {
    let mut rest = Vec::new();
    let mut cur = d;
    while let Some(parent) = cur.parent() {
        rest.push(cur.file_name().map(|n| n.to_os_string()).unwrap_or_default());
        if let Ok(real) = parent.canonicalize() {
            let mut out = real;
            for r in rest.iter().rev() {
                out.push(r);
            }
            return out;
        }
        cur = parent;
    }
    d.to_path_buf()
}

/// Marks `dir` and every folder above it up to `root` as dirty.
fn mark(dirty: &mut HashSet<PathBuf>, dir: &Path, root: &Path) {
    let mut cur = Some(dir);
    while let Some(d) = cur {
        if !dirty.insert(d.to_path_buf()) {
            return; // already marked, and so are its parents
        }
        if d == root {
            return;
        }
        cur = d.parent();
    }
}

/// Whether folder `d` must be granted piece by piece rather than with one rule.
fn must_descend(d: &Path, w: bool, roots: &[PathBuf], policy: &Policy, dirty: &HashSet<PathBuf>) -> bool {
    if policy.writable(d) && dirty.contains(d) {
        return true;
    }
    // A denied path strictly beneath (deny_paths inside a read-only root: no walk needed, a prefix test says it).
    if policy.deny.iter().any(|x| x != d && x.starts_with(d) && std::fs::symlink_metadata(x).is_ok()) {
        return true;
    }
    // A root beneath that may be written while this folder may not (a write root inside a read root).
    !w && roots.iter().any(|r| r != d && r.starts_with(d) && policy.eff_write(r))
}

fn visit(d: &Path, roots: &[PathBuf], policy: &Policy, dirty: &HashSet<PathBuf>, fence: &mut Fence) -> Result<(), String> {
    if policy.read_denied(d) || fence.unlisted.contains(d) {
        return Ok(());
    }
    let Ok(md) = std::fs::symlink_metadata(d) else { return Ok(()) };
    let w = policy.eff_write(d);
    if md.is_file() {
        fence.rules.push((d.to_path_buf(), if w { Grant::FileWrite } else { Grant::FileRead }));
        return Ok(());
    }
    if !md.is_dir() {
        return Ok(()); // a link, socket or device entry gets no rule: reaching it resolves to its target's own rules
    }
    if !must_descend(d, w, roots, policy, dirty) {
        fence.rules.push((d.to_path_buf(), if w { Grant::AllBeneath } else { Grant::ReadBeneath }));
        if w {
            fence.watch.push(d.to_path_buf());
        }
        return Ok(());
    }
    fence.rules.push((d.to_path_buf(), Grant::ListOnly));
    if policy.writable(d) {
        fence.folders.push((d.to_path_buf(), meta_of(&md)));
    }
    let rd = std::fs::read_dir(d).map_err(|e| format!("fence: cannot list {}: {e}", d.display()))?;
    for e in rd {
        let e = e.map_err(|err| format!("fence: cannot list {}: {err}", d.display()))?;
        visit(&e.path(), roots, policy, dirty, fence)?;
    }
    Ok(())
}

/// One protected name found after the run, and where it was put.
#[derive(Debug)]
pub struct Breach {
    pub path: PathBuf,
    pub moved_to: Option<PathBuf>,
    /// Set for a breach that is not a renamed name (a folder made unlistable, metadata put back).
    pub note: Option<&'static str>,
}

/// What the check after the run found and did.
#[derive(Debug)]
pub struct Checked {
    pub breaches: Vec<Breach>,
    /// Set when the walk for protected names met more entries than the cap.
    pub unfinished: Option<String>,
}

/// Gives the owner read, write and search on a folder again (`chmod u+rwx`; write so that what is found can be renamed
/// aside). True when it was done. Only used on a folder that was listable before the run.
fn owner_rx(dir: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    let Ok(md) = std::fs::symlink_metadata(dir) else { return false };
    if !md.is_dir() {
        return false;
    }
    let mode = md.permissions().mode() & 0o7777;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(mode | 0o700)).is_ok()
}

/// Lists `dir` whole, with every entry's metadata; None when any of it cannot be read.
fn list_all(dir: &Path) -> Option<Vec<(PathBuf, std::fs::Metadata)>> {
    let mut out = Vec::new();
    for e in std::fs::read_dir(dir).ok()? {
        let p = e.ok()?.path();
        match std::fs::symlink_metadata(&p) {
            Ok(md) => out.push((p, md)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return None,
        }
    }
    Some(out)
}

impl Fence {
    /// After the run (every process of the command is gone): every protected entry in a clean writable folder, and
    /// every absent denied path that now exists (or whose folder was swapped for a link), is renamed aside, and every
    /// protected entry gets its mode and owner back. Past the walk cap the names go on being looked for up to twice
    /// the cap; `unfinished` then says that not every name could be checked. The caller reports that as a breach too.
    /// Whatever happens to the walk, the other two checks are made.
    pub fn check(&self) -> Checked {
        let mut out = Vec::new();
        let mut seen = 0usize;
        let max = self.walk_max;
        let mut unfinished = None;
        // Parents first (the order they were walked in): a folder the owner cannot open hides everything beneath it.
        for (p, before) in &self.folders {
            use std::os::unix::fs::PermissionsExt;
            let Ok(md) = std::fs::symlink_metadata(p) else { continue };
            let now = meta_of(&md);
            let lost = before.mode & 0o700 & !now.mode;
            if !md.is_dir() || lost == 0 {
                continue;
            }
            let ok = std::fs::set_permissions(p, std::fs::Permissions::from_mode(now.mode | lost)).is_ok();
            out.push(Breach { path: p.clone(), moved_to: None, note: Some(if ok { "the owner's rights on it were taken away; put back" } else { "the owner's rights on it were taken away; could not be put back" }) });
        }
        'walk: for w in &self.watch {
            let mut stack = vec![w.clone()];
            while let Some(dir) = stack.pop() {
                // Every folder here was listable before the run (an unlistable one got no rule and is not watched): one
                // that cannot be listed now was made so during the run and could hide a protected name. Owner read and
                // search are put back and it is walked; if that fails it is renamed aside (a watched root cannot be).
                let entries = match list_all(&dir) {
                    Some(v) => v,
                    None => {
                        let fixed = owner_rx(&dir).then(|| list_all(&dir)).flatten();
                        match fixed {
                            Some(v) => {
                                out.push(Breach { path: dir.clone(), moved_to: None, note: Some("made unlistable during the run; owner rights put back and checked") });
                                v
                            }
                            None if dir == *w => {
                                out.push(Breach { path: dir.clone(), moved_to: None, note: Some("cannot be listed after the run, so it could not be checked") });
                                continue;
                            }
                            None => {
                                out.push(aside(&dir));
                                continue;
                            }
                        }
                    }
                };
                for (p, md) in entries {
                    seen += 1;
                    if seen > max {
                        unfinished = Some(format!("more than {max} entries after the run: the protected names could not all be checked"));
                        if seen > max.saturating_mul(2) {
                            break 'walk;
                        }
                    }
                    if self.policy.write_denied(&p) {
                        out.push(aside(&p));
                    } else if md.is_dir() {
                        stack.push(p);
                    }
                }
            }
        }
        for d in &self.absent {
            if out.iter().any(|b| d.starts_with(&b.path)) {
                continue;
            }
            let Some(w) = self.policy.write_roots.iter().find(|w| d.starts_with(w)) else { continue };
            if let Some(p) = first_present(d, w) {
                out.push(aside(&p));
            }
        }
        // Mode, owner and group of every protected entry, put back if the command changed them (Landlock does not
        // govern chmod or chown). A link's own mode means nothing on Linux, so only its owner is compared.
        let renamed: Vec<PathBuf> = out.iter().filter(|b| b.moved_to.is_some()).map(|b| b.path.clone()).collect();
        for (p, before) in &self.meta {
            if renamed.iter().any(|r| p.starts_with(r)) {
                continue; // moved aside with what holds it
            }
            let Ok(md) = std::fs::symlink_metadata(p) else { continue };
            let now = meta_of(&md);
            if now.link != before.link {
                continue; // replaced by another kind of entry: not the entry recorded (a rename of it is refused anyway)
            }
            let mode_changed = !now.link && now.mode != before.mode;
            let owner_changed = now.uid != before.uid || now.gid != before.gid;
            if !mode_changed && !owner_changed {
                continue;
            }
            let mut put_back = true;
            if owner_changed {
                put_back &= std::os::unix::fs::lchown(p, Some(before.uid), Some(before.gid)).is_ok();
            }
            if mode_changed {
                use std::os::unix::fs::PermissionsExt;
                put_back &= std::fs::set_permissions(p, std::fs::Permissions::from_mode(before.mode)).is_ok();
            }
            out.push(Breach {
                path: p.clone(),
                moved_to: None,
                note: Some(if put_back { "mode or owner of a protected entry changed; put back" } else { "mode or owner of a protected entry changed; could not be put back" }),
            });
        }
        Checked { breaches: out, unfinished }
    }

    pub fn policy(&self) -> Policy {
        self.policy.clone()
    }
}

/// The first component of `d` below write root `w` (walking down from `w`, which is resolved) that is a link, or `d`
/// itself when it exists; None when `d` does not exist and no link stands on its way. Never follows a link, and never
/// names `w` or anything above it.
fn first_present(d: &Path, w: &Path) -> Option<PathBuf> {
    let rel = d.strip_prefix(w).ok()?;
    let mut cur = w.to_path_buf();
    for c in rel.components() {
        cur.push(c);
        match std::fs::symlink_metadata(&cur) {
            Err(_) => return None,
            Ok(md) if md.file_type().is_symlink() => return Some(cur),
            Ok(_) => {}
        }
    }
    Some(cur)
}

/// Renames `p` to `<p>.scarloop-refused` (then `-2`, `-3`, ...), never over an existing entry. A rename never follows
/// the last component, so a link is moved, not its target. When the command took the owner's write or search right on
/// the folder away, the owner gets it back for the rename only.
fn aside(p: &Path) -> Breach {
    let base = p.as_os_str().to_string_lossy().into_owned();
    for n in 1..1000 {
        let to = PathBuf::from(if n == 1 { format!("{base}{REFUSED_SUFFIX}") } else { format!("{base}{REFUSED_SUFFIX}-{n}") });
        if std::fs::symlink_metadata(&to).is_ok() {
            continue;
        }
        let moved = std::fs::rename(p, &to).is_ok() || p.parent().is_some_and(|dir| {
            let Ok(md) = std::fs::symlink_metadata(dir) else { return false };
            let moved = owner_rx(dir) && std::fs::rename(p, &to).is_ok();
            let _ = std::fs::set_permissions(dir, md.permissions());
            moved
        });
        return Breach { path: p.to_path_buf(), moved_to: moved.then_some(to), note: None };
    }
    Breach { path: p.to_path_buf(), moved_to: None, note: None }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn plan(write: &Path) -> Plan {
        Plan {
            command: vec!["true".into()],
            cwd: write.to_path_buf(),
            allow_read: vec![],
            allow_write: vec![write.to_path_buf()],
            network: false,
            protect_secrets: true,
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

    fn scratch(tag: &str) -> PathBuf {
        let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let d = std::env::temp_dir().join(format!("scarloop-fence-unit-{tag}-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        d.canonicalize().unwrap()
    }

    /// Review of #295, major 2: both walk caps fail closed. Before the run, more entries than the cap refuse the run;
    /// after it, more entries than the cap make the check an error (the run reports `fence_breach`), never a pass.
    #[test]
    fn the_walk_caps_fail_closed() {
        let d = scratch("caps");
        for i in 0..5 {
            std::fs::write(d.join(format!("f{i}")), "x").unwrap();
        }
        let p = plan(&d);
        assert!(plan_fence_capped(&[], &p, 5).is_ok(), "5 entries fit a cap of 5");
        let e = plan_fence_capped(&[], &p, 4).unwrap_err();
        assert!(e.contains("more than 4 entries") && e.contains("refused"), "{e}");
        let f = plan_fence_capped(&[], &p, 5).unwrap();
        assert!(f.check().breaches.is_empty(), "control: nothing changed");
        std::fs::write(d.join("f5"), "x").unwrap();
        let e = f.check().unfinished.unwrap();
        assert!(e.contains("more than 5 entries after the run"), "{e}");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// Review of #295, major 1: the mode, owner and group of a protected entry are recorded before the run and put back
    /// after it, and the change is a breach. An ordinary file's mode is the command's to change.
    #[test]
    fn protected_metadata_is_put_back_and_reported() {
        use std::os::unix::fs::PermissionsExt;
        let d = scratch("meta");
        std::fs::write(d.join(".env"), "S").unwrap();
        std::fs::create_dir_all(d.join(".git/hooks")).unwrap();
        std::fs::write(d.join(".git/hooks/pre-commit"), "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(d.join(".env"), std::fs::Permissions::from_mode(0o600)).unwrap();
        std::fs::set_permissions(d.join(".git/hooks/pre-commit"), std::fs::Permissions::from_mode(0o644)).unwrap();
        std::fs::write(d.join("plain.txt"), "x").unwrap();
        let f = plan_fence_capped(&[], &plan(&d), 1000).unwrap();
        assert!(f.check().breaches.is_empty(), "control: nothing changed");
        std::fs::set_permissions(d.join(".env"), std::fs::Permissions::from_mode(0o666)).unwrap();
        std::fs::set_permissions(d.join(".git/hooks/pre-commit"), std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(d.join("plain.txt"), std::fs::Permissions::from_mode(0o600)).unwrap();
        let b = f.check().breaches;
        let mode = |p: &str| std::fs::metadata(d.join(p)).unwrap().permissions().mode() & 0o7777;
        assert_eq!(mode(".env"), 0o600);
        assert_eq!(mode(".git/hooks/pre-commit"), 0o644, "a hook made executable is put back");
        assert_eq!(mode("plain.txt"), 0o600, "an ordinary file keeps the command's mode");
        assert_eq!(b.len(), 2, "{b:?}");
        assert!(b.iter().all(|x| x.note == Some("mode or owner of a protected entry changed; put back")), "{b:?}");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// Review of #295, round 2, major 1: past the cap the modes are still put back and the absent denied path is still
    /// checked, also when the walk itself was given up (more than twice the cap).
    #[test]
    fn past_the_cap_the_other_checks_are_still_made() {
        use std::os::unix::fs::PermissionsExt;
        let d = scratch("capmeta");
        std::fs::create_dir_all(d.join(".git/hooks")).unwrap();
        std::fs::create_dir_all(d.join("src")).unwrap();
        let hook = d.join(".git/hooks/pre-commit");
        std::fs::write(&hook, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o644)).unwrap();
        let mut p = plan(&d);
        p.deny_paths = vec![d.join("src/absent")];
        let f = plan_fence_capped(&[], &p, 4).unwrap();
        for i in 0..20 {
            std::fs::write(d.join(format!("src/f{i}")), "x").unwrap();
        }
        std::fs::write(d.join("src/absent"), "x").unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        let c = f.check();
        assert!(c.unfinished.unwrap().contains("more than 4 entries after the run"));
        assert_eq!(std::fs::metadata(&hook).unwrap().permissions().mode() & 0o7777, 0o644, "the hook stayed switched on");
        assert!(!d.join("src/absent").exists() && d.join("src/absent.scarloop-refused").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    /// Round 3, major 3: the walk after the run ends at twice the cap, however much a command made (here one folder inside
    /// the other, so the order is fixed): the name far below is not reached, and the check says it is unfinished.
    #[test]
    fn the_walk_after_the_run_ends_at_twice_the_cap() {
        let d = scratch("twice");
        let f = plan_fence_capped(&[], &plan(&d), 4).unwrap();
        let deep = |n: usize| (0..n).fold(d.clone(), |p, _| p.join("d"));
        std::fs::create_dir_all(deep(20)).unwrap();
        std::fs::write(deep(20).join(".env"), "S").unwrap();
        let c = f.check();
        assert!(c.unfinished.is_some() && c.breaches.is_empty(), "{:?}", c.breaches);
        std::fs::write(deep(7).join(".env"), "S").unwrap();
        std::fs::remove_dir_all(deep(8)).unwrap();
        let c = f.check();
        assert!(c.unfinished.is_some() && c.breaches.len() == 1, "control: a name before twice the cap is found: {:?}", c.breaches);
        let _ = std::fs::remove_dir_all(&d);
    }

    /// Round 2, major 2: a watched folder that cannot be looked at after the run is a breach, and so is a folder that stays
    /// unlistable whatever is tried (here: a path longer than the kernel takes), which is renamed aside.
    #[test]
    fn what_cannot_be_listed_after_the_run_is_a_breach() {
        let d = scratch("gone");
        std::fs::write(d.join(".env"), "S").unwrap();
        std::fs::create_dir_all(d.join("src")).unwrap();
        let f = plan_fence_capped(&[], &plan(&d), 1000).unwrap();
        assert_eq!(f.watch, vec![d.join("src")]);
        std::fs::remove_dir(d.join("src")).unwrap();
        let b = f.check().breaches;
        assert_eq!(b.len(), 1, "{b:?}");
        assert_eq!((b[0].path.clone(), b[0].note), (d.join("src"), Some("cannot be listed after the run, so it could not be checked")));
        // 25 folders of 180 letters, made one inside the other by a shell (a path that long cannot be given whole).
        std::fs::create_dir_all(d.join("src")).unwrap();
        let script = "n=$(printf 'a%.0s' $(seq 180)); i=0; while [ $i -lt 25 ]; do mkdir $n && cd -P ./$n || exit 1; i=$((i+1)); done";
        let made = std::process::Command::new("/bin/bash").arg("-c").arg(script).current_dir(d.join("src")).status().unwrap();
        assert!(made.success(), "the deep folders could not be made");
        let b = f.check().breaches;
        assert_eq!(b.len(), 1, "{b:?}");
        assert!(b[0].moved_to.is_some() && b[0].path.starts_with(d.join("src")), "{b:?}");
        let _ = std::process::Command::new("/bin/rm").arg("-rf").arg(&d).status();
    }

    /// Round 2, major 2: the group of a protected entry is compared and put back too. Needs root (chown).
    #[test]
    fn a_changed_group_is_put_back() {
        use std::os::unix::fs::MetadataExt;
        if unsafe { libc::geteuid() } != 0 {
            eprintln!("NOT RUN: only root can give a file to another group here");
            return;
        }
        let d = scratch("group");
        std::fs::write(d.join(".env"), "S").unwrap();
        let f = plan_fence_capped(&[], &plan(&d), 1000).unwrap();
        let ids = || std::fs::metadata(d.join(".env")).map(|m| (m.uid(), m.gid())).unwrap();
        let before = ids();
        // The group alone, then the owner alone.
        for (u, g) in [(None, Some(before.1 + 7)), (Some(before.0 + 7), None)] {
            std::os::unix::fs::lchown(d.join(".env"), u, g).unwrap();
            assert_ne!(ids(), before);
            let b = f.check().breaches;
            assert_eq!(ids(), before);
            assert_eq!(b.len(), 1, "{b:?}");
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn secret_names_match_the_macos_profile() {
        let w = Path::new("/w");
        for yes in ["/w/.env", "/w/a/.env.local", "/w/k.pem", "/w/a/b.key", "/w/c.p12", "/w/d.pfx", "/w/id_rsa", "/w/id_ed25519.pub",
            "/w/.npmrc", "/w/_NETRC", "/w/a/.PyPiRc", "/w/.git-credentials", "/w/.docker/config.json", "/w/a/.DOCKER/Config.json"] {
            assert!(secret_name(Path::new(yes), w), "{yes}");
        }
        for no in ["/w/env", "/w/x.env", "/w/.ENV", "/w/k.PEM", "/w/npmrc", "/w/.npmrcx", "/w/config.json", "/w/dot/config.json", "/w/netrc.txt"] {
            assert!(!secret_name(Path::new(no), w), "{no}");
        }
    }

    #[test]
    fn segments_are_tested_against_each_write_root() {
        let mut p = plan(Path::new("/x/.claude/worktrees/w1"));
        p.protect_secrets = false;
        p.deny_write_names = vec!["CLAUDE.md".into(), ".claude".into()];
        let pol = Policy::of(&p);
        assert!(!pol.write_denied(Path::new("/x/.claude/worktrees/w1/fine.txt")), "a root under .claude/ is not denied as a whole");
        assert!(pol.write_denied(Path::new("/x/.claude/worktrees/w1/a/claude.MD")));
        let mut g = plan(Path::new("/w"));
        let pol = Policy::of(&g);
        assert!(pol.write_denied(Path::new("/w/.git/hooks/x")) && !pol.read_denied(Path::new("/w/.git/hooks/x")));
        assert!(pol.read_denied(Path::new("/w/.scarloop/a")) && !pol.read_denied(Path::new("/w/sub/.scarloop/a")));
        g.allow_git_writes = true;
        assert!(!Policy::of(&g).write_denied(Path::new("/w/.git/hooks/x")));
    }
}
