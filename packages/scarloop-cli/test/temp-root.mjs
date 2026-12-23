// One temp root per test process, removed when the process exits (2026-11-11: a full run left ~850 folders,
// ~12k over a day, and filled the disk; most tests make temp folders with mkdtemp and never delete them).
// os.tmpdir() reads TMPDIR on every call, so pointing TMPDIR at this root makes every later mkdtemp(tmpdir())
// in this process, and in the processes it starts, land inside it. Loaded by `npm test` (--import) and by
// helpers.mjs, so a single file run with `node --test test/x.test.mjs` cleans up too. Idempotent.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './monorepo-preflight.mjs';

const KEY = Symbol.for('scarloop.test.tempRoot');
if (!globalThis[KEY]) {
  // Short on purpose: the harness's unix socket lives under a temp home, and macOS caps socket paths at 104 bytes
  // (the default /var/folders/.../T is 49 characters; a root under it made 101 tests fail "socket path is too long").
  // mkdtemp makes it 0700, so a shared /tmp is fine.
  const base = process.platform === 'win32' || !existsSync('/tmp') ? tmpdir() : '/tmp';
  const root = mkdtempSync(join(base, 'qvt-'));
  globalThis[KEY] = root;
  process.env.TMPDIR = root;
  process.on('exit', () => {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort at exit */ }
  });
}

/** This process's temp root (for tests that check nothing is left behind). */
export const testTempRoot = globalThis[KEY];
