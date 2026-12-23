// The "rules:" line under each chat reply: what the front-door rules derived, in plain words. Every assertion is on
// plain text (color:false) or structured fields, never on escape codes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderCompact, rulesLine } from '../src/ui.mjs';
import { settingsStore } from '../src/compact.mjs';
import { applySetting } from '../src/providers.mjs';
import { createFrontDoor } from '../src/front-door.mjs';
import { ASK, TALK_GOAL, doorSetup } from './front-helpers.mjs';

const P_TALK = { rule: 'P-talk', clauses: 39, us: 9.5 };
const talkFront = { verdict: 'plan', kind: 'talk', why: null, goal: TALK_GOAL, blocked: [], unavailable: [], chainInfo: P_TALK };
const needOf = (facet) => ({ facet, why: 'needed', reach: 'files', effect: 'write', account: false, by: [] });
const workGoal = { v: 1, kind: 'work', summary: 'edit and test', needs: [needOf('edit_code'), needOf('run_tests')], success: [] };

test('rules line: a talk plan says answer only, no tools, with the rule, the rule count and the time', () => {
  const l = rulesLine(talkFront);
  assert.ok(l.startsWith('rules: '), l);
  assert.ok(l.includes('answer only, no tools'), l);
  assert.ok(l.includes('P-talk'), l);
  assert.ok(l.includes('39 rules'), l);
  assert.ok(l.includes('0.01 ms'), l);
  assert.ok(l.length <= 110, 'short: ' + l.length);
});

test('rules line: a work plan names both needs and says go ahead; no timing when us is null', () => {
  const l = rulesLine({ verdict: 'plan', kind: 'work', goal: workGoal, blocked: [], unavailable: [], chainInfo: { rule: 'P-work-ok', clauses: 39, us: null } });
  assert.ok(l.includes('edit_code') && l.includes('run_tests'), l);
  assert.ok(l.includes('go ahead'), l);
  assert.ok(l.includes('P-work-ok'), l);
  assert.ok(!l.includes(' ms'), l);
});

test('rules line: a plan with one of two needs blocked never says "all ready" and names the blocked facet as not ready', () => {
  const l = rulesLine({ verdict: 'plan', kind: 'work', goal: workGoal, blocked: ['run_tests'], unavailable: [], chainInfo: { rule: 'P-some-sat', clauses: 39, us: 10 } });
  assert.ok(!l.includes('all ready'), l);
  assert.ok(l.includes('not ready: run_tests'), l);
  assert.ok(l.includes('edit_code'), l);
  assert.ok(l.includes('the rest go ahead'), l);
  assert.ok(l.length <= 110, 'short: ' + l.length);
});

test('rules line: an unavailable tool on a plan is named as not ready; nothing blocked says ready, never "all"', () => {
  const u = rulesLine({ verdict: 'plan', kind: 'work', goal: workGoal, blocked: [], unavailable: [{ id: 'run_tests' }], chainInfo: { rule: 'P-some-sat', clauses: 39, us: 10 } });
  assert.ok(u.includes('not ready: run_tests'), u);
  const ok = rulesLine({ verdict: 'plan', kind: 'work', goal: workGoal, blocked: [], unavailable: [], chainInfo: { rule: 'P-some-sat', clauses: 39, us: 10 } });
  assert.ok(ok.includes('→ ready → go ahead'), ok);
  assert.ok(!ok.includes('all'), ok);
});

test('rules line: a work plan with no needs says no tools named, go ahead', () => {
  const l = rulesLine({ verdict: 'plan', kind: 'work', goal: { ...workGoal, needs: [] }, blocked: [], unavailable: [], chainInfo: { rule: 'P-no-needs', clauses: 39, us: 10 } });
  assert.ok(l.startsWith('rules: work, no tools named → go ahead'), l);
});

test('rules line: a cannot names what was not found and the refusal', () => {
  const l = rulesLine({ verdict: 'cannot', kind: 'work', goal: { ...workGoal, needs: [needOf('mail_send')] }, blocked: ['mail_send'], unavailable: [], chainInfo: { rule: 'P-cannot', clauses: 39, us: 20 } });
  assert.ok(l.includes('not found: mail_send'), l);
  assert.ok(l.includes('refused'), l);
  assert.ok(l.includes('0.02 ms'), l);
});

