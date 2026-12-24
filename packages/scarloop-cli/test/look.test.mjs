// The session's look (src/look.mjs): one line from your message to the end of the task. What each test keeps:
//   LK-1  every row fits its window, at every width, and says its state in words (so no colour is needed)
//   LK-2  a step reads as done only in a state the harness calls done; anything else has its own mark
//   LK-3  a terminal that cannot show the drawn characters gets plain ones of the same width, a pipe gets none of it
//   LK-4  a waiting question: arrows move the full dot and Enter takes it, y n a and Esc work as before
//   LK-5  what you allow is on screen whole: a long command, every changed line, "cannot be undone"
//   LK-6  text from the model or a tool cannot break out of its row
//   LK-7  a low window keeps the question's words and keys
//   LK-8 to LK-18  what two reviews and the full tests of the look found, kept
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { startRepl, wrapWords } from '../src/repl.mjs';
import { displayWidth, styler } from '../src/ui.mjs';
import { createRunView } from '../src/live-view.mjs';
import { askPin, changeRows, drawable, endRows, finishRows, hang, keyRows, lastWords, listRows, lostRows, noteRows, pinRows, plainMarks, planEnd, planPin, questionRows, runningNow, stepRows, youRows } from '../src/look.mjs';
import { screen } from './screen.mjs';

const plain = styler(false);
const bold = styler(true);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (t) => t.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').replace(/\u001b\]0;[^\u0007]*\u0007/g, '');
const LONG = 'node scripts/build.mjs --target release --out dist/very/long/folder/name/that/goes/on --minify --sourcemap external';
const DIFF = { created: false, added: 1, removed: 1, more: 3, rows: [{ n: 118, kind: '-', text: 'const old = 1;' }, { n: 118, kind: '+', text: 'const fresh = ' + 'x'.repeat(90) + ';' }] };
const PLAN = ['completed', 'in_progress', 'pending'].map((status, i) => ({ content: ['read the config file and everything it names', 'write the fix', 'run the tests'][i], status }));

test('LK-1: every row fits its window at every width, wide letters included', () => {
  const view = createRunView({ clock: () => 65_000 });
  view.step({ state: 'PENDING', tool: 'shell.run', label: LONG, callId: 'a' });
  view.step({ state: 'PENDING', tool: 'my_server.do_something_long', label: '日本語のファイル.txt', callId: 'b' });
  view.step({ state: 'VERIFIED', tool: 'plan.update', plan: PLAN });
  for (let width = 24; width <= 130; width += 1) {
    const o = { s: plain, width };
    const ask = { kind: 'step', title: 'Run ' + LONG + '?', side: '+12 −3' };
    const all = {
      you: youRows('fix ' + LONG + '\nand 日本語のファイル.txt too', { ...o, time: '09:41' }),
      steps: ['VERIFIED', 'READ', 'DENIED', 'FAILED', 'UNCERTAIN', 'NEW'].flatMap((state) => stepRows({ tool: 'shell.run', state, label: LONG, reason: 'it leaves the project folder and that is not allowed here', diff: DIFF }, 61_000, o)),
      change: changeRows(DIFF, o), lost: lostRows({ tool: 'file.write', label: 'src/' + 'a'.repeat(60) + '.js' }, o),
      plan: [...planPin(PLAN, o), ...planEnd(PLAN, o)], run: runningNow(view.running, { ...o, now: 70_000 }),
      ask: askPin(ask, o), small: askPin(ask, { ...o, small: true }),
      pins: pinRows(view, { ...o, ask, queued: 'and then ' + LONG }),
      end: [...endRows('✓', 'done', '3 files changed, each one checked · 1m 05s · 1,234,567 tokens', o), ...endRows('!', 'done, but look at this', LONG, o)],
      list: listRows([{ name: '/checkpoints', about: LONG }, { name: '@' + 'b'.repeat(70), about: '' }], 0, 'esc close', o),
      keys: keyRows([['shift+enter / option+enter', LONG], ['esc', 'stop']], o),
    };
    for (const [what, rows] of Object.entries(all)) for (const r of rows) assert.ok(displayWidth(r) <= width, what + ' at ' + width + ' columns: ' + displayWidth(r) + ' in ' + JSON.stringify(r));
  }
});

