// Each edit is applied ALONE to a throw-away mirror of the package; test/steps-runner.test.mjs is run there and the
// NAMED test must be the one that goes red. The untouched mirror must be green first and last. An edit whose text is
// not found is a failure of this file, not a pass.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const OBS = 'steps-observe.mjs';
const RUN = 'steps-runner.mjs';

const SABOTAGES = [
  { id: 'D1', what: 'the exit code the signed read-back proved is ignored and read as 0 (the run\'s claim, not the measure)', red: 'STEPS-RUN-CLAIM',
    edits: [{ file: OBS, from: "const code = proven && Number.isInteger(calls[i].exitCode) && scratch !== 'could_not_run' ? calls[i].exitCode : null;", to: 'const code = 0;' }] },
  { id: 'D2', what: 'a command with no proven exit code is read as success', red: 'STEPS-RUN-OBSERVE',
    edits: [{ file: OBS, from: "scratch !== 'could_not_run' ? calls[i].exitCode : null;", to: "scratch !== 'could_not_run' ? calls[i].exitCode : 0;" }] },
  { id: 'D3', what: 'a run model that is not acp:* is accepted (a quiet switch to Sarvam or DeepSeek)', red: 'STEPS-RUN-NO-OTHER-MODEL',
    edits: [{ file: RUN, from: "if (!/^acp:[a-z0-9._-]+$/i.test(model)) { emit([NOT_ACP(model).trimEnd()]); return { stop:", to: "if (false) { emit([NOT_ACP(model).trimEnd()]); return { stop:" }, { file: 'steps.mjs', from: "if (!/^acp:/.test(runModelOf(c.deps))) return '  ' +", to: "if (false) return '  ' +" }] },
  { id: 'D4', what: 'a plan runs without you typing go', red: 'STEPS-RUN-GO',
    edits: [{ file: 'steps.mjs', from: '} else if (a.go) {', to: '} else if (true) {' }] },
  { id: 'D5', what: 'a plan that is not PLAN READY runs on go', red: 'STEPS-RUN-GO',
    edits: [{ file: 'steps.mjs', from: "if (!input.ready) return say(", to: 'if (false) return say(' }] },
  { id: 'D6', what: 'the steps run switch is ignored', red: 'STEPS-RUN-SWITCH',
    edits: [{ file: 'steps.mjs', from: "if (!stepsRunOn(c.deps)) return say(", to: 'if (false) return say(', count: 2 }] }, // go and goAnyTask (U12a)
  { id: 'D7', what: 'a refused call is not noticed (the step looks like it did nothing, not like it was refused)', red: 'STEPS-RUN-DENIED',
    edits: [{ file: RUN, from: "const refused = seen.find((x) => x.state === 'DENIED');", to: 'const refused = undefined;' }] },
  { id: 'D8', what: 'a harness fault is not reported: it goes on as a step that did nothing', red: 'STEPS-RUN-HARNESS-FAULT',
    edits: [{ file: RUN, from: "const bad = (error) => ({ events: [], denied: null, error, answer: null, calls: Number(", to: 'const bad = (error) => ({ events: [], denied: null, error: null, answer: null, calls: Number(' }] },
  { id: 'D9', what: 'the folder is never compared: no file change is observed', red: 'STEPS-RUN-HAPPY',
    edits: [{ file: RUN, from: 'const changed = diffSnapshots(before, now);', count: 2, to: 'const changed = [];' }, { file: RUN, from: 'const tail = diffSnapshots(before, after);', count: 2, to: 'const tail = [];' }] },
  { id: 'D10', what: 'the STOP file is not honoured', red: 'STEPS-RUN-RESUME',
    edits: [{ file: RUN, from: "(existsSync(stopFile) && readFileSync(stopFile, 'utf8').trim() !== '')", to: 'false' }] },
  { id: 'D11', what: 'resume forgets the saved ledger', red: 'STEPS-RUN-RESUME',
    edits: [{ file: RUN, from: 'if (resumeState) runner = steps.StepRunner.restore(ks, resumeState, host);', to: 'if (false) runner = steps.StepRunner.restore(ks, resumeState, host);' }] },
  { id: 'D12', what: 'the plan seal is not the hash of the plan', red: 'STEPS-RUN-SEAL',
    edits: [{ file: RUN, from: "const sha = createHash('sha256').update(json).digest('hex');", to: "const sha = '0'.repeat(64);" }] },
  { id: 'D13', what: 'the REPAIR block is not printed', red: 'STEPS-RUN-REPAIR',
    edits: [{ file: RUN, from: '...e.repair.map(', to: '...[].map(' }] },
  { id: 'D14', what: 'the cap on steps started is not passed to the runner', red: 'STEPS-RUN-CAP',
    edits: [{ file: RUN, from: '...(deps.stepsMaxStarts ? { maxStarts: deps.stepsMaxStarts } : {})', to: '...{}' }] },
  { id: 'D15', what: 'plan.json is not written', red: 'STEPS-RUN-HAPPY',
    edits: [{ file: RUN, from: "writeJson(join(dir, 'plan.json'), {", to: "((..._a) => {})(join(dir, 'plan.json'), {" }] },
  { id: 'D16', what: 'the per-step trace is not written', red: 'STEPS-RUN-HAPPY',
    edits: [{ file: RUN, from: 'const trace = (o) => { try {', to: 'const trace = (o) => { return; try {' }] },
  { id: 'D17', what: 'the diff is not scanned for secrets (the probe reads no file)', red: 'STEPS-RUN-LEAK',
    edits: [{ file: RUN, from: 'io: { readText: (p) => readTextBounded(folder, p) },', to: 'io: { readText: () => null },' }] },
  { id: 'D18', what: 'a question from the rules is answered yes for the person', red: 'STEPS-RUN-ASK',
    edits: [{ file: RUN, from: '(deps.stepAsk ?? (async () => false))(e)', count: 2, to: '(deps.stepAsk ?? (async () => true))(e)' }] },
  { id: 'D19', what: 'every step runs on the saved default model instead of the run model', red: 'STEPS-RUN-HAPPY',
    edits: [{ file: RUN, from: "{ model, front:", to: "{ model: null, front:" }] },
  { id: 'D20', what: 'the plan seal is never sent to be signed', red: 'STEPS-RUN-SEAL',
    edits: [{ file: RUN, from: "const r = await call({ tool: 'note.write',", to: "const r = { status: 200, body: { state: 'VERIFIED' } }; void ({ tool: 'note.write'," }] },
  { id: 'D21', what: 'the front door (one more model call per step) is switched back on for a brief made by code', red: 'STEPS-RUN-HAPPY',
    edits: [{ file: RUN, from: "front: (deps.env ?? process.env).SCARLOOP_STEPS_FRONT === 'on' ? undefined : 'off',", to: 'front: undefined,' }] },
  { id: 'D22', what: 'the budget of model calls is not passed to the runner', red: 'STEPS-RUN-CALLS',
    edits: [{ file: RUN, from: ', maxCalls: maxCallsOf(deps), ...(batch', to: ', ...(batch' }] },
  { id: 'D23', what: 'a command\'s last lines are not kept in the world events (the cause of a failure is invisible again)', red: 'STEPS-RUN-TAIL',
    edits: [{ file: OBS, from: '...(out ? { tail: out } : {})', to: '...{}' }] },
  { id: 'D24', what: 'the kept lines are not redacted (a secret-shaped value is stored and printed)', red: 'STEPS-RUN-TAIL',
    edits: [{ file: OBS, from: 'steps.commandTail(calls[i].tail + (', to: '(calls[i].tail + (' }] },
  { id: 'D25', what: 'output with no proven exit code is kept as if proven', red: 'STEPS-RUN-TAIL-UNPROVEN',
    edits: [{ file: OBS, from: "aligned && (code !== null || scratch !== null) && typeof", to: 'aligned && typeof' }] },
  { id: 'D26', what: 'git is not asked which changed files it ignores (only the small fixed list decides)', red: 'STEPS-RUN-ARTEFACT-IGNORED',
    edits: [{ file: OBS, from: 'const git = facts(folder, [', to: 'const git = { ignored: new Set(), tracked: new Set() }; void facts(folder, [' }] },
  { id: 'D27', what: 'a file git TRACKS can still be an artefact (the tracked override is dropped)', red: 'STEPS-RUN-ARTEFACT-IGNORED',
    edits: [{ file: OBS, from: 'tracked: git.tracked.has(path) }', to: 'tracked: false }' }] },
  { id: 'D28', what: 'every changed path is a source change again (an artefact counts as source)', red: 'STEPS-RUN-ARTEFACT',
    edits: [{ file: OBS, from: "role: steps.classifyPath(path, { ignored: git.ignored.has(path), tracked: git.tracked.has(path) })", to: "role: steps.classifyPath(path).replace('artefact', 'source')" }] },
  { id: 'D29', what: 'the failed command\'s last lines are not shown in the step block', red: 'STEPS-RUN-TAIL',
    edits: [{ file: RUN, from: 'if (failed.length) emit(', to: 'if (false) emit(' }] },
  { id: 'D30', what: 'the stop for a test that could not run is not shown as such (the heading is lost)', red: 'STEPS-RUN-COULD-NOT-RUN',
    edits: [{ file: RUN, from: "could_not_run: 'STOPPED: THE TEST COULD NOT RUN HERE'", to: "could_not_run_x: 'STOPPED'" }] },
  { id: 'D31', what: 'a test command that could not run is read as red again (an exit code alone is the evidence): the reasoner is rebuilt from a broken classifier', red: 'STEPS-RUN-COULD-NOT-RUN',
    edits: [{ file: 'steps-observe.mjs', from: "steps.commandTail(calls[i].tail + (typeof calls[i].summary === 'string' && calls[i].summary ? '\\n' + calls[i].summary : ''))", to: "steps.commandTail('# tests 1\\n# pass 0\\n# fail 1')" }] },
  { id: 'D32', what: 'the runner\'s summary lines are not carried (a long failure report hides the summary and the red is unreadable)', red: 'STEPS-RUN-SUMMARY',
    edits: [{ file: OBS, from: "(typeof calls[i].summary === 'string' && calls[i].summary ? '\\n' + calls[i].summary : '')", to: "''" }] },
];

