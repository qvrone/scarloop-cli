// Tests for the `/steps` none hook, trial loading, refused trial skipping, and trial card line in src/steps.mjs.
// Uses fake formalizer bundle and fake ports only (no real model, no spawn, no network).
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { main } from '../src/cli.mjs';
import { NO_PROCEDURE_OFFER, TRIAL_CARD_LINE, openSteps, replSteps } from '../src/steps.mjs';
import { startRepl } from '../src/repl.mjs';
import { styler } from '../src/ui.mjs';
import { makeDeps, tempHome } from './helpers.mjs';
import { makeFakeBundle, makeFakePorts } from './procedure-fakes.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function jsRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'proc-steps-fx-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fx', scripts: { test: 'node --test' } }));
  writeFileSync(join(dir, 'index.mjs'), 'export const x = 1;\n');
  return dir;
}

const fakeWriter = (...replies) => {
  let i = 0;
  return {
    calls: 0,
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    async write() {
      this.calls += 1;
      const r = replies[Math.min(i, replies.length - 1)];
      i += 1;
      return r;
    },
  };
};

const NO_CLASS_JOB = { v: 1, class: null, has: [], lacks: [], wants: [] };
const BUG_JOB = { v: 1, class: 'fix_bug', has: ['symptom'], lacks: ['cause_unclear'], wants: [] };
const ML_PROJ = { v: 1, project: 'ticket router', kinds: ['ml-model'], has: [], lacks: [] };

test('STEPS-ASK-EVERY-TIME: when /steps hits NO PROCEDURE repeatedly, it shows the exact offer sentence EVERY time', async () => {
  const home = tempHome();
  const cwd = jsRepo();
  const bundle = await makeFakeBundle({ id: 'ship_release', cls: 'ship_release' });
  const deps = {
    ...makeDeps({ home, cwd }),
    loadSteps: async () => bundle,
    stepsWriter: async () => fakeWriter(NO_CLASS_JOB),
    formalizerPorts: async () => makeFakePorts(),
  };

  const repl = replSteps(deps);
  const first = await repl.open('ship a release: bump version, write notes', styler(false));
  assert.equal(first.ok, true);
  assert.ok(first.lines.some((l) => l.includes(NO_PROCEDURE_OFFER)), 'first NO PROCEDURE shows the offer');
  await first.run.handle('no');

  const second = await repl.open('ship a release: bump version, write notes', styler(false));
  assert.equal(second.ok, true);
  assert.ok(second.lines.some((l) => l.includes(NO_PROCEDURE_OFFER)), 'second NO PROCEDURE STILL shows the offer');
  assert.equal(bundle.calls.draft.length, 0, 'nothing drafted when answered no');
});

test('STEPS-NO-RUNS-NOTHING: answering no to the offer runs nothing, calls no formalizer, and writes nothing', async () => {
  const home = tempHome();
  const cwd = jsRepo();
  const bundle = await makeFakeBundle({ id: 'ship_release', cls: 'ship_release' });
  let portsCalled = 0;
  const deps = {
    ...makeDeps({ home, cwd }),
    loadSteps: async () => bundle,
    stepsWriter: async () => fakeWriter(NO_CLASS_JOB),
    formalizerPorts: async () => { portsCalled += 1; return makeFakePorts(); },
  };

  const r = await openSteps(deps, { words: 'when I ship a release: bump version, write notes', folder: cwd, s: styler(false) });
  assert.equal(r.ok, true);
  assert.equal(r.run.isNoProcedure, true);
  assert.equal(r.run.recognises('no'), true);
  const h = await r.run.handle('no');
  assert.equal(h.done, true);
  assert.equal(portsCalled, 0, 'formalizerPorts was never called');
  assert.equal(bundle.calls.draft.length, 0, 'draftProcedure was never called');
  assert.equal(existsSync(join(home, 'data', 'procedures')), false, 'nothing was written under data/procedures');
});

