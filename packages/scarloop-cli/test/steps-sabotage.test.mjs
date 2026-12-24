// "A guard is only real if it fails when you break the thing it guards": each edit below is applied ALONE to a
// throw-away mirror of the package (src copied and edited; test copied; dist and node_modules linked, read only),
// test/steps.test.mjs is run there, and the NAMED test must be the one that goes red. The untouched mirror must be
// green first and last.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const SABOTAGES = [
  { id: 'C1', what: 'the npm init placeholder script counts as a test command', red: 'STEPS-HOST: the test command',
    edit: { file: 'steps-host.mjs', from: "if (t && !NPM_STUB.test(t))", to: 'if (t)' } },
  { id: 'C2', what: '--yes / --no answers are parsed but never applied', red: 'STEPS-CMD-2',
    edit: { file: 'steps.mjs', from: 'for (const [list, v] of [[yes, true], [no, false]]) for (const key of list) await session.answer(key, v);', to: '' } },
  { id: 'C3', what: 'the model turn is asked of the saved default model instead of acp:claude (a quiet switch to Sarvam)', red: 'STEPS-NO-OTHER-MODEL',
    edit: { file: 'steps.mjs', from: "model: 'acp:claude', env:", to: 'model: null, env:' } },
  { id: 'C4', what: 'the usage note names the wrong provider', red: 'STEPS-REAL-ACP:',
    edit: { file: 'steps.mjs', from: "provider: 'acp:claude', model:", to: "provider: 'sarvam', model:" } },
  { id: 'C5', what: 'any line you type while a plan is open is swallowed as its follow-up (a normal task is lost)', red: 'STEPS-REPL',
    edit: { file: 'steps.mjs', from: "  recognises(raw) {\n    const low", to: "  recognises(raw) {\n    return true;\n    const low" } },
  { id: 'C6', what: 'the steps switch is ignored (off does not refuse)', red: 'STEPS-SWITCH',
    edit: { file: 'steps.mjs', from: "if (!stepsOn(deps)) return fail(EXIT.USAGE, STEPS_OFF);", to: '' } },
  { id: 'C7', what: 'the trace file is never opened for a job', red: 'STEPS-CMD-1',
    edit: { file: 'steps.mjs', from: "if (model.path !== 'project') traceJob = new steps.ProcFileSink(tracePath); else", to: "if (model.path !== 'project') traceJob = null; else" } }, // A step session traces like a job
  { id: 'C8', what: 'prose around the JSON object is no longer tolerated (the first {...} span)', red: 'STEPS-JSON',
    edit: { file: 'steps-writer.mjs', from: 'if (a >= 0 && b > a) {', to: 'if (false) {' } },
  { id: 'C9', what: 'a refused reply does not stop the plan (the AI\'s facts are used anyway)', red: 'STEPS-CMD-6',
    edit: { file: 'steps.mjs', from: "if (got.route === 'invalid') return { ok: false, code: 'refused'", to: "if (false) return { ok: false, code: 'refused'" } }, // routeTask's INVALID
  { id: 'C10', what: '/steps is missing from the first screen of the / menu', red: 'STEPS-MENU',
    edit: { file: 'repl.mjs', from: "export const MENU_FIRST = ['/model', '/acp', '/effort', '/status', '/steps', '/details',", to: "export const MENU_FIRST = ['/model', '/acp', '/effort', '/status', '/details'," } },
];

function mirror() {
  // A sibling of the package (packages/steps-sab-*), so the suite's relative paths to libs/ and docs/ still resolve; removed in `finally`.
  const dir = mkdtempSync(join(root, '..', 'steps-sab-'));
  cpSync(join(root, 'src'), join(dir, 'src'), { recursive: true });
  cpSync(join(root, 'test'), join(dir, 'test'), { recursive: true });
  cpSync(join(root, 'package.json'), join(dir, 'package.json'));
  mkdirSync(join(dir, 'bin'), { recursive: true });
  cpSync(join(root, 'bin'), join(dir, 'bin'), { recursive: true });
  symlinkSync(join(root, 'dist'), join(dir, 'dist'), 'dir');
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir');
  return dir;
}
function runSteps(dir) {
  // A nested `node --test` refuses to run inside a test (NODE_TEST_CONTEXT is inherited); the mirror's run is its own process.
  const env = { ...process.env, TMPDIR: tmpdir() };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--import', './test/temp-root.mjs', '--test', '--test-reporter=tap', 'test/steps.test.mjs'], { cwd: dir, encoding: 'utf8', timeout: 240_000, env } );
  const failed = [...String(r.stdout).matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1]);
  const passed = [...String(r.stdout).matchAll(/^ok \d+ - (.+)$/gm)].length;
  return { status: r.status, failed, passed, tail: String(r.stderr).slice(-300) + String(r.stdout).slice(-600) };
}

test('STEPS-SABOTAGE: each CLI guard, broken alone, turns its named test red; the untouched mirror is green before and after', { timeout: 900_000 }, () => {
  const out = [];
  const control = mirror();
  try {
    const c1 = runSteps(control);
    assert.deepEqual(c1.failed, [], 'untouched mirror, first: ' + c1.tail);
    assert.ok(c1.passed >= 15, 'the control really ran the tests (' + c1.passed + ') ' + c1.tail);
    for (const s of SABOTAGES) {
      const dir = mirror();
      try {
        const file = join(dir, 'src', s.edit.file);
        const text = readFileSync(file, 'utf8');
        assert.equal(text.split(s.edit.from).length - 1, 1, s.id + ': the text to break occurs exactly once in ' + s.edit.file);
        writeFileSync(file, text.replace(s.edit.from, () => s.edit.to));
        const r = runSteps(dir);
        const named = r.failed.filter((n) => n.includes(s.red));
        out.push(`${s.id} ${named.length ? 'RED (caught)' : 'SURVIVED'}  ${s.what}  (${r.failed.length} red)`);
        assert.ok(named.length > 0, s.id + ' survived: ' + s.what + '; red were: ' + r.failed.join(' | '));
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
    const c2 = runSteps(control);
    assert.deepEqual(c2.failed, [], 'untouched mirror, last (restored)');
  } finally { rmSync(control, { recursive: true, force: true }); }
  assert.equal(out.length, SABOTAGES.length);
  console.log(out.join('\n'));
});
