import './temp-root.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SANDBOX_URL = new URL('../src/sandbox.mjs', import.meta.url).href;

test("LEAK runInSandbox: a killed runner's surviving descendant does not keep the process alive", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sbx-leak-'));
  const script = join(dir, 'runner.sh');
  // A "runner" that never answers and leaves a child holding its stdout/stderr open.
  writeFileSync(script, '#!/bin/sh\nsleep 30 &\nwait\n');
  chmodSync(script, 0o755);

  const code = `
    import { runInSandbox } from ${JSON.stringify(SANDBOX_URL)};
    try {
      await runInSandbox({ command: ['x'], limits: { wall_ms: 300 } }, { binary: ${JSON.stringify(script)}, graceMs: 300 });
      console.log('resolved');
    } catch (e) {
      console.log('rejected', e && e.message);
    }
  `;

  const start = Date.now();
  const proc = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  proc.stdout.on('data', (b) => { out += b; });
  proc.stderr.on('data', (b) => { err += b; });

  const exited = await new Promise((resolve) => {
    const guard = setTimeout(() => resolve(false), 5_000);
    proc.on('exit', () => { clearTimeout(guard); resolve(true); });
  });
  const elapsed = Date.now() - start;
  if (!exited) proc.kill('SIGKILL');

  assert.ok(exited, `child node process still alive after ${elapsed} ms (stderr: ${err})`);
  assert.ok(elapsed < 5_000, `child node process took ${elapsed} ms to exit`);
  assert.match(out, /rejected/, `stdout: ${out} stderr: ${err}`);
});
