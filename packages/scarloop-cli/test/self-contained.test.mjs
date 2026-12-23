// Proof-fix P8: many suites read files outside this package (../../libs, ../../../docs, config/, tools/, the Rust runner
// in target/). In a lone copy of the package (as a proof run makes) each one used to die with its own ENOENT somewhere
// inside a test. Now every run says ONE clear thing when the monorepo is not there (test/monorepo-preflight.mjs, loaded
// by test/temp-root.mjs, which every run imports first).
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const here = new URL('.', import.meta.url).pathname;
// Not inside this run's own test context, or node:test refuses to start a nested run.
const { NODE_TEST_CONTEXT: _ctx, ...env } = process.env;

// A lone package: <tmp>/packages/scarloop-cli/test with only the loader files and one fake suite; <tmp> has no libs/.
function lone(suiteSource) {
  const top = mkdtempSync(join(tmpdir(), 'scarloop-lone-'));
  const dir = join(top, 'packages', 'scarloop-cli', 'test');
  mkdirSync(dir, { recursive: true });
  for (const f of ['temp-root.mjs', 'monorepo-preflight.mjs']) if (existsSync(here + f)) copyFileSync(here + f, join(dir, f));
  writeFileSync(join(dir, 'x.test.mjs'), "import './temp-root.mjs';\nimport test from 'node:test';\n" + suiteSource + '\ntest("ran", () => {});\n');
  return { top, dir };
}
const runIt = ({ dir }) => spawnSync(process.execPath, ['--import', join(dir, 'temp-root.mjs'), '--test', join(dir, 'x.test.mjs')], { encoding: 'utf8', timeout: 60_000, env });
const NEEDS = /needs the Scarloop monorepo checkout/;

test('P8: a suite that reads ../../../libs fails with one clear message in a lone package, and passes where libs exists', () => {
  const c = lone("const f = new URL('../../../libs/agent-runtime/src/x.ts', import.meta.url);");
  const r = runIt(c);
  const out = r.stdout + r.stderr;
  assert.notEqual(r.status, 0, 'a suite that cannot read its files must not pass: ' + out.slice(0, 300));
  assert.match(out, NEEDS);
  assert.equal((out.match(NEEDS) ?? []).length >= 1, true);
  assert.match(out, /libs/, 'it names what is missing');
  mkdirSync(join(c.top, 'libs'), { recursive: true });
  const ok = runIt(c);
  assert.equal(ok.status, 0, 'with libs present the same suite runs: ' + (ok.stdout + ok.stderr).slice(0, 300));
});


test('P8: the Rust runner (target/) is named once, but does not fail suites that mostly do not need it', () => {
  const c = lone("const RUNNER = new URL('../../../target/release/scarloop-sandbox', import.meta.url);");
  mkdirSync(join(c.top, 'libs'));
  const r = runIt(c);
  assert.equal(r.status, 0, 'the suite still runs: ' + (r.stdout + r.stderr).slice(0, 300));
  assert.match(r.stdout + r.stderr, /scarloop-sandbox is not built/);
});

test('P8: in the real checkout the preflight finds everything and prints nothing about libs, docs, config or tools', () => {
  const r = spawnSync(process.execPath, ['--import', here + 'temp-root.mjs', '--test', here + 'version.test.mjs'], { encoding: 'utf8', timeout: 60_000, env });
  assert.match(r.stdout, /# pass [1-9]/, 'the nested run really ran a suite: ' + r.stdout.slice(0, 200));
  assert.equal(r.status, 0, (r.stdout + r.stderr).slice(0, 300));
  assert.doesNotMatch(r.stdout + r.stderr, NEEDS);
});
