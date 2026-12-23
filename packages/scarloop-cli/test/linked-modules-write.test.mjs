// 2026-11-19, found by a real `/steps` run: `npm test` (vitest) exited 1 through the sandbox runner and 0 outside. Vite writes its
// bundled config to <nearest node_modules>/.vite-temp/; with a LINKED node_modules (a worktree sharing another checkout's install)
// that folder is outside the project, and the OS refused the write. The fix grants only that one folder inside each linked
// node_modules. These tests run the REAL runner (macOS Seatbelt / Linux Landlock) so the grant is proven by the OS, not by a list.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { linkedModuleWriteRoots, prepareLinkedModuleWriteRoots, runnerRequest } from '../dist/runtime.mjs';
import { locateRunner, runInSandbox } from '../src/sandbox.mjs';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-lm-')));
const binary = locateRunner(process.env, join(homedir(), '.scarloop'));
const real = { skip: binary ? false : 'no sandbox runner binary built' };

function linkedProject() {
  const shared = join(tmp(), 'node_modules');
  mkdirSync(shared);
  const project = tmp();
  symlinkSync(shared, join(project, 'node_modules'));
  return { shared, project };
}

test('LM-1: a linked node_modules adds ONLY its .vite-temp folder as writable; a normal project adds nothing', () => {
  const { shared, project } = linkedProject();
  assert.deepEqual(linkedModuleWriteRoots(project), [join(shared, '.vite-temp')]);
  assert.ok(!runnerRequest(project, ['/bin/ls'], false).allow_write.includes(join(shared, '.vite-temp')), 'a folder that does not exist is not requested (the runner would refuse the whole run)');
  assert.deepEqual(prepareLinkedModuleWriteRoots(project), [join(shared, '.vite-temp')]);
  const req = runnerRequest(project, ['/bin/ls'], false);
  assert.ok(req.allow_write.includes(join(shared, '.vite-temp')));
  assert.ok(!req.allow_write.includes(shared), 'the shared node_modules itself is never writable');
  const plain = tmp();
  mkdirSync(join(plain, 'node_modules'));
  assert.deepEqual(linkedModuleWriteRoots(plain), [], 'a real node_modules is inside the project already');
});

test('LM-2: through the real runner, Vite\'s write to <project>/node_modules/.vite-temp works, any other write through the link is still refused', real, async () => {
  const { shared, project } = linkedProject();
  prepareLinkedModuleWriteRoots(project);
  const run = (script) => runInSandbox({ ...runnerRequest(project, ['/bin/bash', '-c', script], false), limits: { wall_ms: 10_000 } }, { binary });
  const ok = await run('mkdir -p node_modules/.vite-temp && echo x > node_modules/.vite-temp/vitest.config.ts.mjs');
  assert.equal(ok.exit_code, 0, JSON.stringify({ e: ok.error, err: ok.stderr }));
  assert.ok(existsSync(join(shared, '.vite-temp', 'vitest.config.ts.mjs')));
  const other = await run('echo x > node_modules/planted.js');
  assert.notEqual(other.exit_code, 0, 'a write elsewhere in the linked folder stays refused');
  assert.equal(existsSync(join(shared, 'planted.js')), false);
  const cache = await run('mkdir -p node_modules/.vite && echo x > node_modules/.vite/cache');
  assert.notEqual(cache.exit_code, 0, 'the sibling cache folder is not granted');
});