test('STEPS-YES-DRAFT-CONFIRM-AND-REUSE: yes drafts with words and hint, code confirms, and later steps of that class uses the trial with the trial card line', async () => {
  const home = tempHome();
  const cwd = jsRepo();
  const bundle = await makeFakeBundle({ id: 'ship_release', cls: 'ship_release' });
  const deps = {
    ...makeDeps({ home, cwd }),
    loadSteps: async () => bundle,
    stepsWriter: async () => fakeWriter(NO_CLASS_JOB),
    formalizerPorts: async () => makeFakePorts(),
  };

  const r = await openSteps(deps, { words: 'when I ship a release: bump version, write notes', folder: cwd, s: styler(false) });
  assert.equal(r.ok, true);
  assert.equal(r.run.recognises('yes'), true);
  const h1 = await r.run.handle('yes');
  assert.equal(h1.done, false, 'waiting for confirm code on next line');
  assert.equal(bundle.calls.draft.length, 1);
  assert.equal(bundle.calls.draft[0].args.words, 'when I ship a release: bump version, write notes');
  assert.equal(bundle.calls.draft[0].args.sourceKind, 'person_words');
  assert.ok(bundle.calls.draft[0].args.hint && 'taskClass' in bundle.calls.draft[0].args.hint, 'hint passed');

  const screenText = h1.lines.join('\n');
  const m = /type code: ([0-9a-f]{4})/.exec(screenText);
  assert.ok(m, 'confirm screen with code printed: ' + screenText);
  assert.equal(r.run.awaitingCode, true);

  // Type the code on the next line
  const h2 = await r.run.handle(m[1]);
  assert.equal(h2.done, true);
  assert.match(h2.lines.join('\n'), /kept as a trial procedure for you: ship_release/);
  assert.equal(existsSync(join(home, 'data', 'procedures', 'user', 'ship_release.json')), true);

  // Later steps of that class picks the confirmed trial procedure and prints the trial card line
  const r2 = await openSteps(deps, {
    factsJson: JSON.stringify({ v: 1, class: 'ship_release', has: [], lacks: [], wants: [] }),
    folder: cwd,
    s: styler(false),
  });
  assert.equal(r2.ok, true, r2.message);
  assert.equal(r2.run.isNoProcedure, false);
  const card = r2.run.introLines().join('\n');
  assert.match(card, /PLAN READY/);
  assert.match(card, /u_ship_release\.bump/);
  assert.ok(card.includes(TRIAL_CARD_LINE), 'card carries the exact trial line: ' + card);
  assert.equal(card.includes(NO_PROCEDURE_OFFER), false, 'no offer when trial procedure matched');
});

test('STEPS-YES-DECLINE-CODE: empty line, wrong code, or done after screen declines and keeps nothing', async () => {
  const home = tempHome();
  const cwd = jsRepo();
  const bundle = await makeFakeBundle({ id: 'ship_release', cls: 'ship_release' });
  const deps = {
    ...makeDeps({ home, cwd }),
    loadSteps: async () => bundle,
    stepsWriter: async () => fakeWriter(NO_CLASS_JOB),
    formalizerPorts: async () => makeFakePorts(),
  };

  for (const reply of ['', 'zzzz', 'done']) {
    const r = await openSteps(deps, { words: 'when I ship a release: bump version, write notes', folder: cwd, s: styler(false) });
    await r.run.handle('yes');
    const h = await r.run.handle(reply);
    assert.equal(h.done, true);
    assert.match(h.lines.join('\n'), /nothing was kept/);
    assert.equal(existsSync(join(home, 'data', 'procedures', 'user', 'ship_release.json')), false);
  }
});