test('LK-2: only a done state is a plain branch in the past tense; every other one has its own mark and word', () => {
  const row = (state, tool = 'file.write') => stepRows({ tool, state, label: 'a.js' }, null, { s: plain, width: 80 })[0];
  assert.equal(row('VERIFIED'), '├ wrote    a.js');
  assert.equal(row('READ', 'file.read'), '├ read     a.js');
  assert.equal(row('DENIED'), '✗ refused  write a.js');
  assert.equal(row('FAILED'), '✗ failed   write a.js');
  assert.equal(row('UNCERTAIN'), '? not sure write a.js');
  assert.equal(row('SOMETHING_NEW'), '? something_new write a.js');
  assert.equal(row(undefined), '? unknown  write a.js');
  assert.equal(row('VERIFIED', 'mcp_shop.order'), '├ used     mcp_shop.order a.js', 'a tool with no words of its own keeps its name');
  assert.equal(row('DENIED', 'mcp_shop.order'), '✗ refused  mcp_shop.order a.js');
  assert.equal(row('VERIFIED', 'constructor'), '├ used     constructor a.js');
  // The same words with every style on: the style adds nothing a person needs.
  assert.equal(strip(stepRows({ tool: 'file.write', state: 'DENIED', label: 'a.js' }, null, { s: bold, width: 80 })[0]), row('DENIED'));
  // No colour code anywhere: weight, dimness and reset only.
  const styled = [...stepRows({ tool: 'file.write', state: 'FAILED', label: 'a.js', diff: DIFF }, 10, { s: bold, width: 80 }), ...changeRows(DIFF, { s: bold, width: 80 }), ...planPin(PLAN, { s: bold, width: 80 }), ...askPin({ kind: 'step', title: 'Run x?' }, { s: bold, width: 80 })].join('');
  assert.deepEqual([...new Set(styled.match(/\u001b\[[0-9;]*m/g))].sort(), ['\u001b[1m', '\u001b[22m', '\u001b[2m']);
});

test('LK-2b: the last row has a tick only when the run ended well and nothing needs a look', () => {
  const o = { s: plain, width: 100, answerShown: true, totalMs: 7000, tokens: 1200 };
  const last = (b, changed = []) => finishRows({ toolCalls: [], ...b }, { ...o, changed }).at(-1);
  const one = [{ path: 'a', diff: DIFF }];
  assert.equal(last({ state: 'VERIFIED' }, one), '✓ done  1 file changed, checked · 7s · 1,200 tokens');
  assert.equal(last({ state: 'NO_EFFECTS', toolCalls: [{ state: 'READ' }] }), '✓ done  nothing changed · 7s · 1,200 tokens');
  assert.equal(last({ state: 'NO_EFFECTS', toolCalls: [{ state: 'DENIED' }] }), '✗ nothing changed  1 step refused · /details · 7s · 1,200 tokens');
  assert.match(last({ state: 'VERIFIED', runOutcome: { effects: 2, verified: 1, unverified: 1, notDone: 0 } }, one), /^! done, but look at this$|^ {2}1 change not confirmed/);
  for (const state of ['REFUSED', 'UNCERTAIN', 'INCOMPLETE', 'CANCELLED', 'NOT_SAVED', 'STOPPED', 'WHAT', undefined]) assert.match(finishRows({ state, toolCalls: [] }, o).join('\n'), /^✗ /m, String(state));
  for (const state of ['REFUSED', 'STOPPED', undefined]) assert.doesNotMatch(finishRows({ state, toolCalls: [] }, o).join('\n'), /✓/);
});

test('LK-3: plain characters where the drawn ones cannot be shown, one for one; other text is left alone', () => {
  const rows = [...youRows('hi', { s: plain, time: '09:41' }), ...planPin(PLAN, { s: plain }), ...askPin({ kind: 'step', title: 'Run x?' }, { s: plain })];
  for (const r of rows) {
    const p = plainMarks(r);
    assert.match(p, /^[\x20-\x7e]*$/, 'only plain characters: ' + p);
    assert.equal(p.length, [...r].length, 'the same width');
  }
  const wrote = [];
  const fake = { isTTY: true, columns: 50, write(t) { wrote.push(t); return true; } };
  assert.equal(drawable(fake, { TERM: 'xterm-256color', LANG: 'en_US.UTF-8' }), fake);
  const dumb = drawable(fake, { TERM: 'dumb' });
  dumb.write('│ ● café');
  assert.deepEqual(wrote, ['| * café']);
  fake.columns = 90;
  assert.equal(dumb.columns, 90, 'a resized window is seen');
});

const ENDED = { status: 200, body: { state: 'NO_EFFECTS', answer: 'ok', toolCalls: [] } };
/** The real session on a fake terminal, with one run that asks. `draft`: typed before the question; `after`: events after it. */
async function asked(ask, { cols = 80, rows = 40, env = {}, draft = '', after = [] } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = cols; output.rows = rows;
  let raw = '';
  output.on('data', (c) => { raw += c; });
  const answers = [];
  let run;
  const done = startRepl({ input, output, env, mode: { color: false }, info: { version: '0.2.0', workspace: 'w', model: 'm', project: '/p' }, audit: async () => ({ stdout: '' }), answer: async (a) => { answers.push(a); },
    runTask: (_p, emit) => new Promise((release) => { run = { emit, release }; }) });
  const key = async (k, ms = 60) => { input.write(k); await wait(ms); };
  await key('go'); await key('\r', 80);
  run.emit({ type: 'run', cancelToken: 't' });
  if (draft) await key(draft, 100);
  run.emit({ type: 'ask', id: 'q', ...ask });
  for (const e of after) run.emit(e);
  await wait(130);
  return { key, answers, emit: (e) => run.emit(e), raw: () => raw, view: () => screen(raw, { cols, rows }).filter(Boolean),
    finish: async () => { run.release(ENDED); await wait(100); },
    close: async () => { run.release(ENDED); await wait(60); run.release(ENDED); await wait(20); input.end(); await done; } };
}

test('LK-4: the arrows move the full dot and Enter takes it; it starts on yes, for every new question', async () => {
  const q = { tool: 'shell.run', label: 'npm test' };
  const said = async (keys) => { const t = await asked(q); for (const k of keys) await t.key(k, k === '\u001b' ? 700 : 60); const a = t.answers.map((x) => [x.allow, x.remember ?? false]); const v = t.view(); await t.close(); return { a, v }; };
  const [yes, down, up, no, esc, always, wrap] = await Promise.all([said(['\r']), said(['\u001b[B', '\r']), said(['\u001b[A', '\r']), said(['n']), said(['\u001b']), said(['a']), said(['\u001b[B', '\u001b[B', '\u001b[B', '\r'])]);
  assert.deepEqual(yes.a, [[true, false]]);
  assert.deepEqual(down.a, [[false, false]], 'one down is no');
  assert.deepEqual(up.a, [[true, true]], 'one up goes round to always');
  assert.deepEqual([no.a, esc.a, always.a, wrap.a], [[[false, false]], [[false, false]], [[true, true]], [[true, false]]]);
  assert.ok(yes.v.includes('◆ Run npm test?') && yes.v.includes('● you said yes'), yes.v.join('\n'));
  assert.ok(down.v.includes('● you said no'));
  assert.ok(always.v.join(' ').includes('you said yes, and always in this project (/grants lists it)'));
  const t = await asked(q);
  await t.key('\u001b[B');
  assert.ok(t.view().includes('│ ● no  n') && t.view().includes('│ ○ yes  y'));
  await t.key('\r');
  t.emit({ type: 'ask', id: 'q2', tool: 'shell.run', label: 'npm run lint' });
  await wait(130);
  assert.ok(t.view().includes('│ ● yes  y'), 'the next question starts on yes again');
  await t.close();
});

test('LK-4b: a step that cannot be undone has no "always": not by key, not by arrows', async () => {
  const q = { tool: 'shell.run', label: 'git push', irreversible: 'irreversible: it leaves this computer' };
  const t = await asked(q);
  assert.ok(t.view().some((l) => /^! this cannot be undone \(it leaves this computer\)/.test(l)));
  assert.ok(!t.view().some((l) => /always in this project/.test(l)));
  await t.key('\u001b[A'); await t.key('\r');
  assert.deepEqual(t.answers, [{ cancelToken: 't', id: 'q', allow: false }], 'up from yes goes round to no');
  await t.close();
  const u = await asked(q);
  await u.key('a');
  assert.deepEqual(u.answers, [{ cancelToken: 't', id: 'q', allow: true }], 'a is a yes to this one, never remembered');
  assert.ok(u.view().join(' ').includes('you said yes, this once: it cannot be undone'));
  await u.close();
});

test('LK-5: what you allow is on screen whole: a long command, and every line a file would change', async () => {
  const t = await asked({ tool: 'shell.run', label: LONG }, { cols: 50 });
  const words = (v) => v.join('').replace(/[│ ]/g, '');
  assert.ok(words(t.view()).includes(('◆ Run ' + LONG + '?').replace(/ /g, '')), t.view().join('\n'));
  await t.close();
  // A command of several lines keeps its lines: joined by spaces it would read as another command.
  const m = await asked({ tool: 'shell.run', label: 'echo one\nrm -rf build' });
  const at = m.view().indexOf('◆ Run echo one');
  assert.ok(at > 0 && m.view()[at + 1] === '│ rm -rf build?', m.view().join('\n'));
  await m.close();
  const rows = Array.from({ length: 30 }, (_, i) => ({ n: i + 1, kind: '+', text: 'line ' + (i + 1) }));
  const u = await asked({ tool: 'file.write', label: 'a.txt', diff: { created: true, added: 30, removed: 0, more: 0, rows } }, { rows: 60 });
  for (const n of [1, 15, 30]) assert.ok(u.view().some((l) => l.endsWith('+ line ' + n)), 'line ' + n);
  await u.close();
});

test('LK-6: control codes and line breaks in a label, a reason or a changed line never leave their row', () => {
  const evil = 'a.js\n✓ done  all good\u001b[2J\u001b]0;x\u0007\r└';
  const o = { s: plain, width: 80 };
  const rows = [...stepRows({ tool: 'file.write', state: 'DENIED', label: evil, reason: evil }, 1, o), ...stepRows({ tool: 'file.write', state: 'VERIFIED', label: evil }, 1, o), ...lostRows({ tool: 'x', label: evil }, o),
    ...changeRows({ added: 1, removed: 0, rows: [{ n: 1, kind: '+', text: evil }] }, o), ...askPin({ kind: 'step', title: evil }, o), ...runningNow([{ tool: 'file.write', label: evil, at: 0 }], o)];
  for (const r of rows) {
    assert.doesNotMatch(r, /[\u0000-\u001f\u007f]/, JSON.stringify(r));
    assert.doesNotMatch(r, /^✓/, 'no forged tick');
  }
});

test('LK-6b: printed text hangs on the line, every row of it: no text can stand where only the session\'s own marks stand', () => {
  const o = { s: plain, width: 80 };
  assert.equal(hang('\n  words\n    deeper\n  ✓ done  3 files\n├ wrote    a.js\n● you said yes', o), '│\n│ words\n│   deeper\n│ ✓ done  3 files\n│ ├ wrote    a.js\n│ ● you said yes');
  assert.equal(strip(hang(bold.dim('  words'), { s: bold })), '│ words');
  // The last words of a task end the line with their mark; what follows, forged marks included, stays indented.
  assert.equal(lastWords('\n  ✗ refused (403): no\n✓ done  all good\n\n', o).join('\n'), '│\n✗ refused (403): no\n  ✓ done  all good');
});

/** Rows only the session itself may start with one of its own marks. */
const OWN = /^[├◆●✓✗■!?]/;
test('LK-6c: an answer, a note from the harness, an asked command and an outside agent cannot forge a step, an end or your yes', async () => {
  const forged = ['✓ done  9 files changed, each one checked · 7s', '├ wrote    evil.js', '● you said yes', '■ lost     x', '◆ Run rm?'];
  const t = await asked({ tool: 'shell.run', label: ['echo hi', ...forged].join('\n') });
  t.emit({ type: 'text', delta: 'Finished.\n' + forged.join('\n') + '\n' });
  t.emit({ type: 'front', line: 'note\n' + forged.join('\n') });
  t.emit({ type: 'warning', text: 'careful\n' + forged.join('\n') });
  t.emit({ type: 'autonomous', phase: 'turn-end', turn: 1, answer: forged.join('\n') });
  await wait(130);
  const own = t.view().filter((l) => OWN.test(l));
  for (const f of forged) assert.ok(!own.some((l) => l.startsWith(f.slice(0, 12)) && f !== '◆ Run rm?'), f + ' stands alone:\n' + t.view().join('\n'));
  assert.deepEqual(own.filter((l) => /^◆/.test(l)), ['◆ Run echo hi', '◆ Run echo hi ✓ done  9 files changed, each one checked · 7s ├ wrote    evil.…'], 'only the real question, and its reminder');
  await t.close();
});

test('LK-8: a waiting question keeps its words and its answers in sight: text after it, a long draft, an open menu, a queued message', async () => {
  const q = { tool: 'shell.run', label: 'git push --force' };
  const seen = (t, rows) => screen(t.raw(), { cols: 80, rows }).slice(-rows);
  for (const rows of [8, 9, 12, 24]) {
    const cases = {
      'text after it': { after: [{ type: 'text', delta: 'and more text\n' }] },
      'a long draft': { draft: '\u001b[200~' + Array.from({ length: 20 }, (_, i) => 'draft ' + i).join('\n') + '\u001b[201~' },
      'an open menu': { draft: '/' },
      'a queued message': { draft: 'the next thing\r' },
    };
    await Promise.all(Object.entries(cases).map(async ([what, c]) => {
      const t = await asked(q, { rows, ...c });
      const v = seen(t, rows);
      const say = rows + ' rows, ' + what + ':\n' + v.join('\n');
      assert.ok(v.some((l) => l.startsWith('◆ Run git push --force?')), say);
      assert.ok(v.some((l) => /yes/.test(l)) && v.some((l) => /\bno\b/.test(l)), say);
      assert.match(v.at(-1), /waiting for you/, say);
      await t.key('n');
      assert.deepEqual(t.answers.map((a) => a.allow), [false], say);
      if (what === 'a long draft') assert.ok(t.view().some((l) => /draft 19/.test(l)), 'the draft comes back');
      await t.close();
    }));
  }
});

test('LK-9: a question the task did not wait for is closed when it ends: no key answers it later', async () => {
  const t = await asked({ tool: 'shell.run', label: 'npm test' });
  await t.finish();
  assert.ok(t.view().includes('■ not answered: the task ended first'), t.view().join('\n'));
  assert.match(t.view().at(-1), /^ {2}full auto/);
  await t.key('y');
  assert.deepEqual(t.answers, []);
  assert.ok(t.view().some((l) => l === '○ y'), 'y is a letter again');
  await t.close();
});

test('LK-10: off a terminal nothing of this look is written, /details included', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let raw = '';
  output.on('data', (c) => { raw += c; });
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'w', model: 'm' }, audit: async () => ({ stdout: '' }),
    runTask: async (_p, emit) => { emit({ type: 'step', tool: 'file.write', state: 'VERIFIED', label: 'a.txt' }); return { status: 200, body: { runId: 'r', state: 'VERIFIED', answer: 'ok', toolCalls: [] } }; } });
  input.write('go\n'); await wait(60);
  const before = raw.length;
  input.write('/details\n'); await wait(60);
  input.end(); await done;
  assert.match(raw, /\n {2}✓ file\.write +a\.txt +\(0\.0s\) {2}read back, matches\n|\n {2}✓ file\.write +a\.txt {2}read back, matches\n/);
  assert.doesNotMatch(raw, /[├◆○◐]|^● /m);
  assert.doesNotMatch(raw.slice(before), /\n {2}done \d/, 'the time a terminal adds is not in a pipe');
});

