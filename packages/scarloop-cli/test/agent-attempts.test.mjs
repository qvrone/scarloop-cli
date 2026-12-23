// t.router.escalate and t.router.cap (design draft 10, 3.10.1 (e) "The check, the outcome, and going one size up",
// "Going up, and the bound", review minor N3). The router's runTask over the attempt-outcome table, with the real
// acpRunOnce over a SCRIPTED fake harness (test/fake-acp-run.mjs), a scripted check and a scripted git status. No
// network, no real agent, no model; the clock is fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ACP_AGENTS } from '../src/acp-client.mjs';
import { runTask, ownModelRefusedText } from '../src/agent-route.mjs';
import { writeTask } from '../src/agent-ledger.mjs';
import { LIST, ledgerLinesOf, routerDeps, tempDirs } from './fake-acp-run.mjs';

const TASK = 'fix the typo in README.md';
const CHECK = 'node scripts/check-readme.mjs';
const FAMILIES = LIST.families.length;
const MAX_STARTS = 3 + 2 * FAMILIES + 1;
const JUDGED = ['not_finished', 'check_failed', 'unclear', 'unchecked', 'passed'];

const FAIL = { exitCode: 1, tail: 'README.md: line 2 still says Teh' };
const PASS = { exitCode: 0, tail: 'README.md ok' };

/** Every run request names an ACP_AGENTS key and a model, and no prompt carries the check command. */
function assertRunRequests(fake) {
  for (const r of fake.requests) {
    assert.ok(Object.hasOwn(ACP_AGENTS, r.body.agent), 'an ACP_AGENTS key: ' + r.body.agent);
    assert.equal(typeof r.body.model, 'string', 'every run names a --model');
    assert.ok(r.body.model.length > 0);
    assert.ok(!String(r.body.prompt).includes(CHECK), 'the agent is never asked to run the check');
  }
}

/** The bound of every task: at most 3 + 2 x families + 1 starts, at most 3 judged, limit_starts within 2 x families. */
function assertBound(res) {
  assert.ok(res.starts <= MAX_STARTS, 'starts ' + res.starts);
  assert.ok(res.judged <= 3, 'judged ' + res.judged);
  assert.ok(res.limit_starts <= 2 * FAMILIES, 'limit_starts ' + res.limit_starts);
  assert.equal(res.limit_starts, 0, 'no limit patterns in R1c-2');
}

async function go(opts = {}, input = {}) {
  const r = routerDeps(opts);
  const res = await runTask({ task: TASK, assignee: 'priya', folder: r.folder, size: 'small', mode: 'auto', ...input }, r.deps);
  assertRunRequests(r.fake);
  assertBound(res);
  return { ...r, res, text: res.lines.join('\n') };
}

// ---------------------------------------------------------------- t.router.escalate

test('t.router.escalate: check_failed at small gives medium, then large, each told the earlier attempts; at large it stops with the task file and every restore point', async () => {
  const { res, plans, check, fake, text, folder } = await go({ attempts: [{}, {}, {}], checks: [FAIL, FAIL, FAIL, FAIL] }, { check: CHECK });
  assert.deepEqual(plans.map((p) => p.size), ['small', 'medium', 'large']);
  assert.deepEqual(plans.map((p) => p.agent), ['antigravity', 'claude', 'claude']);
  assert.deepEqual(plans.map((p) => p.model), ['gem-low', 'cl-mid', 'cl-big']);
  assert.equal(plans[0].packet ?? null, null, 'attempt 1 has no packet');
  assert.equal(plans[1].packet.attempts.length, 1, 'attempt 2 is told attempt 1');
  assert.equal(plans[2].packet.attempts.length, 2, 'attempt 3 is told attempts 1 and 2');
  assert.equal(fake.requests.length, 3);
  assert.equal(check.calls.length, 4, 'once before attempt 1, once after each attempt');
  assert.ok(check.calls.every((c) => c.cmd === CHECK && c.folder === folder), 'the host runs the person\'s check in the run folder');
  assert.equal(res.status, 'stopped');
  assert.equal(res.outcome, 'check_failed');
  assert.equal(res.precheck, 'failed');
  assert.equal(res.starts, 3);
  assert.equal(res.judged, 3);
  assert.match(text, /stopped: the check still fails at large/);
  assert.ok(typeof res.taskPath === 'string' && text.includes(res.taskPath), 'the task file path is printed: ' + text);
  for (const rp of ['r-1', 'r-2', 'r-3']) assert.ok(text.includes(rp), 'restore point ' + rp + ' is printed');
  assert.match(text, /scarloop undo/);
});

