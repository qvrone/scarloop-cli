// X7b X9 X9b X10: the capture, the gap detector, the modes, the golden lines.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readdirSync, rmSync, statSync } from 'node:fs';
import { CODE_GOAL, CODE_TASK, M1, M1_GOAL, doorSetup, door, goalOf, jsonl, join, load, main, makeDeps, mkChain, mkdirSync, mkdtempSync, need, read, readFileSync, root, runOn, tmpdir, writeFileSync } from './front-chain-helpers.mjs';

const tf = (c) => join(c.paths.dataDir, 'front-chain', 'front-chain.jsonl');
const KEYS = 'v at runId hash lm facts derived input table program engine verdict rule rule_trace say rule_ok us'.split(' ');
const fx = {};
after(() => fx.c?.stop());
const three = async () => (fx.c ??= await (async () => {
  const c = await doorSetup({ door: [CODE_GOAL, M1_GOAL, 'not json', 'not json'], deps: { acpAgents: {} } });
  for (const p of [CODE_TASK, M1, 'please summarize the notes again for me today']) await c.stream(p, { task: p });
  return c;
})());

test('X9 Z21 Z22 no-header: exactly one line per request that reached the chain', async () => {
  const c = await three(); const tr = jsonl(tf(c)); const ev = c.events().filter((e) => e.traced);
  assert.equal(tr.length, 3, 'lines != chain.run calls'); assert.equal(ev.length, 3);
  assert.deepEqual(tr.map((l) => l.runId).sort(), ev.map((e) => e.runId).sort());
  for (const l of tr) {
    assert.deepEqual(KEYS.filter((k) => !(k in l)), [], 'a line without a field'); assert.equal(l.v, 1); assert.equal(l.rule_ok, true); assert.equal(l.table.id, 'front_door');
    assert.deepEqual(Object.keys(l.input).sort(), 'any_sat any_unavail chain has_need kind lm unclassified'.split(' ').sort());
  }
  assert.deepEqual(tr.map((l) => l.verdict), ['plan', 'cannot', 'unknown']);
});

test('X9 R2-3 failure-path-line: an invalid door reply still writes one line', async () => {
  const l = jsonl(tf(await three()))[2]; assert.ok(l, 'a line for the invalid reply');
  assert.deepEqual([l.facts, l.derived, l.input.lm, l.rule, l.say], [null, null, 'invalid', 'U-lm-invalid', 'unknown_invalid']);
  const chain = await mkChain(); const n = await chain.run({ goal: null, cat: null, lm: 'not_run' });
  assert.deepEqual([n.trace.facts, n.trace.input.chain, n.rule], [null, 'ok', 'U-lm-not-run']);
});

test('X9 Z21 one-line-after-throw (review minor 4): a throw in the door AFTER chain.run leaves one trace line for the runId, and the person sees the fault line', async (t) => {
  const lines = []; const inner = await mkChain({ sink: { write: (l) => (lines.push(l), { ok: true }) } });
  const run = async (a) => ({ ...(await inner.run(a)), chk: {} }); // the door reads chk.states next and throws
  const c = await doorSetup({ door: [M1_GOAL], deps: { acpAgents: {}, frontChain: { run } } }); t.after(() => c.stop());
  const r = await c.stream(M1, { task: M1 }); const { SAY_TEMPLATES } = await door();
  assert.equal(lines.length, 1, 'one run, one line: ' + lines.map((l) => l.rule)); assert.equal(lines[0].lm.status, 'ok');
  assert.deepEqual([r.body.front.verdict, r.body.front.line], ['unknown', SAY_TEMPLATES.unknown_fault]);
  assert.deepEqual(c.events().filter((e) => e.runId === lines[0].runId).map((e) => e.traced), [true]);
});

test('X9b Z29 Z41: the directory is 0700; the trace file, front-door.jsonl and its trimmed .tmp are 0600', async () => {
  const c = await three(); const mode = (p) => statSync(p).mode & 0o777;
  assert.deepEqual([mode(join(c.paths.dataDir, 'front-chain')), mode(tf(c)), mode(c.eventsFile)], [0o700, 0o600, 0o600]);
  const { createFrontDoor } = await door(); const d = mkdtempSync(join(tmpdir(), 'fc-')); const f = join(d, 'front-door.jsonl');
  writeFileSync(f, '{"x":1}\n'.repeat(40_000)); chmodSync(f, 0o644);
  createFrontDoor({ now: () => 1, dataDir: d }).log({ verdict: 'plan', calls: 0, tokens: 0, doorMs: 1 }, 'ab12cd34');
  assert.equal(mode(f), 0o600, 'the trimmed file is the 0600 .tmp renamed');
});

