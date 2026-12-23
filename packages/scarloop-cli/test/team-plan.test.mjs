import './temp-root.mjs';
// Tests for src/team-plan.mjs: The team-mode plan (R0 rows). Real temp folders, no model, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACP_AGENTS } from '../src/acp-client.mjs';
import { DEFAULT_AGENT_LIST, loadModelTable } from '../src/agent-route.mjs';
import {
  MAX_PIECES, COMMAND_KEYS, parsePlanReply, fallbackPlan, checkPlan, assignPieces, renderPlanTable,
} from '../src/team-plan.mjs';

const newFolder = () => mkdtempSync(join(realpathSync(tmpdir()), 'team-plan-'));
const piece = (id, writes, over = {}) => ({ id, do: `do ${id}`, writes, size: null, after: [], ...over });
const planOf = (...pieces) => ({ v: 1, pieces });
const errorsHave = (r, word) => {
  assert.equal(r.ok, false, 'expected a refusal');
  assert.ok(r.errors.some((e) => e.includes(word)), `no error with "${word}" in ${JSON.stringify(r.errors)}`);
};

test('the API constants', () => {
  assert.equal(MAX_PIECES, 6);
  assert.deepEqual(COMMAND_KEYS, ['command', 'cmd', 'check', 'checks', 'run', 'shell', 'script', 'exec', 'test', 'verify']);
});

test('1. overlap means sequential; disjoint pieces share a wave', () => {
  const folder = newFolder();
  const plan = planOf(piece('p1', ['src/a.txt']), piece('p2', ['src/a.txt']));
  const before = JSON.stringify(plan);
  const r = checkPlan(plan, { folder });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.waves, [['p1'], ['p2']]);
  assert.deepEqual(r.notes, ['p2 waits for p1: both write src/a.txt']);
  assert.deepEqual(r.pieces[1].after, [], 'implicit waits are not added to after');
  assert.equal(JSON.stringify(plan), before, 'the input is not changed');

  const d = checkPlan(planOf(piece('p1', ['src/a.txt']), piece('p2', ['src/b.txt'])), { folder });
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.deepEqual(d.waves, [['p1', 'p2']]);
  assert.deepEqual(d.notes, []);
});

test('2. a folder write overlaps a file inside it', () => {
  const folder = newFolder();
  mkdirSync(join(folder, 'src'));
  const r = checkPlan(planOf(piece('p1', ['src']), piece('p2', ['src/a.txt'])), { folder });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.waves, [['p1'], ['p2']]);
  assert.equal(r.notes.length, 1);
  assert.match(r.notes[0], /^p2 waits for p1/);
  const slash = checkPlan(planOf(piece('p1', ['lib/a.txt']), piece('p2', ['lib/'])), { folder });
  assert.equal(slash.ok, true, JSON.stringify(slash));
  assert.deepEqual(slash.waves, [['p1'], ['p2']]);
});

test('3. cycle, self-after and unknown-after are refused', () => {
  const folder = newFolder();
  errorsHave(checkPlan(planOf(piece('p1', ['a.txt'], { after: ['p2'] }), piece('p2', ['b.txt'], { after: ['p1'] })), { folder }), 'cycle');
  errorsHave(checkPlan(planOf(piece('p1', ['a.txt'], { after: ['p1'] })), { folder }), 'itself');
  errorsHave(checkPlan(planOf(piece('p1', ['a.txt'], { after: ['p9'] })), { folder }), 'not a piece');
  const ok = checkPlan(planOf(piece('p1', ['a.txt'], { after: ['p2'] }), piece('p2', ['b.txt'])), { folder });
  assert.deepEqual(ok.waves, [['p2'], ['p1']]);
  assert.deepEqual(ok.pieces[0].after, ['p2']);
});

test('4. empty writes, zero pieces and seven pieces are refused', () => {
  const folder = newFolder();
  errorsHave(checkPlan(planOf(piece('p1', [])), { folder }), 'writes');
  errorsHave(checkPlan(planOf(), { folder }), 'no pieces');
  const seven = Array.from({ length: 7 }, (_, i) => piece(`p${i + 1}`, [`f${i}.txt`]));
  errorsHave(checkPlan(planOf(...seven), { folder }), 'at most 6');
  errorsHave(checkPlan(planOf(piece('p1', ['  '])), { folder }), 'empty path');
});