test('t.router.escalate: not_finished at small gives medium, then large; at large it stops with the task file', async () => {
  const nf = { stopReason: 'max_tokens' };
  const { res, plans, check, text } = await go({ attempts: [nf, nf, nf] });
  assert.deepEqual(plans.map((p) => p.size), ['small', 'medium', 'large']);
  assert.equal(plans[1].packet.attempts.length, 1);
  assert.equal(plans[2].packet.attempts.length, 2);
  assert.equal(check.calls.length, 0, 'no --check, no check run');
  assert.equal(res.status, 'stopped');
  assert.equal(res.outcome, 'not_finished');
  assert.equal(res.judged, 3);
  assert.ok(text.includes(res.taskPath));
});

test('t.router.escalate: passed stops at once, ledger checked true', async () => {
  const { res, plans, check, home } = await go({ attempts: [{}], checks: [FAIL, PASS] }, { check: CHECK });
  assert.equal(plans.length, 1);
  assert.equal(check.calls.length, 2);
  assert.equal(res.status, 'passed');
  assert.equal(res.outcome, 'passed');
  assert.equal(res.precheck, 'failed');
  assert.equal(res.attempts.at(-1).checked, true);
  assert.equal(res.judged, 1);
  assert.equal(res.starts, 1);
  const lines = ledgerLinesOf(home, res.taskId);
  assert.equal(lines.length, 1, 'one ledger line for the one start');
  assert.equal(lines[0].outcome, 'passed');
  assert.equal(lines[0].checked, true);
});

test('t.router.escalate: the host runs the check, never the agent (spy)', async () => {
  const { plans, check, fake, folder } = await go({ attempts: [{}, {}], checks: [FAIL, FAIL, PASS] }, { check: CHECK });
  assert.equal(plans.length, 2);
  assert.equal(check.calls.length, 3);
  for (const c of check.calls) { assert.equal(c.cmd, CHECK); assert.equal(c.folder, folder); }
  for (const p of plans) assert.ok(!String(p.prompt).includes(CHECK), 'no plan prompt carries the check');
  for (const r of fake.requests) assert.ok(!JSON.stringify(r.body).includes(CHECK), 'no request body carries the check');
});

test('t.router.escalate: cancelled, no_harness, refused, unclear and unchecked stop without a size change', async () => {
  const cases = [
    ['cancelled', [{ interrupt: true }], 'cancelled', null],
    ['not running', [{ status: 0 }], 'no_harness', /run scarloop start/],
    ['sign-in stale', [{ status: 409, code: 'SIGNIN_STALE', error: 'the sign-in is stale', started: false }], 'no_harness', /sign in again/],
    ['session refused', [{ status: 502, code: 'SESSION_REFUSED', error: 'no session today', started: false }], 'refused', /SESSION_REFUSED/],
    ['own model confirmed', [{ model: 'deepseek-v4-flash' }], 'refused', null],
    ['unclear', [{ restorePoint: null, writes: 0, unasked: [] }], 'unclear', null],
    ['unchecked', [{}], 'unchecked', null],
  ];
  for (const [name, attempts, outcome, says] of cases) {
    const { res, plans, text } = await go({ attempts });
    assert.equal(plans.length, 1, name + ': one attempt only');
    assert.equal(plans[0].size, 'small', name);
    assert.equal(res.status, 'stopped', name);
    assert.equal(res.outcome, outcome, name + ': ' + text);
    if (says) assert.match(text, says, name);
    if (name === 'own model confirmed') assert.ok(text.includes(ownModelRefusedText('deepseek-v4-flash')), text);
  }
});