function mirror() {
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
function runSuite(dir) {
  const env = { ...process.env, TMPDIR: tmpdir() };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--import', './test/temp-root.mjs', '--test', '--test-reporter=tap', 'test/steps-runner.test.mjs'], { cwd: dir, encoding: 'utf8', timeout: 300_000, env });
  const failed = [...String(r.stdout).matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1]);
  const passed = [...String(r.stdout).matchAll(/^ok \d+ - (.+)$/gm)].length;
  return { status: r.status, signal: r.signal ?? null, timedOut: r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGTERM', failed, passed, tail: String(r.stderr).slice(-300) + String(r.stdout).slice(-600) };
}

test('STEPS-RUN-SABOTAGE: each CLI guard of the runner, broken alone, turns its named test red; the untouched mirror is green before and after', { timeout: 1_800_000 }, () => {
  const out = [];
  const control = mirror();
  try {
    const c1 = runSuite(control);
    assert.deepEqual(c1.failed, [], 'untouched mirror, first: ' + c1.tail);
    assert.ok(c1.passed >= 14, 'the control really ran the tests (' + c1.passed + ') ' + c1.tail);
    for (const s of SABOTAGES) {
      const dir = mirror();
      try {
        for (const e of s.edits) {
          const file = join(dir, 'src', e.file);
          const text = readFileSync(file, 'utf8');
          // `count` (default 1): a guard that lives in both executors is broken in both.
          const want = e.count ?? 1;
          assert.equal(text.split(e.from).length - 1, want, s.id + ': the text to break occurs exactly ' + want + ' time(s) in ' + e.file);
          writeFileSync(file, text.split(e.from).join(e.to));
        }
        const r = runSuite(dir);
        // A harness fault is never scored as a survived guard: a mirror run that was killed, or that ran no test at
        // all, says it COULD NOT RUN, with why. Found 2026-11-26: on a loaded Mac, timed-out runs read as "D12
        // survived; red were:
        assert.ok(!r.timedOut && r.failed.length + r.passed > 0, s.id + ' could not run (the mirror suite ' + (r.timedOut ? 'timed out' : 'ran no test') + '): not a verdict on the guard. ' + r.tail);
        const named = r.failed.filter((n) => n.includes(s.red));
        out.push(`${s.id} ${named.length ? 'RED (caught)' : 'SURVIVED'}  ${s.what}  (${r.failed.length} red)`);
        assert.ok(named.length > 0, s.id + ' survived: ' + s.what + '; red were: ' + r.failed.join(' | '));
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
    const c2 = runSuite(control);
    assert.deepEqual(c2.failed, [], 'untouched mirror, last (restored)');
  } finally { rmSync(control, { recursive: true, force: true }); }
  assert.equal(out.length, SABOTAGES.length);
  console.log(out.join('\n'));
});
