// t.router.switch_on_limit, t.router.limit_not_failure, t.router.limit_not_text, t.router.all_limited,
// t.router.resume_after_reset, t.router.usage_estimate_label (design draft 10, 3.10.1 (f) "Switching on a limit", (h)
// "Usage: estimates, never meters", review minors N1 and N2). The router's runTask with the real acpRunOnce over the
// SCRIPTED fake harness of test/fake-acp-run.mjs, a scripted check and a scripted git status. No network, no real
// agent, no model; the clock and the zone are injected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runTask, loadModelTable, loadLimitPatterns, limitHit, limitText, parseResetTime, DEFAULT_AGENT_LIST } from '../src/agent-route.mjs';
import { markLimited, readMarks, unlimit, usageReport } from '../src/agent-usage.mjs';
import { LIST, NOW, ledgerLinesOf, routerDeps } from './fake-acp-run.mjs';

const TASK = 'fix the typo in README.md';
const CHECK = 'node scripts/check-readme.mjs';
const ZONE = 'Asia/Kolkata'; // NOW is 04:30 UTC = 10:00 in this zone
const FAMILIES = LIST.families.length;
const FAIL = { exitCode: 1, tail: 'README.md: line 2 still says Teh' };
const PASS = { exitCode: 0, tail: 'README.md ok' };
const NOTHING = { restorePoint: null, writes: 0, unasked: [] };
const FILLER = 'Renaming the helper in the next file and updating its imports. ';
const LONG_WORK = 'I edited src/a.mjs, src/b.mjs and src/c.mjs. ' + FILLER.repeat(12);

const at = (iso) => () => new Date(iso);

function assertBound(res) {
  assert.ok(res.judged <= 3, 'judged ' + res.judged);
  assert.ok(res.limit_starts <= 2 * FAMILIES, 'limit_starts ' + res.limit_starts);
}

async function go(opts = {}, input = {}, { now = NOW } = {}) {
  const r = routerDeps(opts);
  r.deps.zone = ZONE;
  r.deps.now = now;
  const res = await runTask({ task: TASK, assignee: 'priya', folder: r.folder, size: 'medium', mode: 'auto', ...input }, r.deps);
  assertBound(res);
  return { ...r, res, text: res.lines.join('\n') };
}

const familiesFile = (home) => join(home, 'families.json');

// ---------------------------------------------------------------- t.router.switch_on_limit

test('t.router.switch_on_limit: a SESSION_REFUSED 429, a PROMPT_ERROR usage limit and a short no-change run each mark claude and switch to antigravity at the same size with the packet', async () => {
  const cases = [
    ['session refused 429', { status: 502, code: 'SESSION_REFUSED', error: 'Error 429 Too Many Requests', started: false }, '2026-11-24T09:30:00.000Z', 'default 5 h'],
    ['prompt error resets at 5pm', { status: 502, code: 'PROMPT_ERROR', error: 'usage limit reached, resets at 5pm', started: false }, '2026-11-24T11:30:00.000Z', 'its message'],
    ['short no-change end_turn', { ...NOTHING, text: "You've hit your usage limit" }, '2026-11-24T09:30:00.000Z', 'default 5 h'],
  ];
  for (const [name, first, until, source] of cases) {
    const { res, plans, home, text } = await go({ attempts: [first, {}] });
    assert.deepEqual(plans.map((p) => p.agent), ['claude', 'antigravity'], name);
    assert.deepEqual(plans.map((p) => p.size), ['medium', 'medium'], name + ': the size stays');
    assert.ok(plans[1].packet, name + ': the switch carries the packet');
    assert.equal(plans[1].packet.path, res.taskPath, name);
    assert.equal(res.attempts[0].outcome, 'limited', name + ': ' + text);
    assert.equal(res.attempts[0].judged, false, name);
    assert.equal(res.limit_starts, 1, name);
    const marks = readMarks(home, NOW);
    assert.ok(marks.claude, name + ': claude is marked');
    assert.equal(marks.claude.until, until, name);
    assert.equal(marks.claude.source, source, name);
    assert.equal(marks.antigravity, undefined, name);
    assert.match(text, /a limit is not a failure/, name);
  }
});

