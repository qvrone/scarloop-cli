import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { exec } from '../src/deps.mjs';

const depsUrl = new URL('../src/deps.mjs', import.meta.url).href;

// B3 / G-2.1: a command that exits without reading stdin must not crash the CLI.
// 1 MiB is far more than a pipe buffer, so the write hits a closed pipe for sure.
test('G-2.1: exec survives a command that exits before reading stdin', async () => {
  const r = await exec('sh', ['-c', 'exit 0'], { input: 'x'.repeat(1 << 20), timeoutMs: 5000 });
  assert.equal(r.code, 0);
});

// N2 / G-2.2: stdin is bounded at maxBytes + 1; a larger pipe is refused, not read whole.
test('G-2.2: readStdin refuses a 300 KB pipe with BAD_VALUE', () => {
  const script = `
    import(${JSON.stringify(depsUrl)}).then(({ readStdin }) =>
      readStdin(4096).then(
        (v) => { console.log('LEN ' + v.length); },
        (e) => { console.log('ERR ' + e.code); process.exitCode = 2; }
      ));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    input: 'a'.repeat(300 * 1024),
    encoding: 'utf8',
  });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stdout, /ERR BAD_VALUE/);
});

test('G-2.2b: readStdin accepts a value of exactly 4096 bytes plus a newline', () => {
  const script = `
    import(${JSON.stringify(depsUrl)}).then(({ readStdin }) =>
      readStdin(4096).then((v) => { console.log('LEN ' + Buffer.byteLength(v)); }));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    input: 'a'.repeat(4096) + '\n',
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /LEN 4096/);
});