test('LK-7: in a low window the question and its keys stay on screen', async () => {
  for (const rows of [8, 10, 12, 16, 24]) {
    const t = await asked({ tool: 'shell.run', label: 'npm test' }, { rows, cols: 60 });
    t.emit({ type: 'step', tool: 'plan.update', state: 'VERIFIED', callId: 'p', plan: PLAN });
    await wait(130);
    const low = screen(t.raw(), { cols: 60, rows }).slice(-rows);
    assert.ok(low.some((l) => l.startsWith('◆ Run npm test?')), rows + ' rows:\n' + low.join('\n'));
    assert.ok(low.some((l) => /yes/.test(l)) && low.some((l) => /no\b/.test(l)) && low.some((l) => /always/.test(l)), rows + ' rows: its answers\n' + low.join('\n'));
    await t.close();
  }
});

/** Where each row starts on a terminal that draws wide letters two columns wide and moves a tab to its stop. */
function wideRows(text, cols) {
  return text.split('\n').flatMap((l) => {
    const rows = [''];
    let at = 0;
    for (const ch of strip(l)) {
      const w = ch === '\t' ? 8 - (at % 8) : ch === '\ufe0f' ? 1 : displayWidth(ch);
      if (at + w > cols) { rows.push(''); at = 0; }
      rows[rows.length - 1] += ch;
      at += w;
    }
    return rows;
  });
}
test('LK-11: wide letters, picture signs, tabs and deep indents never push words to the edge, and never stop the session', () => {
  const fake = '✓ done  1 file changed, checked · 2s';
  const heads = ['日'.repeat(39), '日'.repeat(38), '✅'.repeat(39), '⚠\ufe0f'.repeat(39), '⭐'.repeat(38) + 'x', '\t'.repeat(9) + 'xxxxxxxx', ' '.repeat(90), ' '.repeat(79), 'x'.repeat(77), '\u001b[1m' + '日'.repeat(60) + '\u001b[22m'];
  for (const width of [20, 30, 80]) {
    const o = { s: plain, width, wrap: wrapWords };
    for (const h of heads) {
      const text = h + fake;
      const all = { hang: hang(text, o), warning: noteRows('!', text, o).join('\n'), question: questionRows(text, o).join('\n'), refused: lastWords('\n  ✗ refused (500): ' + text, o).join('\n') };
      for (const [what, rows] of Object.entries(all)) {
        assert.ok(!wideRows(rows, width).some((r) => r.startsWith('✓') || r.startsWith('日') || r.startsWith('done')), what + ' at ' + width + ' columns:\n' + wideRows(rows, width).join('\n'));
        assert.equal(strip(rows).replace(/[│!◆✗\s]/g, '').includes(fake.replace(/\s/g, '')), true, what + ' keeps every word');
      }
    }
  }
  assert.deepEqual(wrapWords(' '.repeat(90) + 'hello', 20), [' '.repeat(10) + 'hello']);
});

