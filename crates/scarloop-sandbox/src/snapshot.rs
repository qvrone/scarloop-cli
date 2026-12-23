//! Files changed: walk the writable roots before and after the run and diff.
use serde::Serialize;
use std::collections::BTreeMap;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

pub const WALK_MAX: usize = 20_000;
pub const REPORT_MAX: usize = 500;

#[derive(Debug, Clone, PartialEq, Eq)]
struct Stamp {
    len: u64,
    mtime_ns: i128,
    /// Status-change time. `utime`/`utimensat` set the modification time to anything but cannot set this one: every
    /// write, chmod, rename or link moves it. A same-length in-place write that puts the mtime back is still seen.
    ctime_ns: i128,
    ino: u64,
}

#[derive(Debug, Default)]
pub struct Snapshot {
    files: BTreeMap<PathBuf, Stamp>,
    pub truncated: bool,
}

#[derive(Debug, Default, Serialize)]
pub struct FilesChanged {
    pub created: Vec<String>,
    pub modified: Vec<String>,
    pub deleted: Vec<String>,
    pub truncated: bool,
}

pub fn take(roots: &[PathBuf]) -> Snapshot {
    let mut snap = Snapshot::default();
    let mut stack: Vec<PathBuf> = roots.to_vec();
    let mut seen = 0usize;
    while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for entry in rd.flatten() {
            seen += 1;
            if seen > WALK_MAX {
                snap.truncated = true;
                return snap;
            }
            let path = entry.path();
            // symlink_metadata: never follow a link out of the root.
            let Ok(md) = std::fs::symlink_metadata(&path) else { continue };
            if md.is_dir() {
                stack.push(path);
            } else {
                let mtime_ns = md.mtime() as i128 * 1_000_000_000 + md.mtime_nsec() as i128;
                let ctime_ns = md.ctime() as i128 * 1_000_000_000 + md.ctime_nsec() as i128;
                snap.files.insert(path, Stamp { len: md.len(), mtime_ns, ctime_ns, ino: md.ino() });
            }
        }
    }
    snap
}

fn show(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

pub fn diff(before: &Snapshot, after: &Snapshot) -> FilesChanged {
    let mut out = FilesChanged { truncated: before.truncated || after.truncated, ..Default::default() };
    let mut total = 0usize;
    let mut push = |list: &mut Vec<String>, p: &Path, out_trunc: &mut bool| {
        total += 1;
        if total > REPORT_MAX {
            *out_trunc = true;
        } else {
            list.push(show(p));
        }
    };
    let mut trunc = out.truncated;
    for (p, stamp) in &after.files {
        match before.files.get(p) {
            None => push(&mut out.created, p, &mut trunc),
            Some(old) if old != stamp => push(&mut out.modified, p, &mut trunc),
            _ => {}
        }
    }
    for p in before.files.keys() {
        if !after.files.contains_key(p) {
            push(&mut out.deleted, p, &mut trunc);
        }
    }
    out.truncated = trunc;
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    fn scratch(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let p = std::env::temp_dir().join(format!("scarloop-snap-{tag}-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    /// Set a file's atime and mtime to the given (seconds, nanoseconds), as `os.utime(ns=...)` does.
    fn set_times(p: &Path, sec: i64, nsec: i64) {
        let c = CString::new(p.as_os_str().as_bytes()).unwrap();
        let t = libc::timespec { tv_sec: sec as libc::time_t, tv_nsec: nsec as _ };
        let times = [t, t];
        assert_eq!(unsafe { libc::utimensat(libc::AT_FDCWD, c.as_ptr(), times.as_ptr(), 0) }, 0);
    }

    /// The old stamp `(len, mtime_ns, ino)` saw nothing here: same length, same inode, mtime put back to the
    /// nanosecond.
    #[test]
    fn a_same_length_in_place_write_with_the_mtime_restored_is_modified() {
        let dir = scratch("stamp");
        let f = dir.join("keep.txt");
        std::fs::write(&f, "AAAA").unwrap();
        std::fs::write(dir.join("still.txt"), "BBBB").unwrap();
        set_times(&f, 1_600_000_000, 123_456_789);
        let before = take(&[dir.clone()]);
        // the same bytes count, the same inode, the same mtime to the nanosecond
        std::fs::OpenOptions::new().write(true).open(&f).unwrap().write_all_at_start(b"ZZZZ");
        set_times(&f, 1_600_000_000, 123_456_789);
        let after = take(&[dir.clone()]);
        let md0 = (before.files.get(&f).unwrap().len, before.files.get(&f).unwrap().mtime_ns, before.files.get(&f).unwrap().ino);
        let md1 = (after.files.get(&f).unwrap().len, after.files.get(&f).unwrap().mtime_ns, after.files.get(&f).unwrap().ino);
        assert_eq!(md0, md1, "control: length, mtime and inode are all unchanged, so only the ctime can tell");
        let d = diff(&before, &after);
        assert_eq!(d.modified, vec![show(&f)], "{d:?}");
        assert!(d.created.is_empty() && d.deleted.is_empty(), "{d:?}");
        // no false positive for a file nobody wrote
        let again = diff(&after, &take(&[dir.clone()]));
        assert!(again.modified.is_empty() && again.created.is_empty() && again.deleted.is_empty(), "{again:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    trait WriteAtStart {
        fn write_all_at_start(&mut self, b: &[u8]);
    }
    impl WriteAtStart for std::fs::File {
        fn write_all_at_start(&mut self, b: &[u8]) {
            use std::io::Write;
            self.write_all(b).unwrap();
        }
    }
}