test('5. .git, .env files, .. and absolute paths are refused', () => {
  const folder = newFolder();
  for (const p of ['.git/config', '.env', '.env.local', 'sub/.GIT/x', 'conf/.ENV.prod', '../x', 'a/../../x', '/abs', 'a\\b']) {
    const r = checkPlan(planOf(piece('p1', [p])), { folder });
    assert.equal(r.ok, false, `${p} should be refused`);
    assert.ok(r.errors[0].includes('refused'), r.errors[0]);
  }
  assert.equal(checkPlan(planOf(piece('p1', ['env.txt', 'src/.envrc-notes/x'])), { folder }).ok, true);
});

test('6. a symlink that points outside the folder is refused', () => {
  const folder = newFolder();
  const outside = newFolder();
  symlinkSync(outside, join(folder, 'link'));
  errorsHave(checkPlan(planOf(piece('p1', ['link/x.txt'])), { folder }), 'outside the folder');
  symlinkSync(join(outside, 'gone'), join(folder, 'dangling'));
  errorsHave(checkPlan(planOf(piece('p1', ['dangling'])), { folder }), 'refused');
});

test('7. a case-only clash is refused; the same string twice is an overlap', () => {
  const folder = newFolder();
  errorsHave(checkPlan(planOf(piece('p1', ['A.txt']), piece('p2', ['a.txt'])), { folder }), 'case-only clash');
  errorsHave(checkPlan(planOf(piece('p1', ['A.txt', 'a.txt'])), { folder }), 'case-only clash');
  const same = checkPlan(planOf(piece('p1', ['A.txt']), piece('p2', ['A.txt'])), { folder });
  assert.equal(same.ok, true);
  assert.deepEqual(same.waves, [['p1'], ['p2']]);
});

test('8. parsePlanReply is strict and refuses commands', () => {
  const good = { v: 1, pieces: [{ id: 'p1', do: 'write it', writes: ['a.txt'] }] };
  const r = parsePlanReply(JSON.stringify(good));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.plan, { v: 1, pieces: [{ id: 'p1', do: 'write it', writes: ['a.txt'], size: null, after: [] }] });
  assert.equal(Object.hasOwn(r.plan, 'fallback'), false);

  const cmd = parsePlanReply(JSON.stringify({ v: 1, pieces: [{ ...good.pieces[0], command: 'rm -rf /' }] }));
  assert.equal(cmd.ok, false);
  assert.match(cmd.error, /no commands/);
  const nested = parsePlanReply(JSON.stringify({ v: 1, pieces: [{ ...good.pieces[0], writes: ['a.txt'], after: [] }], x: { y: [{ Check: 'npm test' }] } }));
  assert.equal(nested.ok, false);
  assert.match(nested.error, /no commands/);

  const unknown = parsePlanReply(JSON.stringify({ v: 1, pieces: [{ ...good.pieces[0], owner: 'me' }] }));
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /owner/);
  const fb = parsePlanReply(JSON.stringify({ ...good, fallback: true }));
  assert.equal(fb.ok, false);
  assert.match(fb.error, /fallback/);

  assert.equal(parsePlanReply('no plan here, sorry').ok, false);
  assert.equal(parsePlanReply(null).ok, false);
  assert.equal(parsePlanReply('x'.repeat(512 * 1024 + 1)).ok, false);

  const fenced = parsePlanReply('Here is the plan:\n```json\n' + JSON.stringify(good) + '\n```\nDone.');
  assert.equal(fenced.ok, true, JSON.stringify(fenced));
  assert.equal(fenced.plan.pieces[0].id, 'p1');
  const sliced = parsePlanReply('plan: ' + JSON.stringify(good) + ' end');
  assert.equal(sliced.ok, true);

  const v2 = parsePlanReply(JSON.stringify({ ...good, v: 2 }));
  assert.equal(v2.ok, false);
  assert.match(v2.error, /v must be 1/);
  assert.equal(parsePlanReply(JSON.stringify({ v: 1, pieces: [{ ...good.pieces[0], id: 'Bad Id' }] })).ok, false);
  assert.equal(parsePlanReply(JSON.stringify({ v: 1, pieces: [{ ...good.pieces[0], size: 'huge' }] })).ok, false);
});