test('t.router.switch_on_limit: with --check the short limit run is limited, not check_failed', async () => {
  const { res, plans, check } = await go({ attempts: [{ ...NOTHING, text: "You've hit your usage limit" }, {}], checks: [FAIL, PASS] }, { check: CHECK });
  assert.equal(res.attempts[0].outcome, 'limited');
  assert.notEqual(res.attempts[0].outcome, 'check_failed');
  assert.equal(check.calls.length, 2, 'the precheck and the check after attempt 2 only');
  assert.deepEqual(plans.map((p) => p.size), ['medium', 'medium']);
  assert.equal(plans[1].agent, 'antigravity');
  assert.equal(res.outcome, 'passed');
  assert.equal(res.judged, 1, 'only the passing attempt is judged');
});

test('t.router.switch_on_limit: the medium case, claude limited at medium goes to antigravity claude-sonnet-5-5-medium at medium, never large', async () => {
  const table = loadModelTable();
  const at0 = '2026-11-24T04:00:00.000Z';
  const probes = {
    claude: { family: 'claude', offered: ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'], agentVersion: null, at: at0, error: null },
    antigravity: { family: 'antigravity', offered: ['gemini-4-argon-low', 'claude-sonnet-5-5-medium', 'claude-opus-5-5-high'], agentVersion: null, at: at0, error: null },
  };
  const r = routerDeps({ attempts: [{ status: 502, code: 'PROMPT_ERROR', error: 'usage limit reached', started: false }, {}], list: DEFAULT_AGENT_LIST, probes });
  r.deps.zone = ZONE;
  r.deps.modelTable = table;
  const res = await runTask({ task: TASK, assignee: 'priya', folder: r.folder, size: 'medium', mode: 'auto' }, r.deps);
  assert.deepEqual(r.plans.map((p) => [p.agent, p.size]), [['claude', 'medium'], ['antigravity', 'medium']]);
  assert.equal(r.plans[1].model, 'claude-sonnet-5-5-medium');
  assert.ok(r.plans.every((p) => p.size !== 'large'), 'never large');
  assert.equal(res.attempts[0].outcome, 'limited');
});

test('t.router.switch_on_limit: a run that edits three files then ends on usage limit reached with the check failing is limited_task: antigravity at the same size, no mark, judged given back', async () => {
  const first = { writes: 3, restorePoint: { run: 'r-1', files: ['src/a.mjs', 'src/b.mjs', 'src/c.mjs'] }, text: LONG_WORK + 'Then the plan stopped: usage limit reached.' };
  const { res, plans, home, check } = await go({ attempts: [first, {}], checks: [FAIL, FAIL, PASS] }, { check: CHECK });
  assert.equal(res.attempts[0].outcome, 'limited_task');
  assert.equal(res.attempts[0].judged, false, 'the judged start is given back');
  assert.deepEqual(plans.map((p) => [p.agent, p.size]), [['claude', 'medium'], ['antigravity', 'medium']]);
  assert.ok(plans[1].packet);
  assert.equal(plans[1].packet.attempts.length, 1);
  assert.equal(res.limit_starts, 1);
  assert.equal(res.judged, 1);
  assert.equal(res.starts, 2);
  assert.equal(check.calls.length, 3);
  assert.equal(existsSync(familiesFile(home)), false, 'families.json is not written on a text-3 hit');
  assert.deepEqual(readMarks(home, NOW), {});
  assert.equal(res.outcome, 'passed');
});

test('t.router.switch_on_limit: the text-3 case at large switches family at large instead of stopping', async () => {
  const first = { writes: 3, text: LONG_WORK + 'usage limit reached' };
  const { res, plans, home } = await go({ attempts: [first, {}], checks: [FAIL, FAIL, PASS] }, { check: CHECK, size: 'large' });
  assert.deepEqual(plans.map((p) => [p.agent, p.size]), [['claude', 'large'], ['antigravity', 'large']]);
  assert.equal(res.attempts[0].outcome, 'limited_task');
  assert.doesNotMatch(res.lines.join('\n'), /stopped: the check still fails at large/);
  assert.equal(res.outcome, 'passed');
  assert.equal(existsSync(familiesFile(home)), false);
});

test('t.router.switch_on_limit: N2 a PROMPT_ERROR after started whose agent text ends usage limit reached is limited_task, a switch', async () => {
  const first = { status: 502, code: 'PROMPT_ERROR', error: 'the agent reported an error', started: true, text: LONG_WORK + 'usage limit reached' };
  const { res, plans, home } = await go({ attempts: [first, {}] });
  assert.equal(res.attempts[0].outcome, 'limited_task');
  assert.deepEqual(plans.map((p) => [p.agent, p.size]), [['claude', 'medium'], ['antigravity', 'medium']]);
  assert.equal(res.limit_starts, 1);
  assert.equal(existsSync(familiesFile(home)), false);
});

// ---------------------------------------------------------------- t.router.limit_not_failure

test('t.router.limit_not_failure: a limited start adds nothing to judged and never moves the size', async () => {
  const { res, plans } = await go({ attempts: [{ ...NOTHING, text: 'usage limit reached' }, {}] }, { size: 'small' });
  assert.deepEqual(plans.map((p) => p.size), ['small', 'small']);
  assert.deepEqual(plans.map((p) => p.agent), ['antigravity', 'claude']);
  assert.equal(res.attempts[0].judged, false);
  assert.equal(res.judged, 1, 'only the second attempt is judged');
  assert.equal(res.starts, 2);
});

test('t.router.limit_not_failure: the ledger line of a limited start says limited and judged false', async () => {
  const { res, home } = await go({ attempts: [{ ...NOTHING, text: 'usage limit reached' }, {}] });
  const lines = ledgerLinesOf(home, res.taskId);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].outcome, 'limited');
  assert.equal(lines[0].judged, false);
  assert.equal(lines[0].family, 'claude');
});