test('STEPS-NO-HOOK-ON-HIT: offer appears ONLY for NO PROCEDURE, never for PLAN READY, NEEDS INPUT, or project plans', async () => {
  const home = tempHome();
  const cwd = jsRepo();
  const bundle = await makeFakeBundle();

  // PLAN READY (bugfix)
  const r1 = await openSteps({ ...makeDeps({ home, cwd }), loadSteps: async () => bundle, stepsWriter: async () => fakeWriter(BUG_JOB) }, { words: 'fix the failing test', folder: cwd, s: styler(false) });
  assert.equal(r1.ok, true);
  assert.equal(r1.run.isNoProcedure, false);
  assert.equal(r1.run.introLines().join('\n').includes(NO_PROCEDURE_OFFER), false, 'no offer on PLAN READY');

  // NEEDS INPUT (bugfix with unknown cause_unclear)
  const r2 = await openSteps({ ...makeDeps({ home, cwd }), loadSteps: async () => bundle, stepsWriter: async () => fakeWriter({ v: 1, class: 'fix_bug', has: ['symptom'], lacks: [], wants: [] }) }, { words: 'fix the failing test', folder: cwd, s: styler(false) });
  assert.equal(r2.ok, true);
  assert.equal(r2.run.isNoProcedure, false);
  assert.equal(r2.run.introLines().join('\n').includes(NO_PROCEDURE_OFFER), false, 'no offer on NEEDS INPUT');

  // Project plan (ML)
  const r3 = await openSteps({ ...makeDeps({ home, cwd }), loadSteps: async () => bundle, stepsWriter: async () => fakeWriter(ML_PROJ) }, { words: 'build a ticket classifier', folder: cwd, s: styler(false) });
  assert.equal(r3.ok, true);
  assert.equal(r3.run.isNoProcedure, false);
  assert.equal(r3.run.introLines().join('\n').includes(NO_PROCEDURE_OFFER), false, 'no offer on project plan');
});

test('STEPS-NON-TTY-OFFER: scarloop steps without a terminal on NO PROCEDURE prints the offer sentence and the procedure draft command', async () => {
  const home = tempHome();
  const cwd = jsRepo();
  const bundle = await makeFakeBundle();
  const deps = {
    ...makeDeps({ home, cwd }),
    pretty: null,
    loadSteps: async () => bundle,
    stepsWriter: async () => fakeWriter(NO_CLASS_JOB),
  };
  const r = await main(['steps', 'ship a new release with notes'], deps);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.includes(NO_PROCEDURE_OFFER), 'stdout carries the offer sentence');
  assert.match(r.stdout, /scarloop procedure draft "ship a new release with notes"/);
});

test('STEPS-REFUSED-TRIAL-SKIPPED: a refused trial file prints one plain line and is skipped without crashing steps', async () => {
  const home = tempHome();
  const cwd = jsRepo();
  const userDir = join(home, 'data', 'procedures', 'user');
  mkdirSync(userDir, { recursive: true });
  // Write a tampered trial file (no valid mac / tampered flag)
  writeFileSync(join(userDir, 'bad_proc.json'), JSON.stringify({ v: 1, id: 'bad_proc', class: 'bad_class', tampered: true }));

  const bundle = await makeFakeBundle();
  const deps = {
    ...makeDeps({ home, cwd }),
    pretty: null,
    loadSteps: async () => bundle,
    stepsWriter: async () => fakeWriter(BUG_JOB),
  };
  const r = await main(['steps', 'fix the failing test'], deps);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /skipped trial procedure bad_proc:.*signature did not match/);
  assert.match(r.stdout, /PLAN READY/, 'normal plan still runs after skipping refused trial');
});