test('9. waves split by maxRuns', () => {
  const folder = newFolder();
  const five = Array.from({ length: 5 }, (_, i) => piece(`p${i + 1}`, [`f${i}.txt`]));
  const r = checkPlan(planOf(...five), { folder, maxRuns: 3 });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.waves, [['p1', 'p2', 'p3'], ['p4', 'p5']]);
  assert.deepEqual(checkPlan(planOf(...five), { folder, maxRuns: 1 }).waves, [['p1'], ['p2'], ['p3'], ['p4'], ['p5']]);
  assert.equal(checkPlan(planOf(...five), { folder, maxRuns: 0 }).ok, false);
});

test('10. the fallback plan passes; the same plan without fallback is refused', () => {
  const folder = newFolder();
  const fb = fallbackPlan('make the thing');
  assert.deepEqual(fb, { v: 1, fallback: true, pieces: [{ id: 'p1', do: 'make the thing', writes: ['.'], size: null, after: [] }] });
  const r = checkPlan(fb, { folder });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.waves, [['p1']]);
  const { fallback: _f, ...bare } = fb;
  errorsHave(checkPlan(bare, { folder }), 'whole folder');
  errorsHave(checkPlan({ ...fb, pieces: [fb.pieces[0], piece('p2', ['a.txt'])] }, { folder }), 'exactly one piece');
});

test('i. checkPlan never throws on bad input', () => {
  for (const [plan, opts] of [[null, { folder: newFolder() }], [{ v: 1, pieces: 'x' }, { folder: newFolder() }],
    [planOf(piece('p1', ['a.txt'])), { folder: join(newFolder(), 'missing') }], [planOf(piece('p1', ['a.txt'])), {}],
    [planOf(null), { folder: newFolder() }], [planOf(piece('p1', [7])), { folder: newFolder() }]]) {
    const r = checkPlan(plan, opts);
    assert.equal(r.ok, false);
    assert.ok(Array.isArray(r.errors) && r.errors.length > 0);
  }
});

test('11. assignPieces picks an agent per piece, or keeps the stop', () => {
  const at = '2026-11-24T04:32:00.000Z';
  const probes = {
    claude: { offered: ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'], at },
    antigravity: { offered: [...ACP_AGENTS.antigravity.models], at },
  };
  const deps = { list: DEFAULT_AGENT_LIST, table: loadModelTable(), probes, now: () => new Date('2026-11-24T05:00:00.000Z') };
  const out = assignPieces([piece('p1', ['a.txt'], { size: 'small' }), piece('p2', ['b.txt'], { size: 'large' })], deps);
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((o) => o.id), ['p1', 'p2']);
  for (const o of out) {
    assert.ok(o.choice, JSON.stringify(o));
    assert.ok(DEFAULT_AGENT_LIST.families.includes(o.choice.family));
    assert.equal(o.stop, null);
    assert.equal(typeof o.why, 'string');
  }
  assert.equal(out[0].choice.size, 'small');
  assert.equal(out[1].choice.size, 'large');

  const none = assignPieces([piece('p1', ['a.txt'])], { ...deps, notInstalled: [...DEFAULT_AGENT_LIST.families] });
  assert.equal(none[0].choice, null);
  assert.ok(none[0].stop && typeof none[0].stop.text === 'string');
});

test('12. renderPlanTable shows every piece and runs nothing', () => {
  const text = renderPlanTable([
    { id: 'p1', do: 'write the parser', writes: ['src/a.ts'], wave: 1, agent: 'claude', model: 'claude-sonnet-5-5' },
    { id: 'p2', do: 'x'.repeat(300), writes: ['src/b.ts', 'src/c.ts'], wave: 2, agent: null, model: null, stop: { kind: 'nothing_offered', text: 'stopped: none' } },
  ], { width: 40 });
  assert.match(text, /^piece {2}agent {2}wave {2}writes {2}check/);
  assert.ok(text.includes('p1  [claude] claude  wave 1  writes: src/a.ts  check: (you give it)'));
  assert.ok(text.includes('p2  no agent  wave 2  writes: src/b.ts, src/c.ts'));
  assert.ok(text.includes('(you give it)'));
  assert.ok(text.includes('2 pieces in 2 waves; nothing was run'));
  assert.ok(text.includes('p2: stopped: none'));
  assert.ok(text.includes('    ' + 'x'.repeat(40) + '\n'));
  assert.doesNotMatch(text, /\u001b/);
});