test('t.router.limit_not_failure: with two families two limits give all limited, not a failure', async () => {
  const lim = { ...NOTHING, text: 'usage limit reached' };
  const { res, fake, text } = await go({ attempts: [lim, lim] });
  assert.equal(fake.requests.length, 2);
  assert.equal(res.outcome, 'all_limited');
  assert.equal(res.status, 'stopped');
  assert.equal(res.judged, 0);
  assert.equal(res.limit_starts, 2);
  assert.doesNotMatch(text, /check still fails|did not finish/);
});

// ---------------------------------------------------------------- t.router.limit_not_text

test('t.router.limit_not_text: a max_tokens run whose quota exceeded lies more than 300 characters before its end goes one size up and marks nothing', async () => {
  const body = 'The quota exceeded message in the old build log was a red herring. ' + FILLER.repeat(8);
  assert.ok(body.length - body.indexOf('quota') > 300, 'the hit lies more than 300 characters before the end');
  const { res, plans, home } = await go({ attempts: [{ stopReason: 'max_tokens', text: body }, {}] }, { size: 'small' });
  assert.equal(res.attempts[0].outcome, 'not_finished');
  assert.deepEqual(plans.map((p) => p.size), ['small', 'medium']);
  assert.equal(res.limit_starts, 0);
  assert.deepEqual(readMarks(home, NOW), {});
  assert.equal(existsSync(familiesFile(home)), false);
});

test('t.router.limit_not_text: a long end_turn run that changed files and says I added a rate limit is not a limit', async () => {
  const body = 'I added a rate limit to the upload helper and a test for it. ' + FILLER.repeat(10);
  const { res, home } = await go({ attempts: [{ text: body }] });
  assert.equal(res.attempts[0].outcome, 'unchecked');
  assert.equal(res.limit_starts, 0);
  assert.deepEqual(readMarks(home, NOW), {});
  assert.equal(limitHit('I added a rate limit', loadLimitPatterns()).hit, false);
});

test('t.router.limit_not_text: an auth refusal please log in is refused, not limited', async () => {
  const { res, fake, home } = await go({ attempts: [{ status: 502, code: 'SESSION_REFUSED', error: 'please log in', started: false }] });
  assert.equal(res.outcome, 'refused');
  assert.equal(fake.requests.length, 1, 'no switch');
  assert.equal(res.limit_starts, 0);
  assert.deepEqual(readMarks(home, NOW), {});
});

test('t.router.limit_not_text: an AGENT_EXITED whose stderr says 429 is refused', async () => {
  const { res, fake, home } = await go({ attempts: [{ status: 502, code: 'AGENT_EXITED', error: 'the agent exited; stderr: Error 429 Too Many Requests', started: false }] });
  assert.equal(res.outcome, 'refused');
  assert.equal(fake.requests.length, 1);
  assert.deepEqual(readMarks(home, NOW), {});
  assert.deepEqual(limitText({ code: 'AGENT_EXITED', error: 'stderr: Error 429', started: false, text: '' }), { kind: null, text: null });
});

