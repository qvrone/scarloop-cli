// `/steps` in a REAL pseudo-terminal: the real `scarloop` binary, a real tty, keys sent as a person types them, and a fake
// `claude-agent-acp` on PATH as the owner's Claude (no real model). Skipped, saying so, where a pty cannot be opened.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { screen } from './screen.mjs';
import { makeAdapter } from './acp-model-helpers.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const strip = (t) => t.replace(/\u001b\][^\u0007]*\u0007/g, '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, '');

function fixtureRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'steps-pty-fx-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fx', scripts: { test: 'node --test' } }));
  writeFileSync(join(dir, 'sum.mjs'), 'export const add = (a, b) => a - b;\n');
  writeFileSync(join(dir, 'sum.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from './sum.mjs';\ntest('add', () => assert.equal(add(2, 3), 5));\n");
  return dir;
}

function drive(steps, { cwd, path }) {
  const home = mkdtempSync(join(tmpdir(), 'qv-pty-home-'));
  const file = join(home, 'steps.json');
  writeFileSync(file, JSON.stringify(steps));
  const r = spawnSync('python3', [join(here, 'fixtures', 'pty-drive.py'), cwd, home, file, '--', process.execPath, join(root, 'bin', 'scarloop.mjs')], { encoding: 'utf8', timeout: 90_000, env: { ...process.env, PATH: path + ':' + process.env.PATH } });
  if (r.error || r.status !== 0) return { skip: String(r.error?.message ?? r.stderr).slice(0, 200) };
  return { raw: Buffer.from(JSON.parse(r.stdout).raw, 'base64').toString('utf8'), home };
}

test('STEPS-PTY: in a real terminal, / lists /steps on the first screen; /steps <task> prints the plan card from the owner\'s Claude (fake), answers re-derive, why and what if work', (t) => {
  const facts = { v: 1, class: 'fix_bug', has: ['symptom'], lacks: [], wants: [] };
  const adapter = makeAdapter({ replies: [JSON.stringify(facts)] });
  const cwd = fixtureRepo();
  const first = drive([['wait', 0.1]], { cwd, path: adapter.dir });
  if (first.skip) { t.skip('no pseudo-terminal here: ' + first.skip); return; }
  // the menu
  const menu = drive([['wait', 4], ['send', '/'], ['wait', 0.6]], { cwd, path: adapter.dir });
  const rows = screen(menu.raw, { cols: 100, rows: 30 }).filter((l) => /^│ [●○] \/[a-z]/.test(l));
  assert.equal(rows.length, 8);
  assert.ok(rows.some((l) => /\/steps/.test(l)), '/steps is on the first screen of the menu: ' + rows.join(' | '));
  // the plan
  const plan = drive([['wait', 4], ['send', '/steps fix the failing test in this folder\r'], ['wait', 1], ['send', '\r'], ['wait', 12], ['send', 'no\r'], ['wait', 1.5], ['send', 'why bf.fix\r'], ['wait', 1], ['send', 'what if not test_cmd\r'], ['wait', 1], ['send', 'done\r'], ['wait', 0.8]], { cwd, path: adapter.dir });
  const text = strip(plan.raw);
  assert.match(text, /connect Claude Code to Scarloop\?/, 'asked before the one turn on Claude; Enter said yes');
  assert.match(text, /job: fix the failing test in this folder/);
  assert.match(text, /ASK  cause_unclear/);
  assert.match(text, /test command "npm test"/, 'the folder facts come from the folder');
  assert.match(text, /how this was worked out:/);
  assert.match(text, /you said no: cause_unclear/);
  assert.match(text, /1 bf\.red/);
  assert.match(text, /bf\.fix must come after bf\.locate/);
  assert.match(text, /what if: suppose you do not have test_cmd/);
  assert.equal(adapter.prompts().length, 1, 'one prompt to the owner\'s Claude for the whole conversation (the adapter\'s own log)');
});