test('t.router.escalate: an end_turn run with nothing changed and no --check prints "finished, nothing changed, not checked", never passed', async () => {
  const { res, text, check } = await go({ attempts: [{ restorePoint: null, writes: 0, unasked: [] }] });
  assert.equal(check.calls.length, 0);
  assert.equal(res.outcome, 'unclear');
  assert.equal(res.status, 'stopped');
  assert.notEqual(res.status, 'passed');
  assert.equal(res.judged, 1, 'unclear is judged, never a pass');
  assert.ok(text.includes('finished, nothing changed, not checked'), text);
  assert.doesNotMatch(text, /\bpassed\b/);
});

test('t.router.escalate: restorePoint null with writes 1, a non-empty unasked list, or a changed git status are unchecked, not unclear', async () => {
  const cases = [
    ['writes 1', { attempts: [{ restorePoint: null, writes: 1, unasked: [] }] }],
    ['unasked', { attempts: [{ restorePoint: null, writes: 0, unasked: [{ tool: 'fs/write_text_file', path: 'README.md' }] }] }],
    ['git changed', { attempts: [{ restorePoint: null, writes: 0, unasked: [] }], gitOutputs: ['', ' M README.md\n'] }],
  ];
  for (const [name, opts] of cases) {
    const { res, text } = await go(opts);
    assert.equal(res.outcome, 'unchecked', name + ': ' + text);
    assert.ok(text.includes('finished, not checked: no --check given'), name + ': ' + text);
    assert.ok(!text.includes('finished, nothing changed, not checked'), name);
  }
});

test('t.router.escalate: a check that already passes before attempt 1 is said so; the passing attempt is unchecked with ledger checked false', async () => {
  const { res, plans, check, text, home } = await go({ attempts: [{}], checks: [PASS, PASS] }, { check: CHECK });
  assert.equal(check.calls.length, 2, 'before attempt 1 and after it');
  assert.ok(text.includes('your check already passes, so it cannot tell whether the task worked'), text);
  assert.equal(res.precheck, 'passed');
  assert.equal(plans.length, 1, 'the task still runs');
  assert.equal(res.outcome, 'unchecked');
  assert.notEqual(res.status, 'passed');
  assert.equal(res.attempts.at(-1).checked, false);
  assert.ok(text.includes('finished; your check already passed before the run, so it proves nothing'), text);
  const lines = ledgerLinesOf(home, res.taskId);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].outcome, 'unchecked');
  assert.equal(lines[0].checked, false);
});

test('t.router.escalate: a check that passes before attempt 1 and fails after the run is check_failed', async () => {
  const { res, plans } = await go({ attempts: [{}, {}, {}], checks: [PASS, FAIL, FAIL, FAIL] }, { check: CHECK });
  assert.equal(res.precheck, 'passed');
  assert.equal(res.attempts[0].outcome, 'check_failed');
  assert.equal(plans[1].size, 'medium');
});

test('t.router.escalate: N3 a check that failed before and passes after a no_change run is unclear, "your check changed its answer but the run changed nothing"', async () => {
  const { res, text, plans } = await go({ attempts: [{ restorePoint: null, writes: 0, unasked: [] }], checks: [FAIL, PASS] }, { check: CHECK });
  assert.equal(plans.length, 1);
  assert.equal(res.outcome, 'unclear');
  assert.equal(res.status, 'stopped');
  assert.equal(res.attempts.at(-1).checked, false);
  assert.ok(text.includes('your check changed its answer but the run changed nothing'), text);
});

test('t.router.escalate: code 418 or any unknown code is no_harness with the harness\'s own text', async () => {
  for (const a of [{ status: 418, error: 'I am a teapot', started: false }, { status: 409, code: 'SOMETHING_NEW', error: 'a new refusal from a newer harness', started: false }]) {
    const { res, text, plans } = await go({ attempts: [a] });
    assert.equal(plans.length, 1);
    assert.equal(res.outcome, 'no_harness', text);
    assert.equal(res.status, 'stopped');
    assert.ok(text.includes(String(a.status)), 'the status is shown: ' + text);
    assert.ok(text.includes(a.error), 'the harness\'s text is shown: ' + text);
    assert.equal(res.judged, 0);
  }
});