test('t.router.limit_not_text: listening on port 14290 and line 429 never match the 429 pattern', () => {
  const p = loadLimitPatterns();
  for (const t of ['listening on port 14290', 'the test fails at line 429 of parser.mjs', 'renamed item 4290 in the report', '429']) {
    assert.equal(limitHit(t, p).hit, false, t);
  }
  for (const t of ['Error 429 Too Many Requests', 'HTTP status: 429', 'got 429 too many requests', 'rate limit exceeded', 'Rate limit was hit', 'quota exhausted for today', 'your limit will reset soon', 'RESOURCE_EXHAUSTED', 'usage limit reached']) {
    assert.equal(limitHit(t, p).hit, true, t);
  }
});

test('t.router.limit_not_text: a limit message with no time gives now + 5 h, source default 5 h', () => {
  assert.deepEqual(parseResetTime('usage limit reached', { now: NOW(), zone: ZONE }), { until: '2026-11-24T09:30:00.000Z', source: 'default 5 h' });
  assert.deepEqual(parseResetTime('Error 429 Too Many Requests', { now: NOW(), zone: 'America/Los_Angeles' }), { until: '2026-11-24T09:30:00.000Z', source: 'default 5 h' });
});

test('t.router.limit_not_text: resets at 9am seen at 22:00 gives 09:00 the next day', () => {
  // 22:00 in Kolkata on 2026-11-24 is 16:30 UTC; 22:00 in Los Angeles on 2026-11-24 is 06:00 UTC on the 25th (PST).
  assert.deepEqual(parseResetTime('usage limit reached, resets at 9am', { now: new Date(Date.UTC(2026, 10, 24, 16, 30)), zone: ZONE }), { until: '2026-11-25T03:30:00.000Z', source: 'its message' });
  assert.deepEqual(parseResetTime('usage limit reached, resets at 9am', { now: new Date(Date.UTC(2026, 10, 25, 6, 0)), zone: 'America/Los_Angeles' }), { until: '2026-11-25T17:00:00.000Z', source: 'its message' });
});

test('t.router.limit_not_text: the parser reads 5pm, 17:00, in 2 hours and an ISO time in the given zone, and limitText picks one narrow text', () => {
  const now = NOW();
  assert.equal(parseResetTime('resets at 5pm', { now, zone: ZONE }).until, '2026-11-24T11:30:00.000Z');
  assert.equal(parseResetTime('resets at 17:00', { now, zone: ZONE }).until, '2026-11-24T11:30:00.000Z');
  // 04:30 UTC is 20:30 on 2026-11-23 in Los Angeles; 17:00 there has passed, so the next day.
  assert.equal(parseResetTime('resets at 5pm', { now, zone: 'America/Los_Angeles' }).until, '2026-11-25T01:00:00.000Z');
  assert.deepEqual(parseResetTime('try again in 2 hours', { now, zone: ZONE }), { until: '2026-11-24T06:30:00.000Z', source: 'its message' });
  assert.equal(parseResetTime('limit will reset at 2026-11-24T18:00:00Z', { now, zone: ZONE }).until, '2026-11-24T18:00:00.000Z');
  // limitText: text 2 only under 600 characters; text 3 is the last 300 characters only; text 1 the error only.
  assert.equal(limitText({ stopReason: 'end_turn', noChange: true, text: 'x'.repeat(700) }).kind, null);
  assert.deepEqual(limitText({ stopReason: 'end_turn', noChange: true, text: 'usage limit reached' }), { kind: 'text2', text: 'usage limit reached' });
  const long = 'a'.repeat(500) + 'b'.repeat(300);
  assert.deepEqual(limitText({ stopReason: 'max_tokens', noChange: false, text: long }), { kind: 'text3', text: 'b'.repeat(300) });
  assert.deepEqual(limitText({ stopReason: 'end_turn', noChange: false, checkFailed: true, text: long }), { kind: 'text3', text: 'b'.repeat(300) });
  assert.deepEqual(limitText({ code: 'SESSION_REFUSED', error: 'please log in', started: false, text: '' }), { kind: 'text1', text: 'please log in' });
  assert.deepEqual(limitText({ code: 'PROMPT_ERROR', error: 'generic', started: true, text: long }), { kind: 'text3', text: 'b'.repeat(300) });
  assert.equal(limitText({ stopReason: 'end_turn', noChange: false, text: 'done' }).kind, null);
});

