// group 4 (typed world), group 11 (readability). Script mode: a fact line prints nothing, show/decide/refusals print.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { KeystoreError } from '../src/keystore.mjs';
import { mkChain, runOn } from './front-chain-helpers.mjs';
import { MAIL, PLAN, cli, dec, gold, has, home, need, rd, recs, script, srcs, strip, sym } from './symbolic-helpers.mjs';

const BAD = JSON.parse(readFileSync(new URL('./symbolic-bad-inputs.json', import.meta.url), 'utf8'));
const STACK = /\n\s+at \S+ \(|\.mjs:\d+|\bError:/;
const hash8 = (s) => /hash ([0-9a-f]{8})/.exec(s)?.[1];
const key = () => { need('src/symbolic-cases.json'); return JSON.parse(rd('src/symbolic-cases.json')); };
const shown = async (lines, o) => (await script([...lines, 'show'], o)).out;
const both = async (lines) => (await script(lines)).all;

test('bad-input-no-stack-trace', async () => {
  need(); assert.ok(BAD.length >= 30, 'about 30 pinned inputs'); for (const b of BAD) { const r = await script(b.in); assert.doesNotMatch(r.all, STACK, b.n); assert.doesNotMatch(r.all, /\bundefined\b|is not a function/, b.n); assert.ok(r.all.length > 0, b.n + ': says something'); }
});
test('bad-input-text-pinned', async () => {
  need(); for (const b of BAD) { const r = await script(b.in); for (const h of b.has) assert.ok(r.all.includes(h), b.n + ': missing "' + h + '" in ' + r.all.slice(0, 300)); if (b.msg) assert.ok(r.all.includes(b.msg), b.n + ': exact message'); }
});
test('one-shot-prototype-words-are-unknown-commands', async () => {
  for (const w of ['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__proto__']) {
    const r = await sym([w]); assert.equal(r.code, 2, w + ': ' + r.all.slice(0, 200)); assert.match(r.out, /unknown command/, w);
    const h = await sym(['help', w]); assert.equal(h.code, 0, 'help ' + w); assert.match(h.out, /testing and diagnostics/, 'help ' + w);
  }
});
test('file-errors-are-refusals-not-traces', async () => {
  const d = home(); for (const a of [['replay', '--file', d], ['with-model', 'x', '--world-file', d], ['with-model', 'x', '--world-file', join(d, 'nope')]]) {
    const r = await sym(a); assert.equal(r.code, 2, a.join(' ') + ': ' + r.all.slice(0, 200)); assert.match(r.out, /cannot read/, a.join(' ')); assert.doesNotMatch(r.all, STACK, a.join(' '));
  }
});
test('unknown-leading-word-refused', async () => { const r = await script(['hello there', 'decide']); assert.match(r.all, /line 1/); assert.doesNotMatch(r.all, /THE ENGINE SAYS/, 'a free-text line must not reach the engine'); });
test('good-inputs-equal-harness-goal-and-catalogue', async () => {
  const typed = ['base empty', 'tool file.edit write', 'mcp m1 write', 'need aaa: files write', 'need bbb: outside read account by m1'];
  const r = await dec(typed); assert.equal(r.code, 0, r.all.slice(0, 300)); const want = (await runOn(await mkChain(), { tw: ['file.edit'], m: [['m1', 'write']] }, [['files', 'write', false, []], ['outside', 'read', true, ['m1']]])).r.trace;
  assert.deepEqual(strip(recs(r.home).at(-1)), strip(want), 'the typed world is the goal and catalogue the harness would build');
});
test('parse-reply-is-only-validator', async () => {
  need(); const t = srcs().map((f) => rd('src/' + f)).join('\n'); assert.match(t, /parseReply\(/); assert.doesNotMatch(t, /\bkeysOk\b|\bcheckGoal\b|BAD_TEXT/, 'a second validator');
  assert.match((await dec(['base empty', 'need ab: files read'])).all, /snake_case/, 'the strict validator\'s own text reaches the person');
});
test('repeated-line-replaces', async () => { const o = await shown(['base empty', 'mcp m1 write', 'mcp m1 write', 'need aaa: files read', 'need aaa: files read']); assert.equal(o.match(/^mcp m1/gm)?.length, 1); assert.equal(o.match(/^need aaa/gm)?.length, 1); });
test('tool-replace-by-name', async () => { const o = await shown(['base empty', 'tool file.read read', 'tool file.read write']); assert.match(o, /^tool file\.read write/m); assert.doesNotMatch(o, /^tool file\.read read/m); });
test('mcp-replace-by-name', async () => { const o = await shown(['base empty', 'mcp m1 read', 'mcp m1 write']); assert.match(o, /^mcp m1 write/m); assert.doesNotMatch(o, /^mcp m1 read/m); });
test('tool-and-mcp-same-name-coexist', async () => { const o = await shown(['base empty', 'tool file.read read', 'mcp file.read write']); assert.match(o, /^tool file\.read/m); assert.match(o, /^mcp file\.read write/m); });
test('need-replace-by-label', async () => { const o = await shown(['base empty', 'need aaa: files read', 'need aaa: outside write account']); assert.equal(o.match(/^need aaa/gm)?.length, 1); assert.match(o, /^need aaa: outside write account/m); });
test('need-add-new-label', async () => { const o = await shown(['base empty', 'need aaa: files read', 'need bbb: files write']); assert.equal(o.match(/^need /gm)?.length, 2); });
test('need-max-4', async () => { const l = ['base empty', 'aaa', 'bbb', 'ccc', 'ddd', 'eee'].map((x, i) => (i ? `need ${x}: files read` : x)); assert.match(await both(l), /at most 4/); assert.equal((await shown(l)).match(/^need /gm)?.length, 4); });
test('drop-removes', async () => { const o = await shown(['base empty', 'tool file.read read', 'mcp m1 read', 'need aaa: files read', 'need bbb: files read', 'drop tool file.read', 'drop mcp m1', 'drop need aaa']); assert.doesNotMatch(o, /file\.read|m1|aaa/); assert.match(o, /^need bbb/m); });
test('drop-unknown-refused', async () => { const a = await both(['base empty', 'need aaa: files read', 'drop need nope']); assert.match(a, /line 3/); assert.match(a, /aaa/, 'lists what exists'); });
test('reset-clears', async () => { const fresh = await shown([]); const o = await shown(['base empty', 'mcp m1 read', 'need aaa: files read', 'reset']); assert.equal(o, fresh); assert.match(fresh, /base cli/); });
test('show-roundtrips-typeable-only', async () => {
  const w = [...PLAN, 'need ccc: files read']; const lines = (await shown(w)).split('\n').filter((l) => l && !l.startsWith('#')); const a = await dec(w); const b = await dec(lines);
  assert.equal(hash8(b.out), hash8(a.out), 'show prints lines you can paste back'); assert.deepEqual(lines.filter((l) => /^(decide|why|replay)/.test(l)), []);
});
test('mode-ask-equals-auto', async () => { const a = await dec([...PLAN, 'mode ask']); const b = await dec([...PLAN, 'mode auto']); assert.equal(hash8(a.out), hash8(b.out)); assert.match(a.out, /verdict: PLAN/); });
test('mode-read-turns-writes-off', async () => { assert.match((await dec([...PLAN, 'mode read'])).out, /verdict: UNAVAILABLE\s+rule: A-unavailable/); });
test('auto-label-never-collides-after-drop', async () => {
  const o = await shown(['base empty', 'need files read', 'need files write', 'drop need need_1', 'need outside read account']); assert.match(o, /^need need_2: /m); assert.match(o, /^need need_3: /m); assert.doesNotMatch(o, /need_1\b[^#]*files read/);
});
test('typed-label-skips-in-use', async () => { const o = await shown(['base empty', 'need need_1: files read', 'need files write']); assert.match(o, /^need need_1: files read/m); assert.match(o, /^need need_2: files write/m); });
test('what-if-label-counter-copied', async () => {
  const r = await script(['base empty', 'need files read', 'need files write', 'drop need need_1', 'what-if need outside read account']); assert.match(r.out, /need_3/); assert.doesNotMatch(r.out, /need_1\b.*(added|new)/i);
});
test('work-with-no-need-refused-with-hint', async () => { assert.match(await both(['base empty', 'kind work', 'decide']), /work needs at least one need; for no needs type `kind talk`/); });
test('kind-talk-with-need-refused', async () => { assert.match(await both(['kind talk', 'need files read']), /a talk request has no needs: drop the need or type `kind work`/); });
test('drop-last-need-refused-with-hint', async () => {
  const h = /work needs at least one need; for no needs type `kind talk`/; assert.match(await both(['need aaa: files read', 'drop need aaa']), h); assert.match(await both(['need aaa: files read', 'what-if drop need aaa']), h);
});
test('tool-mcp-prefix-refused', async () => { assert.match(await both(['tool mcp__x__y']), /an MCP tool is typed with `mcp <name> <read\|write\|unreviewed>`/); });
test('tool-name-rule-and-default-risk', async () => {
  const rule = /\^\[A-Za-z0-9_\.:\/-\]\{1,80\}\$/; assert.match(await both(['tool ' + 'x'.repeat(81)]), rule); assert.match(await both(['tool "a b"']), rule);
  const o = await shown(['base empty', 'tool zzz.unknown', 'tool file.edit', 'tool file.read']); assert.match(o, /^tool zzz\.unknown read/m); assert.match(o, /^tool file\.edit write/m); assert.match(o, /^tool file\.read read/m);
});
test('tool-proto-name-is-unclassified-not-crash', async () => {
  for (const n of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) { const r = await dec(['base empty', 'tool ' + n, 'need files read']); assert.equal(r.code, 0, n); assert.match(r.all, /not in the census/); assert.match(r.out, /verdict: \w+/); assert.doesNotMatch(r.all, STACK); }
});
test('s5-quoted-mcp-name', async () => { const r = await dec(['base empty', 'mcp "bad name" read', 'need outside read account']); assert.match(r.out, /verdict: PLAN/); assert.match(r.out, /SAT via s5/); });
test('quoted-name-not-in-by', async () => { assert.match(await both(['mcp "bad name" read', 'need aaa: outside read account by "bad name"']), /line 2/); });
test('lm-pretend-lines', async () => {
  for (const x of ['invalid', 'timeout', 'writer', 'not_run']) { const r = await dec(['lm ' + x]); assert.equal(hash8(r.out), gold().find((c) => c.case === 'lm-' + x).line.hash.slice(0, 8), x); assert.match(r.out, /verdict: UNKNOWN/); }
  assert.match((await dec([...MAIL, 'lm ok'])).out, /verdict: CANNOT/);
});
test('script-stdin-too-long-console-wording', async () => {
  need(); const want = /input too long: a script may hold at most 40 lines and \d+ bytes/; const a = await sym([], { deps: { readStdin: async () => { throw new KeystoreError('BAD_VALUE', 'value too long'); } } });
  const b = cli(['symbolic'], { stdin: '# pad\n'.repeat(5000) }); for (const r of [a, b]) { assert.equal(r.code, 2); assert.match(r.all, want); assert.doesNotMatch(r.all, /keystore|value too long/i); }
});
test('typeable-flag-per-entry', () => {
  const k = key(); let n = gold().length; try { n += gold('front-chain-family.json').length; } catch { /* step 0 not built */ }
  assert.equal(k.cases.length, n); assert.deepEqual(k.cases.filter((c) => !c.typeable).map((c) => c.name), ['no-needs']); assert.equal(k.vectors.length, 32); assert.equal(k.vectors.filter((v) => v.typeable).length, 10);
});
test('no-needs-structured-only', async () => { const c = key().cases.find((x) => x.name === 'no-needs'); assert.equal(c.typeable, false); assert.match((await sym(['case', 'no-needs'])).out, /STRUCTURED ONLY/); });
test('typed-hash-equals-golden', async () => {
  const k = key(); const g = Object.fromEntries([...gold(), ...(has('test/golden/front-chain-family.json') ? gold('front-chain-family.json') : [])].map((c) => [c.case, c.line.hash.slice(0, 8)]));
  for (const c of k.cases.filter((x) => x.typeable)) { assert.equal(c.hash.slice(0, 8), g[c.name], c.name + ': key = golden'); assert.equal(hash8((await dec(c.typed)).out), g[c.name], c.name + ': typed world = golden'); }
});
test('vectors-via-zen-direct', async () => { for (const v of key().vectors.filter((x) => !x.typeable)) { assert.ok(v.point && !v.typed, v.name); assert.match((await sym(['case', v.name])).out, new RegExp(v.rule)); } assert.match((await sym(['case', key().vectors.find((x) => !x.typeable).name])).out, /structured|zen/i); });
test('typeable-vectors-typed', async () => { for (const v of key().vectors.filter((x) => x.typeable)) { const r = await dec(v.typed); assert.match(r.out, new RegExp('verdict: ' + v.verdict.toUpperCase() + '\\s+rule: ' + v.rule), v.name); } });

test('no-timing-output-stable', async () => {
  const run = async () => (await dec(MAIL, { now: () => 1_700_000_000_000 })).out.replace(/\d+(\.\d+)? ms/g, 'N ms'); assert.equal(await run(), await run()); assert.match(await run(), /no model, no network, 0 tokens/);
});
test('words-block-labelled', async () => { assert.match((await dec(MAIL)).out, /WHAT A REAL RUN WOULD SAY/); });
test('your-tools-wording', async () => { const r = await sym(['help', 'tool']); assert.match(r.out, /your tools/); assert.match(r.out, /TOOL_CLASS/); assert.match((await dec(MAIL)).out, /your tools: 0 rows \(base empty\)/); });