test('t.router.escalate: NOT_INSTALLED skips the family and the next family at the same size is tried', async () => {
  const { res, plans, text } = await go({ attempts: [{ status: 412, code: 'NOT_INSTALLED', error: 'antigravity is not installed', started: false }, {}] });
  assert.equal(plans.length, 2);
  assert.equal(plans[0].agent, 'antigravity');
  assert.equal(plans[1].agent, 'claude');
  assert.equal(plans[1].size, 'small', 'the same size');
  assert.equal(plans[1].model, 'cl-small');
  assert.ok(text.includes('antigravity is not installed on this computer'), text);
  assert.equal(res.attempts[0].outcome, 'not_installed');
  assert.equal(res.attempts[0].judged, false);
  assert.equal(res.starts, 1);
  assert.equal(res.outcome, 'unchecked');
});

test('t.router.escalate: MODEL_NOT_OFFERED goes to the next choice, not a start, not a failure', async () => {
  const { res, plans } = await go({ attempts: [{ status: 502, code: 'MODEL_NOT_OFFERED', error: 'antigravity offers no gem-low model', offered: ['gem-other'], started: false }, {}] });
  assert.equal(plans.length, 2);
  assert.equal(plans[0].model, 'gem-low');
  assert.notDeepEqual([plans[1].agent, plans[1].model], ['antigravity', 'gem-low'], 'the refused choice is not asked again');
  assert.equal(plans[1].size, 'small', 'not a failure: no size up');
  assert.equal(res.attempts[0].outcome, 'not_offered');
  assert.equal(res.attempts[0].judged, false);
  assert.equal(res.starts, 1);
  assert.equal(res.judged, 1);
});

// ---------------------------------------------------------------- t.router.edit_refused_stops
// An edit refused during a run (by the person or by a rule) is not a model failure: a bigger model would be refused
// too, so the task stops at once and never goes up (row o.r5r, fact editRefused).

const REFUSED2 = { permissions: { allowed: 0, refused: 2 }, restorePoint: null, writes: 0, unasked: [] };

test('t.router.edit_refused_stops: (a) 2 edits refused, nothing changed, check fails: one start, edit_refused by o.r5r, stopped, never up', async () => {
  const { res, plans, fake, text, check } = await go({ attempts: [REFUSED2], rest: {}, checks: [FAIL, FAIL] }, { check: CHECK });
  assert.equal(plans.length, 1, 'exactly one start: ' + text);
  assert.equal(fake.requests.length, 1, 'no second run');
  assert.equal(check.calls.length, 2, 'the host check still runs after the attempt');
  assert.equal(res.starts, 1);
  assert.equal(res.outcome, 'edit_refused', text);
  assert.equal(res.attempts[0].outcome, 'edit_refused');
  assert.equal(res.attempts[0].row, 'o.r5r');
  assert.equal(res.attempts[0].judged, false);
  assert.equal(res.status, 'stopped');
  assert.ok(text.includes('2 edit(s) were refused'), text);
  assert.ok(!res.lines.some((l) => l.startsWith('why: up')), 'no up line: ' + text);
  assert.equal(res.judged, 0);
});

test('t.router.edit_refused_stops: (b) an edit refused but the check passes after a change: passed as today, not edit_refused', async () => {
  const { res, plans, text } = await go({ attempts: [{ permissions: { allowed: 1, refused: 2 } }], checks: [FAIL, PASS] }, { check: CHECK });
  assert.equal(plans.length, 1);
  assert.equal(res.outcome, 'passed', text);
  assert.ok(['o.r10', 'o.r9p'].includes(res.attempts[0].row), res.attempts[0].row);
  assert.notEqual(res.attempts[0].outcome, 'edit_refused');
  assert.equal(res.status, 'passed');
});