// ---------------------------------------------------------------- t.router.all_limited

test("t.router.all_limited: when every family is limited nothing starts and the stop names each back time and its source", async () => {
  const r = routerDeps({ attempts: [] });
  await markLimited(r.home, 'claude', '2026-11-24T11:30:00.000Z', 'its message');
  await markLimited(r.home, 'antigravity', '2026-11-24T14:00:00.000Z', 'default 5 h');
  r.deps.zone = ZONE;
  const res = await runTask({ task: TASK, assignee: 'priya', folder: r.folder, size: 'medium', mode: 'auto' }, r.deps);
  const text = res.lines.join('\n');
  assert.equal(r.fake.requests.length, 0, 'nothing starts');
  assert.equal(res.starts, 0);
  assert.equal(res.outcome, 'all_limited');
  assert.equal(res.status, 'stopped');
  assert.match(text, /stopped: every agent you connected is at its limit\./);
  assert.ok(text.includes('claude back about 17:00 (its message)'), text);
  assert.ok(text.includes('antigravity back about 19:30 (default 5 h'), text);
  assert.ok(text.includes('scarloop agents run --resume ' + res.taskId), text);
});

test('t.router.all_limited: N1 every family skipped by limited_task stops with the N1 line and marks nothing', async () => {
  const tail = { stopReason: 'max_tokens', text: LONG_WORK + 'usage limit reached' };
  const { res, fake, home, text } = await go({ attempts: [tail, tail] });
  assert.equal(fake.requests.length, 2);
  assert.deepEqual(res.attempts.map((a) => a.outcome), ['limited_task', 'limited_task']);
  assert.equal(res.outcome, 'all_limited');
  assert.equal(res.judged, 0);
  assert.equal(res.limit_starts, 2);
  assert.ok(text.includes('stopped: each of your agents ended on what looks like a limit in this task. Nothing was marked. Try: scarloop agents run --resume ' + res.taskId), text);
  assert.equal(existsSync(familiesFile(home)), false);
});

// ---------------------------------------------------------------- t.router.resume_after_reset

/** A task stopped with both families limited: claude until 17:00 IST (its message), antigravity until 15:00 IST (default). */
async function stoppedTask() {
  const first = await go({ attempts: [
    { status: 502, code: 'PROMPT_ERROR', error: 'usage limit reached, resets at 5pm', started: false },
    { status: 502, code: 'SESSION_REFUSED', error: 'Error 429 Too Many Requests', started: false },
  ] });
  assert.equal(first.res.outcome, 'all_limited', first.text);
  return first;
}

async function resume(first, attempts, now) {
  const r = routerDeps({ attempts, home: first.home, folder: first.folder });
  r.deps.zone = ZONE;
  r.deps.now = now;
  const res = await runTask({ task: TASK, resume: first.res.taskId, assignee: 'priya', folder: first.folder, size: 'medium', mode: 'auto' }, r.deps);
  return { ...r, res };
}

test('t.router.resume_after_reset: resume before any reset starts nothing', async () => {
  const first = await stoppedTask();
  const again = await resume(first, [{}], NOW);
  assert.equal(again.fake.requests.length, 0);
  assert.equal(again.res.outcome, 'all_limited');
});

test("t.router.resume_after_reset: after claude's limited-until time has passed resume starts on claude at the saved size", async () => {
  const first = await stoppedTask();
  // 12:00 UTC is 17:30 IST: claude (until 17:00 IST) is back, antigravity (until 15:00 IST) is back too; claude is first at medium.
  const again = await resume(first, [{}], at('2026-11-24T12:00:00.000Z'));
  assert.equal(again.fake.requests.length, 1);
  assert.equal(again.plans[0].agent, 'claude');
  assert.equal(again.plans[0].size, 'medium');
});

test('t.router.resume_after_reset: after unlimit antigravity resume may start on antigravity', async () => {
  const first = await stoppedTask();
  await unlimit(first.home, 'antigravity', NOW);
  assert.equal(readMarks(first.home, NOW).antigravity, undefined);
  assert.ok(readMarks(first.home, NOW).claude, 'claude is still limited');
  const again = await resume(first, [{}], NOW);
  assert.equal(again.fake.requests.length, 1);
  assert.equal(again.plans[0].agent, 'antigravity');
  assert.equal(again.plans[0].size, 'medium');
  const ledger = readFileSync(join(first.home, 'ledger.jsonl'), 'utf8');
  assert.match(ledger, /"kind":"unlimit"/);
});