test('rules line: a skipped door says not run with a plain reason; an unknown says could not decide; no front is null', () => {
  assert.equal(rulesLine({ verdict: 'skip', why: 'short_followup' }), 'rules: not run (short follow-up)');
  assert.equal(rulesLine({ verdict: 'unknown', why: 'timeout' }), 'rules: could not decide (writer timeout)');
  assert.equal(rulesLine(null), null);
  assert.equal(rulesLine(undefined), null);
  // Model text is made safe: no control characters reach the terminal.
  assert.ok(!/[\u0000-\u001f]/.test(rulesLine({ ...talkFront, chainInfo: { rule: 'P-\u001b[31mx', clauses: 1, us: 1 } })));
});

test('renderCompact: the rules line is shown by default, hidden with rulesLine:false, absent without a front', () => {
  const body = { state: 'NO_EFFECTS', answer: '4', toolCalls: [], front: talkFront };
  const on = renderCompact(body, { color: false }, { answerShown: true });
  assert.ok(on.split('\n').some((l) => l.trim() === rulesLine(talkFront)), on);
  const off = renderCompact(body, { color: false }, { answerShown: true, rulesLine: false });
  assert.ok(!off.includes('rules:'), off);
  const none = renderCompact({ state: 'NO_EFFECTS', answer: '4', toolCalls: [] }, { color: false }, { answerShown: true });
  assert.ok(!none.includes('rules:'), none);
});

test('settings: rulesLine round-trips as on|off, a bad value is dropped, and settings rules-line off saves it', () => {
  const home = mkdtempSync(join(tmpdir(), 'scarloop-rules-line-'));
  const st = settingsStore(home);
  assert.equal(st.load().rulesLine, undefined, 'unset by default (on)');
  assert.ok(st.save({ rulesLine: 'off' }));
  assert.equal(st.load().rulesLine, 'off');
  writeFileSync(st.file, JSON.stringify({ rulesLine: 'maybe' }));
  assert.equal(st.load().rulesLine, undefined, 'a bad value is ignored');
  const r = applySetting(['rules-line', 'off'], { settings: st, windows: null, runtime: null });
  assert.equal(r.ok, true, r.line);
  assert.match(r.line, /rules line off/);
  assert.equal(st.load().rulesLine, 'off');
  assert.equal(applySetting(['rules-line'], { settings: st, windows: null, runtime: null }).line, 'rules line off');
  const bad = applySetting(['rules-line', 'maybe'], { settings: st, windows: null, runtime: null });
  assert.equal(bad.ok, false);
  assert.equal(bad.line, 'settings rules-line [on|off]');
});

test('front door: chainInfo carries the chain\'s rule, clauses and time; a missing trace gives nulls', async () => {
  const facts = { tools: [], coding: [], mcp: [], canWrite: true, writable: true, mode: 'auto', acp: [], connectors: [] };
  const provider = { name: 'scripted', chat: async () => ({ content: JSON.stringify(TALK_GOAL), toolCalls: [], finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'scripted' }) };
  const chk = { states: [], unverified: [], unknownIds: [], mismatch: [] };
  const door = (out) => createFrontDoor({ now: () => 1, dataDir: mkdtempSync(join(tmpdir(), 'scarloop-rl-door-')), scan: () => ({ ok: true }),
    chain: { run: async () => out } });
  const a = await door({ verdict: 'plan', rule: 'P-talk', chk, trace: { program: { clauses: 39 }, us: { datalog: 7, zen: 2.5 } }, write: { ok: true } })
    .run({ prompt: ASK, facts, provider });
  assert.equal(a.verdict, 'plan');
  assert.deepEqual(a.chainInfo, { rule: 'P-talk', clauses: 39, us: 9.5 });
  const b = await door({ verdict: 'plan', chk, write: { ok: true } }).run({ prompt: ASK, facts, provider });
  assert.deepEqual(b.chainInfo, { rule: null, clauses: null, us: null });
});

test('front door through the real harness and chain: body.front.chainInfo names a rule and a positive clause count', async (t) => {
  const c = await doorSetup({ door: [TALK_GOAL] });
  t.after(() => c.stop());
  const r = await c.stream(ASK, { task: ASK });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.front?.verdict, 'plan', JSON.stringify(r.body.front));
  const ci = r.body.front.chainInfo;
  assert.ok(ci, 'chainInfo reaches body.front: ' + JSON.stringify(r.body.front));
  assert.equal(typeof ci.rule, 'string');
  assert.ok(ci.rule.length > 0);
  assert.ok(Number.isInteger(ci.clauses) && ci.clauses > 0, 'clauses: ' + ci.clauses);
  assert.ok(rulesLine(r.body.front).includes(ci.rule));
});
