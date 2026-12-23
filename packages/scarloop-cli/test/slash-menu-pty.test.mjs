// slice, unit 1, in a REAL pseudo-terminal: the real `scarloop` binary, a real tty, keys sent as a person types them.
// Skipped (said so) where a pty cannot be opened (a sandbox) or python3 is missing: the fake-terminal tests in
// slash-menu.test.mjs cover the same keys everywhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { screen } from './screen.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

export function driveInPty(steps) {
  const dir = mkdtempSync(join(tmpdir(), 'qv-pty-'));
  writeFileSync(join(dir, 'steps.json'), JSON.stringify(steps));
  const r = spawnSync('python3', [join(here, 'fixtures', 'pty-drive.py'), root, dir, join(dir, 'steps.json'), '--', process.execPath, join(root, 'bin', 'scarloop.mjs')], { encoding: 'utf8', timeout: 60_000 });
  if (r.error || r.status !== 0) return { skip: String(r.error?.message ?? r.stderr).slice(0, 200) };
  return { raw: Buffer.from(JSON.parse(r.stdout).raw, 'base64').toString('utf8') };
}

test('SM-PTY: in a real terminal, / lists the commands, /mo filters to /model, Enter runs it, Esc closes the list', (t) => {
  const first = driveInPty([['wait', 0.1]]);
  if (first.skip) { t.skip('no pseudo-terminal here: ' + first.skip); return; }
  const frames = [];
  const grab = (raw) => screen(raw, { cols: 100, rows: 30 }).filter(Boolean);
  const run = (keys) => { const r = driveInPty([['wait', 4], ...keys]); assert.ok(r.raw, 'the terminal gave output'); return grab(r.raw); };
  const rowsOf = (v) => v.filter((l) => /^ {2}[› ] +\/[a-z]/.test(l) || /^ {4}\/[a-z]/.test(l));
  const slash = run([['send', '/'], ['wait', 0.5]]);
  frames.push(slash);
  assert.equal(rowsOf(slash).length, 8, 'a real terminal shows the list when / is typed');
  assert.match(rowsOf(slash)[0], /^ {2}› \/model/);
  const mo = run([['send', '/'], ['send', 'mo'], ['wait', 0.5]]);
  assert.deepEqual(rowsOf(mo).map((l) => /\/[a-z]+/.exec(l)[0]), ['/model']);
  const picked = run([['send', '/'], ['send', 'mo'], ['send', '\r'], ['wait', 1.5]]);
  assert.ok(picked.includes(' ▌ /model'), 'Enter ran /model');
  assert.equal(rowsOf(picked).length, 0, 'the menu is gone after the command ran');
  const closed = run([['send', '/'], ['send', 'mo'], ['send', '\u001b'], ['wait', 1.2]]);
  assert.equal(rowsOf(closed).length, 0, 'Esc closes the list');
  assert.ok(closed.includes('› /mo'), 'and keeps what was typed');
});
