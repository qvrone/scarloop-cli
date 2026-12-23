// An --import preload that makes starting a child process or writing a file throw, in this process only. Loaded with
// `node --import <this file> <script>`. Every blocked call is also recorded in globalThis.__A47_T21_HITS, so a caller
// that catches the throw and carries on is still caught by the script that checks the list.
import { createRequire, syncBuiltinESMExports } from 'node:module';

const require = createRequire(import.meta.url);
const cp = require('node:child_process');
const fs = require('node:fs');

const hits = [];
globalThis.__A47_T21_HITS = hits;

const SPAWN_MSG = 'A47 T21: a child process was started';
const WRITE_MSG = 'A47 T21: a file was written';

function blocker(what, message) {
  return function blocked() {
    hits.push(what);
    throw new Error(message);
  };
}

for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  cp[name] = blocker('child_process.' + name, SPAWN_MSG);
}

for (const name of [
  'writeFileSync', 'writeFile', 'appendFileSync', 'appendFile', 'mkdirSync', 'mkdir', 'mkdtempSync', 'mkdtemp',
  'rmSync', 'rm', 'rmdirSync', 'unlinkSync', 'unlink', 'renameSync', 'rename', 'copyFileSync', 'copyFile',
  'createWriteStream', 'symlinkSync', 'truncateSync',
]) {
  fs[name] = blocker('fs.' + name, WRITE_MSG);
}

for (const name of ['writeFile', 'appendFile', 'mkdir', 'mkdtemp', 'rm', 'unlink', 'rename', 'copyFile']) {
  fs.promises[name] = blocker('fs.promises.' + name, WRITE_MSG);
}

// open and openSync: only a write, append, read-write or create open is refused; a read open goes through.
const { O_WRONLY = 0, O_RDWR = 0, O_CREAT = 0 } = fs.constants;
function writes(flags) {
  if (typeof flags === 'string') return /[wa+]/.test(flags);
  if (typeof flags === 'number') return (flags & (O_WRONLY | O_RDWR | O_CREAT)) !== 0;
  return false;
}
function guardOpen(name, original) {
  return function guarded(path, flags, ...rest) {
    if (writes(flags)) {
      hits.push(name);
      throw new Error(WRITE_MSG);
    }
    return original.call(this, path, flags, ...rest);
  };
}
fs.openSync = guardOpen('fs.openSync', fs.openSync);
fs.open = guardOpen('fs.open', fs.open);
fs.promises.open = guardOpen('fs.promises.open', fs.promises.open);

// `import { spawn } from 'node:child_process'` and `import { writeFileSync } from 'node:fs'` see the blocked versions.
syncBuiltinESMExports();