test('STEPS-REFUSED-EXCHANGES: when /steps NO PROCEDURE -> yes ends refused or unavailable, it prints the saved-answers path and exchanges.jsonl holds the F and typer exchanges', async () => {
  const home = tempHome();
  const cwd = jsRepo();
  const exchangesFile = join(home, 'data', 'procedures', 'exchanges.jsonl');
  const refBundle = await makeFakeBundle({
    onDraft: async (_args, ports) => {
      await ports.f.call({ system: 'F-SYS', user: 'draft release', maxTokens: 512 });
      await ports.typer.call({ system: 'TYPER-SYS', user: 'type example', maxTokens: 256 });
      return {
        status: 'refused',
        reasons: [{ rule: 'bt.dep_missing', stage: 'S8', text: 'tag step is missing a dependency on tests' }],
        stats: { fTurns: 1, r1Turns: 0, r2Turns: 0, typerTurns: 1, repairs: 0, stagesRun: ['S0', 'S1'], ms: 5 },
      };
    },
  });
  let made = 0;
  const deps = {
    ...makeDeps({ home, cwd }),
    loadSteps: async () => refBundle,
    stepsWriter: async () => fakeWriter(NO_CLASS_JOB),
    makeAcpProvider: async () => {
      const idx = made++;
      return {
        name: 'acp',
        acp: { stats: () => ({ sessions: 1 }) },
        chat: async () => ({
          content: idx === 0 ? '{"v":1,"draft":"steps-f"}' : '{"v":1,"class":"ship_release","has":[],"lacks":[],"wants":[]}',
          model: 'claude-sonnet',
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10, estimated: true },
        }),
      };
    },
    fetch: async (url) => new Response('ok', { status: url.endsWith('/health') ? 200 : 404 }),
  };

  const r = await openSteps(deps, { words: 'when I ship a release: bump version, tag', folder: cwd, s: styler(false) });
  assert.equal(r.ok, true);
  const h = await r.run.handle('yes');
  assert.equal(h.done, true);
  const text = h.lines.join('\n');
  assert.match(text, /draft refused:/);
  assert.match(text, /tag step is missing a dependency on tests/);
  assert.match(text, /no procedure was kept \(nothing was admitted\)/);
  assert.ok(text.includes("the model's raw answers were saved for you to read: " + exchangesFile), text);
  assert.equal(existsSync(exchangesFile), true, 'exchanges.jsonl exists after refused /steps draft');

  const rows = readFileSync(exchangesFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].purpose, 'formalizer');
  assert.equal(rows[0].reply, '{"v":1,"draft":"steps-f"}');
  assert.equal(rows[1].purpose, 'typer');
  assert.equal(rows[1].reply, '{"v":1,"class":"ship_release","has":[],"lacks":[],"wants":[]}');

  // Unavailable draft prints the same wording and path
  const unavailBundle = await makeFakeBundle({ mode: 'unavailable', unavailableWhy: 'local model is unreachable' });
  const r2 = await openSteps(
    { ...makeDeps({ home, cwd }), loadSteps: async () => unavailBundle, stepsWriter: async () => fakeWriter(NO_CLASS_JOB), formalizerPorts: async () => makeFakePorts() },
    { words: 'when I ship a release: bump version, tag', folder: cwd, s: styler(false) },
  );
  assert.equal(r2.ok, true);
  const h2 = await r2.run.handle('yes');
  assert.equal(h2.done, true);
  const text2 = h2.lines.join('\n');
  assert.match(text2, /local model is unreachable/);
  assert.match(text2, /no procedure was kept \(nothing was admitted\)/);
  assert.ok(text2.includes("the model's raw answers were saved for you to read: " + exchangesFile), text2);
});

test('STEPS-REPL-NONE-FLOW: in startRepl, /steps hitting NO PROCEDURE -> yes -> code confirms trial; empty line declines', async () => {
  const home = tempHome();
  const cwd = jsRepo();
  const bundle = await makeFakeBundle({ id: 'ship_release', cls: 'ship_release' });
  const deps = {
    ...makeDeps({ home, cwd }),
    loadSteps: async () => bundle,
    stepsWriter: async () => fakeWriter(NO_CLASS_JOB),
    formalizerPorts: async () => makeFakePorts(),
  };

  const input = new PassThrough();
  const output = new PassThrough();
  let raw = '';
  output.on('data', (c) => { raw += c.toString('utf8'); });
  const done = startRepl({
    input, output, mode: { color: false },
    info: { version: '0.2.0', workspace: 'ws', model: 'm', project: cwd },
    steps: replSteps(deps),
    runTask: async () => ({ status: 200, body: { runId: 'r', state: 'NO_EFFECTS', writable: true, answer: 'ok', error: null, runOutcome: null, readCheck: null, toolCalls: [], usage: { totalTokens: 1 }, budget: { maxTokens: 10 } } }),
    audit: async () => ({ stdout: '' }),
  });

  try {
    input.write('/steps when I ship a release: bump version, write notes\n');
    await wait(250);
    assert.ok(raw.includes(NO_PROCEDURE_OFFER), 'offer printed in REPL: ' + raw);
    input.write('yes\n');
    await wait(250);
    const m = /type code: ([0-9a-f]{4})/.exec(raw);
    assert.ok(m, 'screen with code printed in REPL: ' + raw);
    input.write(m[1] + '\n');
    await wait(200);
    assert.match(raw, /kept as a trial procedure for you: ship_release/);
    assert.equal(existsSync(join(home, 'data', 'procedures', 'user', 'ship_release.json')), true);
  } finally {
    input.end();
    await done;
  }
});
