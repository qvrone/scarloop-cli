// The DEVICE side of the job path.
//
// What the computer decides by itself, and what a lying server cannot change: the three switches (default off, read every tick),
// the allow list (the person's own file; the brief cannot widen it), the closed brief, the closed result, the read-only gate, and the
// signed messages (each names its kind; byte-identical to the backend's). The cloud here is a fake written in this file that verifies
// EVERY signature against the literal message shapes (not against the module under test).
//
// Nothing here opens an app or touches a screen: the controller is a fake that answers what the harness route would.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, verify, createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appFor, BRIEF_KEYS, checkBrief, clampSettings, closedResult, closedWordResult, COMPUTER_USE_RUN_KIND, computerUseTeamUpdate, createComputerUseJobs,
  jobClaimMessage, jobLeaseMessage, jobResultDigest, jobResultMessage, jobSwitchLines, readAllowList, readJobSwitch, redirectCheck, reportTextState,
  siteAllowed, SWITCHES, writeAllowList, writeJobSwitch, FORGET_GOAL,
} from '../src/computer-use-jobs.mjs';
import { pollKindMessage } from '../src/assigned-work.mjs';
import { readOnlyInvoke, READ_ONLY_TOOLS } from '../src/controller-run.mjs';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const WS = randomUUID();
const DEV = randomUUID();
const RUN = randomUUID();
const TICKET = randomUUID();
const signIn = { apiOrigin: 'https://cloud.test', workspaceId: WS, deviceId: DEV };
const BASE = `/api/computers/devices/${DEV}`;