test('X7b Z30 Z41: a hostile id and a facet word appear nowhere in the trace file', async (t) => {
  const bad = ['sk-live-0123456789abcdef0123456789abcdef', '/Users/x/.ssh/id_rsa'];
  const c = await doorSetup({ door: [goalOf([need('read_bank_statement', 'outside', 'read', true, bad)])], deps: { acpAgents: {} } }); t.after(() => c.stop());
  await c.stream(M1, { task: M1 });
  const raw = readFileSync(tf(c), 'utf8'); const ev = readFileSync(c.eventsFile, 'utf8'); assert.equal(jsonl(tf(c)).length, 1);
  for (const s of [...bad, 'id_rsa', 'read_bank_statement']) assert.ok(!raw.includes(s), 'trace holds ' + s);
  assert.ok(!ev.includes('read_bank_statement'), 'events hold the facet text');
  for (const e of c.events()) for (const k of ['facets', 'blocked']) if (k in e) assert.equal(typeof e[k], 'number', k + ' is a count');
});

test('X7b R1-14 golden scan: nothing under test/golden looks like a secret or an absolute path', () => {
  let names = []; try { names = readdirSync(root + 'test/golden').filter((n) => !n.startsWith('.')); } catch { /* none yet */ } assert.ok(names.length > 0, 'test/golden holds the sealed lines');
  for (const n of names) {
    const text = JSON.stringify(JSON.parse(read('test/golden/' + n), (k, v) => (k === 'hash' || k === 'sha' ? undefined : v)));
    assert.doesNotMatch(text, /sk-|AKIA|[0-9a-f]{32,}|[A-Za-z0-9+/]{40,}={0,2}|\/(Users|home|tmp|var)\//, n);
  }
});

test('X9 R2-3 Z42 gap-per-runid skip-not-gap trimmed-no-alarm: gaps per runId in the common window', async () => {
  const { captureGaps } = await load('src/front-chain.mjs'); const e = (runId, x) => ({ runId, traced: true, at: 10, ...x }); const t = (runId, at = 10) => ({ runId, at });
  assert.deepEqual(captureGaps([e('a'), e('b')], [t('a')]), [{ runId: 'b', kind: 'missing' }], 'a traced run with no line');
  assert.deepEqual(captureGaps([e('a', { traced: false })], [t('x')]).map((g) => g.kind), ['write_failed']);
  assert.deepEqual(captureGaps([{ at: 11, skip: 'switch_off' }, { at: 12, skip: 'breaker' }], [t('x')]), [], 'a skip is not a gap');
  // Each guard alone (review minor): a skip is no run even if it carries the flag; a line without the flag is no run either.
  assert.deepEqual(captureGaps([{ at: 11, runId: 's1', skip: 'breaker', traced: true }, { at: 12, runId: 's2', skip: 'breaker', traced: false }], [t('x')]), [], 'a skip that carries traced is still no gap');
  assert.deepEqual(captureGaps([{ at: 11, runId: 'legacy' }, { at: 12, runId: 'odd', traced: 'no' }], [t('x')]), [], 'an events line with no boolean traced is no run');
  assert.deepEqual(captureGaps([e('a')], [t('a'), t('zz')]), [], 'a trace line with no events line is not a gap');
  assert.deepEqual(captureGaps([e('old', { at: 1 })], [t('x', 5)]), [], 'before the window both files cover');
  assert.deepEqual(captureGaps([null, { torn: 'x' }, e('a')], [t('a'), 'torn']), [], 'torn entries are skipped');
});

test('X9 R2-3 Z43 unwritable-visible: a write error is ONE visible line in the run and traced:false in events', async (t) => {
  const c = await doorSetup({ door: [CODE_GOAL, CODE_GOAL], deps: { acpAgents: {} } }); t.after(() => c.stop());
  const dir = join(c.paths.dataDir, 'front-chain'); mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(tf(c), '', { mode: 0o600 });
  chmodSync(tf(c), 0o400); chmodSync(dir, 0o500);
  try {
    const a = await c.stream(CODE_TASK, { task: CODE_TASK }); const b = await c.stream('add a median function to stats.js and keep the test passing', {});
    assert.equal(a.body.front.verdict, 'plan'); assert.match(a.body.front.line ?? '', /capture off: /); assert.doesNotMatch(b.body.front.line ?? '', /capture off/, 'only the first');
    assert.deepEqual(c.events().map((e) => e.traced), [false, false]); assert.ok(c.model.runs().length >= 2);
    assert.match((await main(['settings', 'front-door'], makeDeps(c.opts))).stdout, /capture directory not writable|capture/i);
  } finally { chmodSync(dir, 0o700); chmodSync(tf(c), 0o600); }
});

test('X9 R2-3 Z43 settings-dir-check: an unwritable directory with both files absent is said so', async (t) => {
  const c = await doorSetup({ door: [] }); t.after(() => c.stop()); const say = async () => (await main(['settings', 'front-door'], makeDeps(c.opts))).stdout;
  assert.match(await say(), /no requests yet/); assert.doesNotMatch(await say(), /not writable/);
  chmodSync(c.paths.dataDir, 0o500);
  try { const s = await say(); assert.match(s, /capture directory not writable/); assert.doesNotMatch(s, /no requests yet/); } finally { chmodSync(c.paths.dataDir, 0o700); }
});

test('X9 Z37 capture-full: past the cap the writer stops with a visible line', async () => {
  const { createFileSink } = await load('src/front-chain.mjs'); const dir = mkdtempSync(join(tmpdir(), 'fc-')); const sink = createFileSink(dir, { cap: 2000 }); const res = [];
  for (let i = 0; i < 40; i++) res.push(await sink.write({ v: 1, at: i, runId: 'r' + i, pad: 'x'.repeat(100) }));
  const f = join(dir, 'front-chain.jsonl'); const ok = res.filter((r) => r.ok).length; const first = res.findIndex((r) => !r.ok);
  assert.ok(ok > 5 && first === ok, 'writes stop at the first refusal'); assert.match(res[first].message, /^capture full: delete or archive /);
  assert.ok(res.slice(first).every((r) => !r.ok)); assert.ok(statSync(f).size <= 2000); assert.equal(jsonl(f).length, ok, 'every written line is whole'); assert.equal(statSync(f).mode & 0o777, 0o600);
});

test('X9 Z37 capture-recovers (review minor): after "delete or archive" the next write succeeds, whether the file is gone or only smaller', async () => {
  const { createFileSink } = await load('src/front-chain.mjs'); const dir = mkdtempSync(join(tmpdir(), 'fc-')); const sink = createFileSink(dir, { cap: 1500 }); const f = join(dir, 'front-chain.jsonl');
  const fill = async () => { let r; for (let i = 0; i < 40; i++) { r = await sink.write({ v: 1, at: i, runId: 'r' + i, pad: 'x'.repeat(100) }); if (!r.ok) return r; } };
  assert.match((await fill()).message, /^capture full/);
  rmSync(f); const a = await sink.write({ v: 1, at: 1, runId: 'after-delete' }); assert.equal(a.ok, true, 'the file was deleted as the message says: the sink recovers'); assert.deepEqual(jsonl(f).map((l) => l.runId), ['after-delete']);
  assert.match((await fill()).message, /^capture full/); writeFileSync(f, ''); const b = await sink.write({ v: 1, at: 2, runId: 'after-archive' }); assert.equal(b.ok, true, 'an emptied (archived) file recovers too'); assert.deepEqual(jsonl(f).map((l) => l.runId), ['after-archive']);
  assert.match((await fill()).message, /^capture full/, 'and it still stops at the cap again'); assert.ok(statSync(f).size <= 1500);
});

test('X9 Z37 capture-full-visible-again (review minor): the visible line shows once per full episode, not once per process', async (t) => {
  const c = await doorSetup({ door: Array(8).fill(CODE_GOAL), deps: { acpAgents: {} } }); t.after(() => c.stop()); const file = tf(c); const cap = 2 * 1024 * 1024; const body = async (n) => (await c.stream(CODE_TASK + ' ' + n, { task: CODE_TASK + ' ' + n })).body;
  const fillUp = () => { mkdirSync(join(c.paths.dataDir, 'front-chain'), { recursive: true, mode: 0o700 }); writeFileSync(file, 'x'.repeat(cap)); };
  const shown = (b) => /capture full/.test(String(b.front?.line ?? ''));
  fillUp(); const one = await body('one'); assert.ok(shown(one), 'the first full write is visible in the run: ' + JSON.stringify(one.front?.line)); assert.equal(c.events().at(-1).traced, false);
  assert.ok(!shown(await body('two')), 'still full: not repeated on every run'); assert.equal(c.events().at(-1).traced, false);
  writeFileSync(file, ''); const three = await body('three'); assert.ok(!shown(three)); assert.equal(c.events().at(-1).traced, true, 'recovered: the line was written'); assert.equal(jsonl(file).at(-1).runId, c.events().at(-1).runId);
  fillUp(); assert.ok(shown(await body('four')), 'full again: the visible line comes back');
});

test('X10 Z24: every golden line replays through the chain and the serializer', async () => {
  const g = JSON.parse(read('test/golden/front-chain.json')); const chain = await mkChain(); const strip = ({ at, us, runId, case: c, ...l }) => l;
  assert.ok(g.length > 0 && g.length <= 40 && read('test/golden/front-chain.json').length <= 40_000, 'golden has 1 to 40 cases and at most 40 KB');
  for (const m of ['m1', 'm2']) assert.ok(g.filter((c) => c.case.startsWith(m + '-para-')).length >= 3, m + ': the golden holds paraphrases of the owner sentence, not only the verbatim goal');
  for (const c of g) {
    const r = c.list ? (await runOn(chain, c.s, c.list, c.lm ?? 'ok')).r : await chain.run({ goal: null, cat: null, lm: c.lm }); const got = strip(r.trace); const want = strip(c.line);
    const layer = ['facts', 'derived', 'input', 'table', 'program', 'verdict', 'rule', 'say'].find((k) => JSON.stringify(got[k]) !== JSON.stringify(want[k]));
    assert.equal(layer, undefined, `${c.case}: first changed layer ${layer}; a person approves a new golden`); assert.deepEqual(got, want, c.case);
  }
});