// ---------------------------------------------------------------- t.router.usage_estimate_label

// NOW is 10:00 IST on 2026-11-24. Line 1 and 2: within the last 5 h. Line 3: today (01:30 IST) but not the last 5 h.
// Line 4: yesterday in IST (22:30 on the 23rd), in neither column.
const LEDGER = [
  { at: '2026-11-24T03:00:00.000Z', task: 't-0001', family: 'claude', model: 'cl-mid', started: true, minutes: 14, sent: 1000, received: 2001, outcome: 'unchecked' },
  { at: '2026-11-24T03:30:00.000Z', task: 't-0001', family: 'claude', model: 'cl-mid', started: true, minutes: 2, sent: 10, received: 1, outcome: 'limited' },
  { at: '2026-11-23T20:00:00.000Z', task: 't-0002', family: 'claude', model: 'cl-mid', started: true, minutes: 5, sent: 400, received: 401, outcome: 'passed' },
  { at: '2026-11-23T17:00:00.000Z', task: 't-0003', family: 'antigravity', model: 'gem-low', started: true, minutes: 3, sent: 40, received: 40, outcome: 'passed' },
  { kind: 'unlimit', family: 'antigravity', at: '2026-11-24T04:00:00.000Z' },
];
const MARKS = { claude: { until: '2026-11-24T11:30:00.000Z', source: 'its message' } };

test('t.router.usage_estimate_label: every number carries estimate and the token column says a lower bound', () => {
  const out = usageReport(LEDGER, MARKS, { now: NOW(), zone: ZONE });
  const lines = out.split('\n').filter((l) => l.trim());
  const rows = lines.filter((l) => /^(claude|antigravity)\s/.test(l));
  assert.equal(rows.length, 2, out);
  for (const row of rows) {
    const cells = [...row.matchAll(/\d[\d,]*\s+run/g)];
    assert.equal(cells.length, 2, 'two cells (last 5 h, today): ' + row);
    const toks = [...row.matchAll(/about (\d+) tokens \(estimate, a lower bound\)/g)];
    assert.equal(toks.length, 2, 'each token number is labelled: ' + row);
    for (const piece of row.split(/\(estimate, a lower bound\)/).slice(0, -1)) {
      assert.match(piece, /\d/, 'a cell ends in the label');
    }
    assert.doesNotMatch(row.split(/\(estimate, a lower bound\)/).at(-1), /\d/, 'no number after the last label: ' + row);
  }
  assert.ok(lines.some((l) => l.startsWith('limits:') && l.includes('claude limited until 17:00 (its message)') && l.includes('antigravity ok')), out);
});

test('t.router.usage_estimate_label: tokens equal ceil(chars / 4) per start on scripted ledgers', () => {
  const out = usageReport(LEDGER, MARKS, { now: NOW(), zone: ZONE });
  const claude = out.split('\n').find((l) => /^claude\s/.test(l) && l.includes('cl-mid'));
  assert.ok(claude, out);
  const toks = [...claude.matchAll(/about (\d+) tokens/g)].map((m) => Number(m[1]));
  // last 5 h: ceil(3001/4) + ceil(11/4) = 751 + 3; today adds ceil(801/4) = 201.
  assert.deepEqual(toks, [754, 955]);
  assert.match(claude, /2 runs/);
  assert.match(claude, /3 runs/);
  const ag = out.split('\n').find((l) => /^antigravity\s/.test(l));
  assert.ok(ag, out);
  assert.deepEqual([...ag.matchAll(/about (\d+) tokens/g)].map((m) => Number(m[1])), [0, 0], 'yesterday is in neither column');
});

test('t.router.usage_estimate_label: no line says left and none says reported by the agent', () => {
  for (const zone of [ZONE, 'America/Los_Angeles', 'UTC']) {
    const out = usageReport(LEDGER, MARKS, { now: NOW(), zone });
    assert.doesNotMatch(out, /\bleft\b/i, zone);
    assert.doesNotMatch(out, /reported by the agent/i, zone);
    assert.match(out, /estimate/, zone);
  }
});