const tmp = (t) => { const d = mkdtempSync(join(tmpdir(), 'qv-a68s5-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const sigOk = (message, sig) => { try { return verify(null, Buffer.from(message), publicKey, Buffer.from(String(sig), 'base64url')); } catch { return false; } };
const res = (status, body) => ({ status, json: async () => body, headers: { get: () => null } });
const brief = (extra = {}) => ({ runId: RUN, kind: 'computer_use_run', goal: 'Use Calculator to add 12 and 30', settings: null, leaseMs: 180000, renewEveryMs: 60000, deadlineAt: Date.now() + 3600000, ...extra });

/** A cloud that verifies every signature against the LITERAL message shapes of the design (section 3.7), and records what it saw. */
function cloud({ theBrief = brief(), pollIds = [TICKET] } = {}) {
  const calls = [];
  let bad = 0;
  const fetch = async (url, init) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(init.body);
    calls.push({ path, body });
    const no = () => { bad += 1; return res(401, { error: 'bad signature' }); };
    if (path === `${BASE}/work/poll`) {
      if (body.kind !== 'computer_use_run' || !sigOk(`qvrone.device-work-poll.v2\n${WS}\n${DEV}\n${body.timestamp}\ncomputer_use_run`, body.signature)) return no();
      return res(200, { workIds: pollIds });
    }
    if (path === `${BASE}/job-runs/claim`) {
      if (body.kind !== 'computer_use_run' || !sigOk(`qvrone.device-job-claim.v1\n${WS}\n${DEV}\ncomputer_use_run\n${body.ticketId}\n${body.nonce}`, body.signature)) return no();
      return res(200, { runId: RUN, leaseExpiresAt: Date.now() + 180000, brief: theBrief });
    }
    let m = path.match(/\/job-runs\/([^/]+)\/lease$/);
    if (m) {
      if (!sigOk(`qvrone.device-job-lease.v1\n${WS}\n${DEV}\ncomputer_use_run\n${m[1]}\n${body.timestamp}`, body.signature)) return no();
      return res(200, { stop: false, reason: null, leaseExpiresAt: 0 });
    }
    m = path.match(/\/job-runs\/([^/]+)\/result$/);
    if (m) {
      const digest = createHash('sha256').update(JSON.stringify([body.outcome.stopWord, body.outcome.needs, body.outcome.steps,
        ['learned', 'derived', 'found', 'predicted', 'model'].map((k) => [k, body.outcome.byRung[k]]),
        ['verified', 'outcome_unknown', 'differs', 'refused', 'not_delivered'].map((k) => [k, body.outcome.byVerdict[k]]),
        ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'].map((k) => [k, body.outcome.byTrigger[k]])])).digest('hex');
      if (!sigOk(`qvrone.device-job-result.v1\n${WS}\n${DEV}\ncomputer_use_run\n${m[1]}\n${digest}`, body.signature)) return no();
      return res(200, { status: 'done', words: 'x' });
    }
    return res(404, {});
  };
  return { fetch, calls, bad: () => bad, paths: () => calls.map((c) => c.path.replace(BASE, '')), resultBody: () => calls.find((c) => c.path.endsWith('/result'))?.body };
}

function jobs(home, c, extra = {}) {
  return createComputerUseJobs({ signIn, privateKey, fetch: c.fetch, now: () => Date.now(), scarloopHome: home, socketPath: '/nonexistent', fresh: () => true, canRun: () => true,
    log: () => {}, setInterval: () => 0, clearInterval: () => {}, sleep: async () => {}, ...extra });
}
const calc = (body = {}) => async () => ({ status: 200, body: { word: 'done_proven', words: 'x', steps: [{ rung: 'C3', verdict: 'verified', words: 'pressed 1' }, { rung: 'C3', verdict: 'verified', words: 'pressed 2' }], triggers: ['T7'], pressRefused: 0, ...body } });

// ---- the signed messages: the literal shapes, and the kind is part of what is signed ----

test('the signed messages are the literal shapes of section 3.7, each naming its kind (byte-identical to the backend)', () => {
  assert.equal(pollKindMessage(WS, DEV, 7, 'computer_use_run'), `qvrone.device-work-poll.v2\n${WS}\n${DEV}\n7\ncomputer_use_run`);
  assert.equal(pollKindMessage(WS, DEV, 7), `qvrone.device-work-poll.v2\n${WS}\n${DEV}\n7\nwork_item_run`, 'A38\'s own poll is unchanged');
  assert.equal(jobClaimMessage(WS, DEV, 'computer_use_run', TICKET, 'N'), `qvrone.device-job-claim.v1\n${WS}\n${DEV}\ncomputer_use_run\n${TICKET}\nN`);
  assert.equal(jobLeaseMessage(WS, DEV, 'computer_use_run', RUN, 9), `qvrone.device-job-lease.v1\n${WS}\n${DEV}\ncomputer_use_run\n${RUN}\n9`);
  assert.equal(jobResultMessage(WS, DEV, 'computer_use_run', RUN, 'd'), `qvrone.device-job-result.v1\n${WS}\n${DEV}\ncomputer_use_run\n${RUN}\nd`);
  assert.throws(() => pollKindMessage(WS, DEV, 7, 'team_run'), /unknown job kind/, 'a kind outside the closed set is never signed');
  assert.throws(() => pollKindMessage(WS, DEV, 7, 'work_item_run\nx'), /unknown job kind/);
});

// ---- T11: the switches ----

test('T11 I13: the three switches default off, read every tick; anything but exactly on:true is off', (t) => {
  const home = tmp(t);
  assert.deepEqual(SWITCHES, ['computer-use-jobs', 'team-jobs', 'report-text']);
  for (const n of SWITCHES) assert.equal(readJobSwitch(home, n).on, false, `${n} default off`);
  for (const bad of ['{"on":"true"}', '{"on":1}', '{"on":false}', '[]', 'null', 'not json', '{"on":true']) {
    writeFileSync(join(home, 'computer-use-jobs.json'), bad);
    assert.equal(readJobSwitch(home, 'computer-use-jobs').on, false, bad);
  }
  assert.equal(writeJobSwitch(home, 'computer-use-jobs', true).on, true);
  assert.equal(readJobSwitch(home, 'team-jobs').on, false, 'one switch does not turn on another');
  assert.throws(() => writeJobSwitch(home, 'assigned-work', true), /unknown switch/);
});

test('T11 I13: a switch that is off means NO poll at all; turned on, the next tick polls; turned off again, the next tick does not (never cached)', async (t) => {
  const home = tmp(t);
  const c = cloud({ pollIds: [] });
  const j = jobs(home, c);
  assert.deepEqual(await j.tick(), { skipped: 'off' });
  assert.equal(c.calls.length, 0, 'nothing was sent while the switch is off');
  writeJobSwitch(home, 'computer-use-jobs', true);
  assert.deepEqual(await j.tick(), { idle: true });
  assert.equal(c.calls.length, 1);
  writeJobSwitch(home, 'computer-use-jobs', false);
  assert.deepEqual(await j.tick(), { skipped: 'off' });
  assert.equal(c.calls.length, 1, 'a flipped-off switch is read on the very next tick');
  // the issue switch and the other two switches do not stand in for it
  writeJobSwitch(home, 'team-jobs', true); writeJobSwitch(home, 'report-text', true);
  assert.deepEqual(await j.tick(), { skipped: 'off' });
});

test('T11: a switch turned off between the poll and the run stops the run before it starts (switch_off) and nothing is controlled', async (t) => {
  const home = tmp(t);
  writeJobSwitch(home, 'computer-use-jobs', true);
  writeAllowList(home, { apps: ['Calculator'], sites: [] });
  const c = cloud();
  let ran = 0;
  const j = jobs(home, c, { runController: async () => { ran += 1; return calc()(); } });
  // the claim answers, then the person turns the switch off before the run begins
  const origFetch = c.fetch;
  let flipped = false;
  const flip = async (url, init) => { const r = await origFetch(url, init); if (!flipped && String(url).endsWith('/job-runs/claim')) { flipped = true; writeJobSwitch(home, 'computer-use-jobs', false); } return r; };
  const j2 = createComputerUseJobs({ signIn, privateKey, fetch: flip, now: () => Date.now(), scarloopHome: home, socketPath: '/x', fresh: () => true, canRun: () => true, log: () => {}, setInterval: () => 0, clearInterval: () => {}, sleep: async () => {}, runController: async () => { ran += 1; return calc()(); } });
  void j;
  await j2.tick(); await j2.whenIdle();
  assert.equal(ran, 0, 'the controller was never started');
  assert.equal(c.resultBody().outcome.stopWord, 'switch_off');
});

// ---- T11: the allow list ----

test('T11 D18: the allow list is the person\'s own file, default empty; a job names an app only by the person\'s words, and only from the list', (t) => {
  const home = tmp(t);
  assert.deepEqual(readAllowList(home), { apps: [], sites: [] });
  assert.equal(appFor('Use Calculator to add 12 and 30', readAllowList(home)).ok, false, 'an empty list allows nothing');
  writeAllowList(home, { apps: ['Calculator'], sites: ['docs.python.org'] });
  assert.deepEqual(appFor('Use Calculator to add 12 and 30', readAllowList(home)), { ok: true, app: 'Calculator' });
  assert.deepEqual(appFor('use CALCULATOR, then add', readAllowList(home)), { ok: true, app: 'Calculator' });
  const unlisted = appFor('Open Terminal and read the history', readAllowList(home));
  assert.equal(unlisted.ok, false); assert.equal(unlisted.word, 'not_allowed');
  assert.equal(appFor('use Calculatorx', readAllowList(home)).ok, false, 'a longer word is not the app');
  writeAllowList(home, { apps: ['Calculator', 'Notes'], sites: [] });
  assert.equal(appFor('copy from Calculator to Notes', readAllowList(home)).ok, false, 'two listed apps named: name one');
  // damaged or hostile files fail closed
  for (const bad of ['not json', '{"apps":"Calculator"}', '[]', '{"apps":[1,{"x":1}]}', '{"apps":["bad\\u0007name"]}']) {
    writeFileSync(join(home, 'computer-use-allow.json'), bad);
    assert.deepEqual(readAllowList(home).apps, [], bad);
  }
});

test('T11 D18: sites are by host name, exactly; a page reached by a redirect counts as the site it ended on', (t) => {
  const home = tmp(t);
  const list = writeAllowList(home, { apps: [], sites: ['docs.python.org', 'EXAMPLE.org'] });
  assert.equal(siteAllowed(list, 'docs.python.org'), true);
  assert.equal(siteAllowed(list, 'example.org'), true, 'host names are lower case');
  assert.equal(siteAllowed(list, 'python.org'), false, 'a parent is not its child');
  assert.equal(siteAllowed(list, 'evil.docs.python.org'), false, 'a child is not its parent');
  assert.equal(siteAllowed(list, 'docs.python.org.evil.test'), false);
  assert.deepEqual(redirectCheck(list, 'docs.python.org', 'docs.python.org'), { ok: true });
  assert.deepEqual(redirectCheck(list, 'docs.python.org', 'evil.test'), { ok: false, word: 'not_allowed' });
  assert.deepEqual(redirectCheck(list, 'evil.test', 'docs.python.org'), { ok: false, word: 'not_allowed' });
  assert.deepEqual(writeAllowList(home, { apps: [], sites: ['bad host', 'x/y', 'ok.test'] }).sites, ['ok.test']);
});

test('T11 I22: a job for an app that is not on the list ends not_allowed and the controller is never started', async (t) => {
  const home = tmp(t);
  writeJobSwitch(home, 'computer-use-jobs', true);
  writeAllowList(home, { apps: ['Calculator'], sites: [] });
  const c = cloud({ theBrief: brief({ goal: 'Open Terminal and delete my files' }) });
  let ran = 0;
  const j = jobs(home, c, { runController: async () => { ran += 1; return calc()(); } });
  await j.tick(); await j.whenIdle();
  assert.equal(ran, 0);
  assert.equal(c.resultBody().outcome.stopWord, 'not_allowed');
  assert.equal(c.bad(), 0, 'every message was signed correctly');
});

// ----: the panel's forget request, answered by the computer itself while learning (S3) is not built ----

test('S6: the forget sentence is answered as local code with the closed word nothing_learned: no controller, no model, no screen', async (t) => {
  const home = tmp(t);
  writeJobSwitch(home, 'computer-use-jobs', true);
  const c = cloud({ theBrief: brief({ goal: FORGET_GOAL }) });
  let ran = 0;
  const j = jobs(home, c, { runController: async () => { ran += 1; return calc()(); } });
  await j.tick(); await j.whenIdle();
  assert.equal(ran, 0);
  assert.equal(c.resultBody().outcome.stopWord, 'nothing_learned');
  assert.equal(c.resultBody().outcome.steps, 0);
  assert.equal(c.bad(), 0);
  assert.equal(FORGET_GOAL, 'Forget what Scarloop learned here (everything)', 'byte-identical to the backend sentence');
});

// ----: the forget is real now (the harness hands in `forgetLearned`, controller-memory.mjs forget({all})) ----

for (const [name, answer, word] of [
  ['retired and read back none live', { off: false, apps: 1, retired: 9, live: 0 }, 'done_proven'],
  ['nothing was learned here', { off: false, apps: 0, retired: 0, live: 0 }, 'nothing_learned'],
  ['the memory is off', { off: true, apps: 0, retired: 0, live: 0 }, 'nothing_learned'],
  ['a learned fact is still live after the forget', { off: false, apps: 1, retired: 9, live: 1 }, 'check_failed'],
  ['the store refused', null, 'check_failed'],
]) {
  test(`S3: the panel's forget runs the real forget: ${name} -> ${word}; no controller, no model, no screen`, async (t) => {
    const home = tmp(t);
    writeJobSwitch(home, 'computer-use-jobs', true);
    const c = cloud({ theBrief: brief({ goal: FORGET_GOAL }) });
    let ran = 0;
    let forgot = 0;
    const j = jobs(home, c, { runController: async () => { ran += 1; return calc()(); }, forgetLearned: () => { forgot += 1; if (answer === null) throw new Error('STORE_LOCKED'); return answer; } });
    await j.tick(); await j.whenIdle();
    assert.equal(ran, 0);
    assert.equal(forgot, 1, 'the forget ran once');
    assert.equal(c.resultBody().outcome.stopWord, word);
    assert.equal(c.bad(), 0);
  });
}

// ---- T11: the closed brief ----

test('T11 I22: the brief is closed: a field naming a path, a switch, a wider allow list, an app, a command or a URL refuses the job in words', () => {
  assert.equal(checkBrief(brief()).ok, true);
  for (const extra of [{ path: '/Users/me/.ssh' }, { switch: 'computer-use-jobs' }, { allow: ['Terminal'] }, { apps: ['Terminal'] }, { app: 'Terminal' }, { command: 'rm -rf ~' },
    { url: 'https://evil.test' }, { reportText: true }, { sites: ['evil.test'] }, { allowList: { apps: ['Terminal'] } }, { model: 'acp:claude:opus' }]) {
    const r = checkBrief(brief(extra));
    assert.equal(r.ok, false, JSON.stringify(extra));
    assert.equal(r.word, 'brief_refused');
    assert.ok(r.words.length > 10);
  }
  assert.deepEqual([...BRIEF_KEYS].sort(), ['deadlineAt', 'goal', 'grants', 'kind', 'leaseMs', 'renewEveryMs', 'runId', 'settings', 'signed'], 'S5b added exactly the two closed blocks: grants and signed');
  for (const bad of [null, [], 'x', 3, brief({ runId: 'nope' }), brief({ kind: 'team_run' }), brief({ kind: 'work_item_run' }), brief({ goal: '' }), brief({ goal: 'a\u0007b' }), brief({ goal: 'x'.repeat(2001) }), brief({ settings: 'x' })]) {
    assert.equal(checkBrief(bad).ok, false, JSON.stringify(bad)?.slice(0, 60));
  }
});

test('T11 I22: settings are clamped by the device\'s own rules: maxAtOnce 9 becomes 3; an unknown setting refuses; limits and the deadline are clamped', () => {
  assert.deepEqual(clampSettings({ maxAtOnce: 9 }), { ok: true, settings: { maxAtOnce: 3 } });
  assert.deepEqual(clampSettings({ maxAtOnce: 0 }), { ok: true, settings: { maxAtOnce: 1 } });
  assert.equal(clampSettings({ maxAtOnce: '9' }).ok, false);
  assert.equal(clampSettings({ maxAtOnce: 2, reviewText: true }).ok, false);
  assert.equal(clampSettings({ allowedPairs: [] }).ok, false);
  const r = checkBrief(brief({ settings: { maxAtOnce: 9 }, renewEveryMs: 1, deadlineAt: Date.now() + 10 * 3600_000 }), { now: Date.now() });
  assert.equal(r.ok, true);
  assert.equal(r.brief.settings.maxAtOnce, 3);
  assert.equal(r.brief.renewEveryMs, 5000, 'a renewal interval below the floor is lifted');
  assert.ok(r.brief.deadlineAt <= Date.now() + 2 * 3600_000 + 1000, 'the deadline is never past two hours from now');
});

test('T11: a brief with a field the device does not take is refused with the closed word; the allow list and the controller are untouched', async (t) => {
  const home = tmp(t);
  writeJobSwitch(home, 'computer-use-jobs', true);
  writeAllowList(home, { apps: ['Calculator'], sites: [] });
  const c = cloud({ theBrief: brief({ goal: 'Use Terminal', allow: ['Terminal'], apps: ['Terminal'] }) });
  let ran = 0;
  const j = jobs(home, c, { runController: async () => { ran += 1; return calc()(); } });
  await j.tick(); await j.whenIdle();
  assert.equal(ran, 0);
  assert.equal(c.resultBody().outcome.stopWord, 'brief_refused');
  assert.deepEqual(readAllowList(home), { apps: ['Calculator'], sites: [] }, 'a brief cannot widen the person\'s list');
});

// ---- T11: the closed result ----

test('T11 I11: the result is closed words and counts: planted screen strings in the controller\'s answer never reach the wire', async (t) => {
  const home = tmp(t);
  writeJobSwitch(home, 'computer-use-jobs', true);
  writeAllowList(home, { apps: ['Calculator'], sites: [] });
  const c = cloud();
  const PLANTED = 'Pay Alice 4000 INR, account 12345678';
  const j = jobs(home, c, { runController: calc({ words: PLANTED, steps: [{ rung: 'C3', verdict: 'verified', words: PLANTED, action: { name: PLANTED, ref: '@s1:e2' } }, { rung: 'C6', verdict: 'verified', words: PLANTED }],
    triggers: ['T7'], plan: [{ name: PLANTED }], title: PLANTED, claim: { said: PLANTED } }) });
  await j.tick(); await j.whenIdle();
  const wire = JSON.stringify(c.calls.map((x) => x.body));
  assert.ok(!wire.includes('Alice') && !wire.includes('12345678') && !wire.includes('@s1:e2'), 'no screen string left this computer');
  const out = c.resultBody().outcome;
  assert.deepEqual(Object.keys(out).sort(), ['byRung', 'byTrigger', 'byVerdict', 'needs', 'steps', 'stopWord']);
  assert.equal(out.stopWord, 'done_proven');
  assert.equal(out.steps, 2);
  assert.deepEqual(out.byRung, { learned: 0, derived: 1, found: 0, predicted: 0, model: 1 });
  assert.deepEqual(out.byVerdict, { verified: 2, outcome_unknown: 0, differs: 0, refused: 0, not_delivered: 0 });
  assert.equal(out.byTrigger.T7, 1);
  // every leaf of the result is a word from a closed list or a whole number
  const leaves = [];
  (function walk(o) { for (const v of Object.values(o)) (v !== null && typeof v === 'object') ? walk(v) : leaves.push(v); })(out);
  for (const v of leaves) assert.ok(typeof v === 'number' || v === null || ['done_proven'].includes(v), String(v));
  assert.equal(c.bad(), 0);
});

test('T11: an unknown stop word, rung or verdict from the controller never becomes a string on the wire', () => {
  const r = closedResult({ word: 'Pay Alice', steps: [{ rung: 'C9', verdict: 'verified' }, { rung: 'C3', verdict: 'Pay Alice' }, { rung: 'C3', verdict: 'verified' }], triggers: ['T7', 'Pay Alice'] });
  assert.equal(r.stopWord, 'check_failed');
  assert.equal(r.steps, 1);
  assert.equal(r.byTrigger.T7, 1);
  assert.equal(Object.values(r.byTrigger).reduce((a, b) => a + b, 0), 1);
});

test('T11 gate (a): report text stays closed without a verified signed brief, whatever the switch says; there is no code path that sends text', async (t) => {
  const home = tmp(t);
  assert.deepEqual(reportTextState(home), { switch: 'off', gate: 'needs_signed_brief', effective: false });
  writeJobSwitch(home, 'report-text', true);
  assert.deepEqual(reportTextState(home), { switch: 'on', gate: 'needs_signed_brief', effective: false });
  writeJobSwitch(home, 'computer-use-jobs', true);
  writeAllowList(home, { apps: ['Calculator'], sites: [] });
  const c = cloud();
  const j = jobs(home, c, { runController: calc({ words: 'the display shows 42', report: 'the display shows 42', text: 'the display shows 42' }) });
  await j.tick(); await j.whenIdle();
  assert.ok(!JSON.stringify(c.calls.map((x) => x.body)).includes('display shows'), 'with report text switched on, still no text');
  assert.ok(jobSwitchLines(home).some((l) => /report text: ON, but only for a request you signed/.test(l)));
});

// ---- T7 device half: the read-only gate (D12, gate b) ----

test('T7 D12: a press the read-only gate refused ends the job waiting for the person (needs press), not failed', async (t) => {
  const home = tmp(t);
  writeJobSwitch(home, 'computer-use-jobs', true);
  writeAllowList(home, { apps: ['Calculator'], sites: [] });
  const c = cloud();
  const j = jobs(home, c, { runController: calc({ word: 'not_delivered', steps: [{ rung: 'C3', verdict: 'refused', words: 'x' }], triggers: ['T7'], pressRefused: 1, readOnly: true }) });
  await j.tick(); await j.whenIdle();
  const out = c.resultBody().outcome;
  assert.equal(out.stopWord, 'needs_person');
  assert.equal(out.needs, 'press');
  assert.equal(out.byVerdict.refused, 1);
});

test('T7: the job asks the controller read-only, with the app from the person\'s own list and no model or setting from the brief', async (t) => {
  const home = tmp(t);
  writeJobSwitch(home, 'computer-use-jobs', true);
  writeAllowList(home, { apps: ['Calculator'], sites: [] });
  const c = cloud({ theBrief: brief({ settings: { maxAtOnce: 2 } }) });
  const asked = [];
  const j = jobs(home, c, { runController: async (b) => { asked.push(b); return calc()(); } });
  await j.tick(); await j.whenIdle();
  assert.equal(asked.length, 1);
  assert.deepEqual(Object.keys(asked[0]).sort(), ['app', 'readOnly', 'ref', 'words']);
  assert.equal(asked[0].readOnly, true, 'a literal true: no brief or setting can lift it');
  assert.equal(asked[0].app, 'Calculator');
  assert.equal(asked[0].ref, RUN);
});

test('T7 D12: readOnlyInvoke lets only the read through; every other tool (the press first, an unknown one too) is refused and counted', async () => {
  assert.deepEqual([...READ_ONLY_TOOLS], ['computer_use.snapshot']);
  const seen = [];
  const state = { refused: 0 };
  const invoke = readOnlyInvoke(async (tool, args) => { seen.push(tool); return { outcome: 'success', value: args }; }, state);
  assert.equal((await invoke('computer_use.snapshot', { app: 'Calculator' })).outcome, 'success');
  for (const tool of ['computer_use.act', 'computer_use.type', 'shell.run', 'anything.new', '']) {
    const r = await invoke(tool, {});
    assert.equal(r.outcome, 'blocked', tool);
    assert.equal(r.code, 'READ_ONLY_JOB');
  }
  assert.deepEqual(seen, ['computer_use.snapshot']);
  assert.equal(state.refused, 5);
});

// ---- T7 device half: the channel ----

test('T7: poll, claim, lease-free quick run and result: every message is signed in its own domain naming the kind, and a result lands once', async (t) => {
  const home = tmp(t);
  writeJobSwitch(home, 'computer-use-jobs', true);
  writeAllowList(home, { apps: ['Calculator'], sites: [] });
  const c = cloud();
  const j = jobs(home, c, { runController: calc() });
  assert.deepEqual(await j.tick(), { started: RUN });
  assert.deepEqual(await j.tick(), { skipped: 'busy' }, 'one screen, one job at a time (D17)');
  await j.whenIdle();
  assert.deepEqual(c.paths(), ['/work/poll', '/job-runs/claim', `/job-runs/${RUN}/result`]);
  assert.equal(c.bad(), 0);
  assert.equal(j.last().resultStatus, 200);
  for (const call of c.calls) assert.ok(call.body.kind === undefined || call.body.kind === 'computer_use_run');
});

test('T7: a claim the server refuses (EXPIRED) starts nothing and is logged by its closed word only', async (t) => {
  const home = tmp(t);
  writeJobSwitch(home, 'computer-use-jobs', true);
  const calls = [];
  const fetch = async (url, init) => {
    const path = new URL(url).pathname; calls.push(path);
    if (path.endsWith('/work/poll')) return res(200, { workIds: [TICKET] });
    return res(200, { refused: 'EXPIRED', reason: 'Your computer is asleep...' });
  };
  let ran = 0;
  const j = createComputerUseJobs({ signIn, privateKey, fetch, now: () => Date.now(), scarloopHome: home, socketPath: '/x', fresh: () => true, canRun: () => true, log: () => {}, setInterval: () => 0, clearInterval: () => {}, runController: async () => { ran += 1; return calc()(); } });
  assert.deepEqual(await j.tick(), { refused: 'EXPIRED' });
  assert.equal(ran, 0);
  assert.equal(calls.length, 2);
});

test('T7 I14: a lease the server says to stop ends the run lease_lost and sends that one closed word', async (t) => {
  const home = tmp(t);
  writeJobSwitch(home, 'computer-use-jobs', true);
  writeAllowList(home, { apps: ['Calculator'], sites: [] });
  const c = cloud({ theBrief: brief({ renewEveryMs: 5000 }) });
  const stopFetch = async (url, init) => (String(url).includes('/lease') ? res(200, { stop: true, reason: 'stopped', leaseExpiresAt: null }) : c.fetch(url, init));
  let tickLease = null;
  let cancelled = 0;
  const j = createComputerUseJobs({ signIn, privateKey, fetch: stopFetch, now: () => Date.now(), scarloopHome: home, socketPath: '/x', fresh: () => true, canRun: () => true, log: () => {},
    setInterval: (fn) => { tickLease = fn; return 1; }, clearInterval: () => {}, cancelController: async () => { cancelled += 1; },
    runController: async () => { await tickLease(); return calc()(); } });
  await j.tick(); await j.whenIdle();
  assert.equal(c.resultBody().outcome.stopWord, 'lease_lost');
  assert.equal(cancelled, 1, 'the stop reached the controller run by its ref');
});

// ---- review round 1: the device enforces the brief's deadline and holds the screen until the run has stopped ----

/** A controller run that lasts until `end(answer)` is called: what a real run does until the harness aborts it. */
function longRun() {
  let end;
  const promise = new Promise((resolve, reject) => { end = { ok: resolve, fail: reject }; });
  return { promise, end };
}
const abortedAnswer = { status: 200, body: { word: 'check_failed', words: 'aborted', steps: [], triggers: [], pressRefused: 0 } };
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

test('review 1 (2): a run past its deadline is cancelled through the harness and ends with the closed word deadline', async (t) => {
  const home = tmp(t);
  writeJobSwitch(home, 'computer-use-jobs', true);
  writeAllowList(home, { apps: ['Calculator'], sites: [] });
  const c = cloud({ theBrief: brief({ deadlineAt: Date.now() + 90_000 }) });
  const run = longRun();
  const cancels = [];
  let fire = null; let delay = null; let cleared = 0;
  const j = jobs(home, c, {
    setTimeout: (fn, ms) => { fire = fn; delay = ms; return 7; }, clearTimeout: () => { cleared += 1; },
    runController: () => run.promise,
    cancelController: async (ref) => { cancels.push(ref); run.end.ok(abortedAnswer); return { status: 200, body: { stopped: true } }; },
  });
  assert.deepEqual(await j.tick(), { started: RUN });
  assert.ok(fire, 'a timer is armed for the deadline');
  assert.ok(delay > 80_000 && delay <= 90_000, `the timer waits until the brief's deadline (asked ${delay} ms)`);
  assert.equal(cancels.length, 0, 'nothing is cancelled before the deadline');
  fire();
  await settle();
  assert.deepEqual(cancels, [RUN], 'the controller run is cancelled by its ref');
  await j.whenIdle();
  assert.equal(c.resultBody().outcome.stopWord, 'deadline');
  assert.equal(cleared, 1, 'the timer is cleared when the run ends');
});

test('review 1 (2): a deadline the device clamps (a brief asking for ten hours) is armed at two hours, not ten', async (t) => {
  const home = tmp(t);
  writeJobSwitch(home, 'computer-use-jobs', true);
  writeAllowList(home, { apps: ['Calculator'], sites: [] });
  const c = cloud({ theBrief: brief({ deadlineAt: Date.now() + 10 * 3600_000 }) });
  let delay = null;
  const j = jobs(home, c, { setTimeout: (fn, ms) => { delay = ms; return 1; }, clearTimeout: () => {}, runController: calc() });
  await j.tick(); await j.whenIdle();
  assert.ok(delay <= 2 * 3600_000 + 1000 && delay > 2 * 3600_000 - 60_000, `armed at the clamp (${delay} ms)`);
});

test('review 1 (2): no second job is claimed while the first is still stopping; the screen is released only when the run has ended', async (t) => {
  const home = tmp(t);
  writeJobSwitch(home, 'computer-use-jobs', true);
  writeAllowList(home, { apps: ['Calculator'], sites: [] });
  const c = cloud({ theBrief: brief({ deadlineAt: Date.now() + 90_000 }) });
  const run = longRun();
  let fire = null; let cancelsSeen = 0;
  const j = jobs(home, c, { setTimeout: (fn) => { fire = fn; return 1; }, clearTimeout: () => {}, runController: () => run.promise,
    cancelController: async () => { cancelsSeen += 1; return { status: 200, body: { stopped: true } }; } }); // the cancel is accepted, but the run is still winding down
  await j.tick();
  fire();
  await settle();
  assert.ok(cancelsSeen >= 1, 'the cancel went out');
  const pollsBefore = c.paths().filter((p) => p === '/work/poll').length;
  assert.deepEqual(await j.tick(), { skipped: 'busy' }, 'the run has not ended: the screen is still held');
  assert.equal(j.busy(), true);
  assert.equal(c.paths().filter((p) => p === '/work/poll').length, pollsBefore, 'no poll, so no claim, while it stops');
  assert.equal(c.resultBody(), undefined, 'no result is sent while the run is still going');
  run.end.ok(abortedAnswer);
  await j.whenIdle();
  assert.equal(j.busy(), false);
  assert.equal(c.resultBody().outcome.stopWord, 'deadline');
  assert.deepEqual(await j.tick(), { started: RUN }, 'only now can the next job start');
  await j.whenIdle();
});

test('review 1 (2): when the request to the harness gives up while the run may still be going, the screen is held until the cancel is confirmed', async (t) => {
  const home = tmp(t);
  writeJobSwitch(home, 'computer-use-jobs', true);
  writeAllowList(home, { apps: ['Calculator'], sites: [] });
  const c = cloud();
  const answers = [{ status: 500, body: {} }, { status: 0, body: {} }, { status: 200, body: { stopped: true } }];
  const order = []; let j; const busyAt = [];
  j = jobs(home, c, {
    runController: async () => { throw new Error('the request timed out'); },
    cancelController: async () => { order.push('cancel'); busyAt.push(j.busy()); const a = answers.shift(); if (a.status === 0) throw new Error('socket'); return a; },
  });
  await j.tick(); await j.whenIdle();
  assert.deepEqual(order, ['cancel', 'cancel', 'cancel'], 'it asks again until the harness confirms');
  assert.deepEqual(busyAt, [true, true, true], 'the screen stays held through every attempt');
  assert.equal(c.resultBody().outcome.stopWord, 'not_built');
});

test('review 1 (2): a deadline that has already passed starts nothing: no controller run, the closed word deadline', async (t) => {
  const home = tmp(t);
  writeJobSwitch(home, 'computer-use-jobs', true);
  writeAllowList(home, { apps: ['Calculator'], sites: [] });
  const c = cloud({ theBrief: brief({ deadlineAt: Date.now() - 1000 }) });
  let ran = 0;
  const j = jobs(home, c, { runController: async () => { ran += 1; return calc()(); } });
  await j.tick(); await j.whenIdle();
  assert.equal(ran, 0);
  assert.equal(c.resultBody().outcome.stopWord, 'deadline');
});

// ---- review round 1: one rate-limited lease renewal does not kill the run ----

/** A fake clock the fake sleep advances, so backoff and the lease's end are exact. */
function clockedJobs(home, c, { leaseStatuses, retryAfter = null, leaseMs = 180_000, runBody = null }) {
  let clock = Date.now();
  const sleeps = []; const leaseAttempts = []; const cancels = [];
  let renew = null;
  const fetch = async (url, init) => {
    if (String(url).includes('/lease')) {
      leaseAttempts.push(clock);
      const status = leaseStatuses.length > 1 ? leaseStatuses.shift() : leaseStatuses[0];
      if (status === 200) return { status: 200, json: async () => ({ stop: false, reason: null, leaseExpiresAt: 0 }), headers: { get: () => null } };
      return { status, json: async () => ({}), headers: { get: (n) => (n.toLowerCase() === 'retry-after' && retryAfter !== null ? String(retryAfter) : null) } };
    }
    return c.fetch(url, init);
  };
  const j = createComputerUseJobs({
    signIn, privateKey, fetch, now: () => clock, scarloopHome: home, socketPath: '/x', fresh: () => true, canRun: () => true, log: () => {},
    setInterval: (fn) => { renew = fn; return 1; }, clearInterval: () => {}, setTimeout: () => 1, clearTimeout: () => {},
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    cancelController: async (ref) => { cancels.push(ref); return { status: 200, body: { stopped: true } }; },
    runController: async () => { clock += 60_000; await renew(); return runBody ?? calc()(); },
  });
  return { j, sleeps, leaseAttempts, cancels, startClock: clock, leaseMs, now: () => clock };
}

test('review 1 (3): one 429 on a lease renewal, then a 200, keeps the job; Retry-After is honoured', async (t) => {
  const home = tmp(t);
  writeJobSwitch(home, 'computer-use-jobs', true);
  writeAllowList(home, { apps: ['Calculator'], sites: [] });
  const c = cloud({ theBrief: brief({ renewEveryMs: 60_000 }) });
  const k = clockedJobs(home, c, { leaseStatuses: [429, 200], retryAfter: 3 });
  await k.j.tick(); await k.j.whenIdle();
  assert.equal(k.leaseAttempts.length, 2, 'the renewal was retried once');
  assert.deepEqual(k.sleeps.slice(0, 1), [3000], 'it waited what Retry-After said');
  assert.equal(k.cancels.length, 0, 'the run was not cancelled');
  assert.equal(c.resultBody().outcome.stopWord, 'done_proven', 'the job kept going and finished');
});

test('review 1 (3): a 5xx or a network failure on a renewal is retried with growing backoff and the job keeps going', async (t) => {
  const home = tmp(t);
  writeJobSwitch(home, 'computer-use-jobs', true);
  writeAllowList(home, { apps: ['Calculator'], sites: [] });
  const c = cloud();
  const k = clockedJobs(home, c, { leaseStatuses: [503, 0, 200] });
  await k.j.tick(); await k.j.whenIdle();
  assert.equal(k.leaseAttempts.length, 3);
  assert.ok(k.sleeps[1] > k.sleeps[0], 'backoff grows');
  assert.equal(c.resultBody().outcome.stopWord, 'done_proven');
});

test('review 1 (3): repeated 429s until the lease has really expired end the job lease_lost, and no attempt is made after the lease ran out', async (t) => {
  const home = tmp(t);
  writeJobSwitch(home, 'computer-use-jobs', true);
  writeAllowList(home, { apps: ['Calculator'], sites: [] });
  const c = cloud();
  const k = clockedJobs(home, c, { leaseStatuses: [429] });
  const start = k.now();
  await k.j.tick(); await k.j.whenIdle();
  assert.equal(c.resultBody().outcome.stopWord, 'lease_lost');
  assert.ok(k.leaseAttempts.length >= 3, 'it kept trying while the lease was valid');
  assert.ok(k.leaseAttempts.length <= 20, 'and not forever');
  assert.ok(Math.max(...k.leaseAttempts) < start + 180_000, 'the last attempt was before the lease ran out');
  assert.ok(k.cancels.length >= 1, 'the run was cancelled once the lease was gone');
});

test('review 1 (3): a definite refusal (403) ends the job at once, with no retry', async (t) => {
  const home = tmp(t);
  writeJobSwitch(home, 'computer-use-jobs', true);
  writeAllowList(home, { apps: ['Calculator'], sites: [] });
  const c = cloud();
  const k = clockedJobs(home, c, { leaseStatuses: [403] });
  await k.j.tick(); await k.j.whenIdle();
  assert.equal(k.leaseAttempts.length, 1);
  assert.deepEqual(k.sleeps, []);
  assert.equal(c.resultBody().outcome.stopWord, 'lease_lost');
});

// ---- the representation (section 3.8): a one-member, one-piece team run of the host at index 6 ----

test('T8-lite: a computer-use job is a one-member, one-piece team run of the host at index 6 (role host, family scarloop, kind computer_use)', () => {
  const u = computerUseTeamUpdate({ goal: 'Use Calculator to add 12 and 30', model: 'acp:claude:sonnet', state: 'running', startedAt: 1_765_100_000_000 });
  assert.equal(u.members.length, 1);
  assert.deepEqual({ index: u.members[0].index, family: u.members[0].family, role: u.members[0].role, askedModel: u.members[0].askedModel }, { index: 6, family: 'scarloop', role: 'host', askedModel: 'acp:claude:sonnet' });
  assert.equal(u.pieces.length, 1);
  assert.deepEqual({ kind: u.pieces[0].kind, family: u.pieces[0].family, state: u.pieces[0].state }, { kind: 'computer_use', family: 'scarloop', state: 'working' });
  assert.deepEqual(u.members[0].pieces, [u.pieces[0].id]);
  assert.equal(u.run.mode, 'one at a time');
  for (const [state, run, piece] of [['done', 'done', 'passed'], ['waiting', 'stopped', 'stopped'], ['failed', 'failed', 'failed'], ['partly', 'partly', 'failed']]) {
    const e = computerUseTeamUpdate({ goal: 'g', model: 'acp:claude:sonnet', state, startedAt: 1, endedAt: 2 });
    assert.deepEqual([e.run.state, e.pieces[0].state], [run, piece], state);
  }
  // a model that is not a safe id never goes out; the goal keeps no control characters and is cut to the team limits
  assert.equal(computerUseTeamUpdate({ goal: 'g', model: '-x', state: 'running', startedAt: 1 }).members[0].askedModel, 'acp:claude:sonnet');
  const long = computerUseTeamUpdate({ goal: 'a\u0007b'.repeat(400), model: 'acp:claude:sonnet', state: 'running', startedAt: 1 });
  assert.ok(long.run.goalSaid.length <= 300 && long.pieces[0].doText.length <= 200 && !/[\u0000-\u001f]/.test(long.run.goalSaid));
});

test('closedWordResult and the digest agree with the shape the server parses', () => {
  const r = closedWordResult('needs_person', 'password');
  assert.deepEqual(Object.keys(r), ['stopWord', 'needs', 'steps', 'byRung', 'byVerdict', 'byTrigger']);
  assert.equal(r.needs, 'password');
  assert.equal(closedWordResult('done_proven').needs, null);
  assert.match(jobResultDigest(r), /^[0-9a-f]{64}$/);
  assert.equal(COMPUTER_USE_RUN_KIND, 'computer_use_run');
});

test('the files are read each time: the switch and list files hold nothing but words and are mode 0600', (t) => {
  const home = tmp(t);
  writeJobSwitch(home, 'computer-use-jobs', true);
  writeAllowList(home, { apps: ['Calculator'], sites: [] });
  assert.match(readFileSync(join(home, 'computer-use-jobs.json'), 'utf8'), /"on":true/);
  assert.match(readFileSync(join(home, 'computer-use-allow.json'), 'utf8'), /Calculator/);
  for (const f of ['computer-use-jobs.json', 'computer-use-allow.json']) assert.equal(statSync(join(home, f)).mode & 0o077, 0, `${f} is private to the person`);
});