test('t.router.edit_refused_stops: (c) no edit refused and the check fails: check_failed and up, unchanged', async () => {
  const { res, plans, text } = await go({ attempts: [{ permissions: { allowed: 1, refused: 0 } }], rest: {}, checks: [FAIL] }, { check: CHECK });
  assert.equal(res.attempts[0].outcome, 'check_failed', text);
  assert.equal(res.attempts[0].row, 'o.r7');
  assert.deepEqual(plans.map((p) => p.size), ['small', 'medium', 'large']);
  assert.ok(res.lines.some((l) => l.startsWith('why: up')), text);
  assert.equal(res.outcome, 'check_failed');
});

test('t.router.edit_refused_stops: (d) no --check and 1 edit refused: edit_refused, one start', async () => {
  const { res, plans, check, text } = await go({ attempts: [{ permissions: { allowed: 0, refused: 1 } }], rest: {} });
  assert.equal(check.calls.length, 0);
  assert.equal(plans.length, 1, text);
  assert.equal(res.starts, 1);
  assert.equal(res.outcome, 'edit_refused', text);
  assert.equal(res.attempts[0].row, 'o.r5r');
  assert.ok(text.includes('1 edit(s) were refused'), text);
  assert.equal(res.status, 'stopped');
});

test('t.router.edit_refused_stops: (e) after (a) the ledger has no passed entry and judged stays 0', async () => {
  const { res, home } = await go({ attempts: [REFUSED2], rest: {}, checks: [FAIL, FAIL] }, { check: CHECK });
  const lines = ledgerLinesOf(home, res.taskId);
  assert.equal(lines.length, 1, 'one ledger line for the one start');
  assert.equal(lines[0].outcome, 'edit_refused');
  assert.equal(lines[0].judged, false);
  assert.equal(lines[0].checked, false);
  assert.ok(!lines.some((l) => l.outcome === 'passed'), 'no passed entry');
  assert.equal(res.judged, 0);
});

// ---------------------------------------------------------------- t.router.cap

test('t.router.cap: a run that throws after started adds 1 to starts and 0 to judged, is refused and stops', async () => {
  const { res, plans, home } = await go({ attempts: [{ throwAfterStarted: true }] });
  assert.equal(plans.length, 1, 'the task stops');
  assert.equal(res.outcome, 'refused');
  assert.equal(res.status, 'stopped');
  assert.equal(res.starts, 1, 'the plan was used: never given back');
  assert.equal(res.judged, 0, 'a harness or agent fault is never judged');
  const lines = ledgerLinesOf(home, res.taskId);
  assert.equal(lines.length, 1, 'the usage ledger has the start');
  assert.equal(lines[0].outcome, 'refused');
  assert.equal(lines[0].judged, false);
});

test('t.router.cap: a refusal before started adds nothing to starts or judged', async () => {
  for (const code of ['SESSION_REFUSED', 'AGENT_EXITED', 'PROMPT_ERROR']) {
    const { res, plans, home } = await go({ attempts: [{ status: 502, code, error: 'refused by the fake agent', started: false }] });
    assert.equal(plans.length, 1, code);
    assert.equal(res.outcome, 'refused', code);
    assert.equal(res.starts, 0, code);
    assert.equal(res.judged, 0, code);
    assert.equal(ledgerLinesOf(home, res.taskId).length, 0, code + ': nothing started, nothing in the usage ledger');
  }
});

