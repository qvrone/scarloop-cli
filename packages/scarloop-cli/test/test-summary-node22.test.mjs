// Found 2026-11-26 by the scorer: Node 22's spec reporter prints its summary ("ℹ tests / ℹ pass / ℹ fail") and THEN a
// long "failing tests" section with stack traces. A red run read only from its last lines lost the summary and was
// misread as could_not_run, so a real red guard was scored "could not run" and a red step could look like it never
// failed.
//   (1) shell.run / scarloop_run: testSummaryLines (harness.mjs) must pick the ℹ summary lines out of the WHOLE output.
//   (2) db.scratch_test / scarloop scratch-test: runScratchDbTest must classify from the whole output, not the 40-line tail.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { testSummaryLines } from '../src/harness.mjs';

const NODE22_RED = ['✔ smoke (0.4ms)', '✖ tenant B reads none (2ms)', 'ℹ tests 3', 'ℹ suites 0', 'ℹ pass 1', 'ℹ fail 2', 'ℹ cancelled 0', 'ℹ skipped 0', 'ℹ todo 0', 'ℹ duration_ms 70', '',
  '✖ failing tests:', ...Array.from({ length: 80 }, (_, i) => '      at frame ' + i + ' (node:internal/test_runner/test:1047:25)')].join('\n');

test('SUM1: testSummaryLines keeps Node 22 spec-reporter summary lines (ℹ tests / ℹ pass / ℹ fail) from the whole output', () => {
  const s = testSummaryLines(NODE22_RED);
  assert.match(s, /^ℹ tests 3$/m);
  assert.match(s, /^ℹ fail 2$/m);
  assert.match(s, /^ℹ pass 1$/m);
});

const here = dirname(fileURLToPath(import.meta.url));
const RUNTIME = join(here, '../dist/runtime.mjs');
const SANDBOX = [process.env.SCARLOOP_SANDBOX_BIN, join(here, '../../../target/release/scarloop-sandbox')].find((p) => p && existsSync(p)) ?? null;
const PG = '/opt/homebrew/opt/postgresql@14/bin';
const skip = process.platform !== 'darwin' ? 'macOS only' : !SANDBOX ? 'no sandbox runner' : !existsSync(join(PG, 'initdb')) ? 'no Postgres 14' : !existsSync(RUNTIME) ? 'no dist/runtime.mjs' : false;
test('SUM2: a red node --test run with 80 lines of stacks after its summary is FAILED, not could_not_run (runScratchDbTest)', { skip, timeout: 180_000 }, async () => {
  const rt = await import(pathToFileURL(RUNTIME).href);
  const base = join(homedir(), 'acp-scratch'); mkdirSync(base, { recursive: true });
  const dir = realpathSync(mkdtempSync(join(base, 'sum2-')));
  const tmp = realpathSync(mkdtempSync('/tmp/qvs-'));
  try {
    mkdirSync(join(dir, 'migrations'));
    writeFileSync(join(dir, 'migrations/001.sql'), 'CREATE TABLE t (id int);\n');
    // a script that prints a Node 22 style red report: the summary, then 80 stack lines; exit 1
    writeFileSync(join(dir, 'red.cjs'), 'process.stdout.write(' + JSON.stringify(NODE22_RED + '\n') + '); process.exit(1);\n');
    const r = await rt.runScratchDbTest({ root: dir, testCmd: [process.execPath, join(dir, 'red.cjs')], migrationsDir: join(dir, 'migrations'), binary: SANDBOX, tmpRoot: tmp });
    assert.equal(r.status, 'failed', JSON.stringify({ status: r.status, why: r.why }));
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(tmp, { recursive: true, force: true }); }
});