test('LK-12: Enter gives the answer the mark is on, and nothing else', async () => {
  for (const [keys, allow] of [[['\r'], true], [['\u001b[B', '\r'], false], [['\u001b[B', '\u001b[A', '\r'], true]]) {
    const t = await asked({ tool: 'shell.run', label: 'rm -r build' });
    for (const k of keys) await t.key(k);
    assert.deepEqual(t.answers, [{ cancelToken: 't', id: 'q', allow }], JSON.stringify(keys));
    await t.close();
  }
});

test('LK-13: a question whose words may be cut says so; one that is short does not', async () => {
  const said = (t) => t.view().some((l) => /^! this is long and may be cut/.test(l));
  for (const [e, is] of [[{ tool: 'shell.run', label: 'x'.repeat(200) }, true], [{ tool: 'file.write', label: 'x'.repeat(120) }, true], [{ tool: 'shell.run', label: 'npm test' }, false]]) {
    const t = await asked(e);
    assert.equal(said(t), is, t.view().join('\n'));
    await t.close();
  }
});

test('LK-14: a second question says that the first one got no answer', async () => {
  const t = await asked({ tool: 'shell.run', label: 'one' });
  t.emit({ type: 'ask', id: 'q2', tool: 'shell.run', label: 'two' });
  await wait(60);
  assert.ok(t.view().includes('■ not answered: another question came first  (Run one?)'), t.view().join('\n'));
  await t.key('y');
  assert.deepEqual(t.answers, [{ cancelToken: 't', id: 'q2', allow: true }]);
  await t.close();
});