test('t.router.cap: judged counts only not_finished, check_failed, unclear, unchecked and passed', async () => {
  const cases = [
    ['not_finished', { attempts: [{ stopReason: 'max_tokens' }] }, { size: 'large' }, 1, 1],
    ['check_failed', { attempts: [{}], checks: [FAIL, FAIL] }, { size: 'large', check: CHECK }, 1, 1],
    ['unclear', { attempts: [{ restorePoint: null, writes: 0 }] }, {}, 1, 1],
    ['unchecked', { attempts: [{}] }, {}, 1, 1],
    ['passed', { attempts: [{}], checks: [FAIL, PASS] }, { check: CHECK }, 1, 1],
    ['no_harness', { attempts: [{ status: 0 }] }, {}, 0, 0],
    ['refused', { attempts: [{ status: 502, code: 'UNKNOWN', started: false }] }, {}, 0, 0],
  ];
  for (const [outcome, opts, input, starts, judged] of cases) {
    const { res } = await go(opts, input);
    assert.equal(res.outcome, outcome, outcome);
    assert.equal(res.starts, starts, outcome + ' starts');
    assert.equal(res.judged, judged, outcome + ' judged');
    assert.equal(res.judged, res.attempts.filter((a) => JUDGED.includes(a.outcome)).length, outcome);
  }
  // not_offered and not_installed add 0 to judged (the judged 1 is the next choice's own attempt)
  for (const code of ['MODEL_NOT_OFFERED', 'NOT_INSTALLED']) {
    const { res } = await go({ attempts: [{ status: code === 'NOT_INSTALLED' ? 412 : 502, code, started: false, offered: [] }, {}] });
    assert.equal(res.attempts[0].judged, false, code);
    assert.equal(res.starts, 1, code);
    assert.equal(res.judged, 1, code);
  }
});

test('t.router.cap: a task that always fails its check makes exactly one judged start per size, 3 in all, and never more than 3 + 2 x families + 1', async () => {
  const { res, plans, fake } = await go({ rest: {}, checks: [FAIL] }, { check: CHECK });
  assert.equal(fake.requests.length, 3, 'never a loop');
  assert.deepEqual(plans.map((p) => p.size), ['small', 'medium', 'large']);
  assert.equal(res.starts, 3);
  assert.equal(res.judged, 3);
  assert.ok(res.starts <= MAX_STARTS);
});

test('t.router.cap: a task resumed after a judged large attempt never starts large again', async () => {
  const first = await go({ rest: {}, checks: [FAIL] }, { check: CHECK });
  assert.equal(first.res.judged, 3);
  const again = routerDeps({ rest: {}, checks: [FAIL], home: first.home, folder: first.folder });
  const res = await runTask({ resume: first.res.taskId, check: CHECK, assignee: 'priya', folder: first.folder, size: 'small', mode: 'auto' }, again.deps);
  assert.equal(again.plans.length, 0, 'no size is started twice: ' + res.lines.join('\n'));
  assert.equal(again.fake.requests.length, 0);
  assert.equal(res.status, 'stopped');
  assert.ok(res.judged <= 3);
});

test('t.router.cap: a resumed task whose large attempt was limited_task may start large again', async () => {
  const { home, folder } = tempDirs();
  const rp = (run) => ({ run, files: ['README.md'] });
  await writeTask(home, {
    id: 't-hand-1',
    goal: TASK,
    size: 'small',
    why: 'size small (set with --size)',
    check: CHECK,
    mode: 'auto',
    folder,
    assignee: 'priya',
    precheck: 'failed',
    attempts: [
      { n: 1, size: 'small', agent: 'antigravity', model: 'gem-low', outcome: 'check_failed', row: 'o.r7', judged: true, started: true, checked: false, restorePoint: rp('r-h1') },
      { n: 2, size: 'medium', agent: 'claude', model: 'cl-mid', outcome: 'check_failed', row: 'o.r7', judged: true, started: true, checked: false, restorePoint: rp('r-h2') },
      { n: 3, size: 'large', agent: 'claude', model: 'cl-big', outcome: 'limited_task', row: 'o.r4b', judged: false, started: true, checked: false, restorePoint: rp('r-h3') },
    ],
    starts: 3,
    judged: 2,
    limit_starts: 1,
    status: 'stopped',
  }, { now: () => Date.UTC(2026, 10, 24, 4, 0, 0) });
  const r = routerDeps({ rest: {}, checks: [FAIL], home, folder });
  const res = await runTask({ resume: 't-hand-1', check: CHECK, assignee: 'priya', folder, size: 'small', mode: 'auto' }, r.deps);
  assert.equal(r.plans.length, 1, 'one more start, at large: ' + res.lines.join('\n'));
  assert.equal(r.plans[0].size, 'large');
  assert.ok(res.judged <= 3);
});