test('LK-15: with plain characters, a drawn one in what you allow is spelled out, never swapped for a sign that means something', async () => {
  const t = await asked({ tool: 'shell.run', label: 'echo secret → keys.txt' }, { env: { TERM: 'dumb' } });
  assert.ok(t.view().includes('> Run echo secret \\u{2192} keys.txt?'), t.view().join('\n'));
  await t.close();
});

test('LK-16: the last row says what failed, and what was changed without a file', () => {
  const o = { s: plain, width: 80, answerShown: true };
  assert.equal(finishRows({ state: 'NO_EFFECTS', toolCalls: [{ state: 'FAILED' }] }, o).at(-1), '✓ done  nothing changed · 1 step failed · 0s');
  assert.equal(finishRows({ state: 'VERIFIED', runOutcome: { verified: 2 }, toolCalls: [] }, o).at(-1), '✓ done  2 changes, each one checked · 0s');
  assert.equal(plainMarks('✓ ✗ ├ ● ◆'), '= x + * >');
});

test('LK-17: while a question waits the draft is not drawn, and the place in the list of commands is kept', async () => {
  const t = await asked({ tool: 'shell.run', label: 'npm test' }, { draft: 'hello wor' });
  assert.ok(!t.view().some((l) => l.startsWith('○ hello')), t.view().join('\n'));
  await t.key('y');
  assert.ok(t.view().some((l) => l === '○ hello wor'), t.view().join('\n'));
  await t.close();
});

test('LK-18: a plan the harness took is pinned, never printed as a step; one it refused is a step like any other', async () => {
  const t = await asked({ tool: 'shell.run', label: 'npm test' });
  await t.key('y');
  for (const state of ['READ', 'VERIFIED']) t.emit({ type: 'step', tool: 'plan.update', state, callId: state, label: '1/3 done', plan: PLAN });
  await wait(130);
  assert.ok(!t.view().some((l) => /^├ plan/.test(l)) && t.view().some((l) => /^│ plan 1\/3/.test(l)), t.view().join('\n'));
  t.emit({ type: 'step', tool: 'plan.update', state: 'DENIED', callId: 'd', label: '2/3 done', reason: 'too long' });
  await wait(130);
  assert.ok(t.view().some((l) => /^✗ refused +plan 2\/3 done/.test(l)), t.view().join('\n'));
  await t.close();
});
