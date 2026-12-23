// The "memory:" line under the rules line, /remember and /memory in the REPL. The line is checked as plain text (no
// colour, no ANSI).
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryLine, renderCompact } from '../src/ui.mjs';
import { startRepl } from '../src/repl.mjs';
import { indexStore } from '../src/memory-index.mjs';
import { doorSetup, replSession, sha256 } from './front-helpers.mjs';
import * as runtime from '../dist/runtime.mjs';

const NOTES6 = { total: 6, edited: 0, untagged: 0 };
const view = (o = {}) => ({ on: true, picked: true, used: [], skipped: 0, gaps: [], lessons: 'all', notes: NOTES6, aiRead: [],
  cut: [], topics: [], ...o });

test('T25 memoryLine: the five doc examples, word for word', () => {
  assert.equal(memoryLine(view({ used: [{ name: 'shop-hours', how: 'link', for: ['bookings'] }], lessons: 'none', topics: ['bookings'],
    kind: 'talk', lessonCount: 1 })),
    'memory: used 1 of 6 notes: shop-hours (link: needed for bookings) · lessons: none (just talk)');
  assert.equal(memoryLine(view({ gaps: ['prices'], topics: ['prices'] })), 'memory: nothing saved about prices · used 0 of 6 notes');
  assert.equal(memoryLine(view({ reused: true, topics: ['bookings'], lessons: 'today' })),
    'memory: not picked (short follow-up) · reused topics: bookings');
  assert.equal(memoryLine(view({ picked: false, reason: 'short_followup', notSaved: 'short follow-up: use /remember' })),
    'memory: not saved (short follow-up: use /remember)');
  assert.equal(memoryLine(view({ used: [{ name: 'prices', how: 'direct' }, { name: 'menu', how: 'link', for: ['bookings'] }],
    aiRead: ['prices-old', 'prices'], cut: ['menu'] })),
  'memory: used 2 of 6 · the AI also read: prices-old · cut: menu (over 6,000 chars)', 'too long with the names: the count only');
});

test('memoryLine: null when memory was off; other reasons; saved; at most 110 chars, 3 names then +N more, every name made safe', () => {
  assert.equal(memoryLine(undefined), null);
  assert.equal(memoryLine(null), null);
  assert.equal(memoryLine({ on: false }), null);
  assert.equal(memoryLine(view({ picked: false, reason: 'no door' })), 'memory: not picked (no door)');
  assert.equal(memoryLine(view({ saved: { verdict: 'save', name: 'shop-hours', about: ['shop-hours'] }, gaps: ['shop-hours'],
    notes: { ...NOTES6, total: 1 } })), 'memory: saved as note shop-hours · used 0 of 1 notes', 'the topic just saved is no gap');
  assert.equal(memoryLine(view({ notSaved: 'you said no' })), 'memory: not saved (you said no) · used 0 of 6 notes');
  const many = ['a', 'b', 'c', 'd', 'e'].map((n) => ({ name: n, how: 'direct' }));
  assert.equal(memoryLine(view({ used: many })), 'memory: used 5 of 6 notes: a, b, c +2 more');
  const evil = memoryLine(view({ used: [{ name: 'x\u001b[31mred', how: 'always' }], gaps: ['p\u0007q'] }));
  assert.ok(!/[\u0000-\u001f\u007f]/.test(evil), 'no control characters: ' + JSON.stringify(evil));
  assert.equal(evil, 'memory: used 1 of 6 notes: x[31mred (preference) · nothing saved about pq');
  const long = 'n'.repeat(60);
  const big = memoryLine(view({ used: [1, 2, 3].map((i) => ({ name: long + i, how: 'direct' })), gaps: [long, long + 'x', long + 'y'],
    aiRead: [long + 'z'], cut: [long + '1'], lessons: 'none' }));
  assert.ok(big.length <= 110, big.length + ': ' + big);
  assert.ok(big.startsWith('memory: '));
});

// Real CLI run 2026-11-24 (REAL OUTPUT 1): `/remember on Sundays the shop closes at 7 pm, this matters for bookings` showed
// "memory: saved as note sunday-closing-time · nothing saved about bookings · used 0 of 1 notes · lessons: none".
test('fix 2: a remember-only run (saveOnly) shows only the save outcome: no gaps, no "used 0 of N", no lessons', () => {
  const saved = { verdict: 'save', name: 'sunday-closing-time', about: ['shop-hours'], needed_for: ['bookings'] };
  const real = view({ saveOnly: true, saved, gaps: ['bookings'], topics: ['shop-hours', 'bookings'], kind: 'talk',
    lessons: 'none', lessonCount: 0, notes: { total: 1, edited: 0, untagged: 0 } });
  assert.equal(memoryLine(real), 'memory: saved as note sunday-closing-time (read back confirmed)');
  assert.equal(memoryLine(view({ saveOnly: true, notSaved: 'you said no', gaps: ['bookings'] })), 'memory: not saved (you said no)');
  // A mixed message (the agent runs) keeps the full line.
  assert.equal(memoryLine({ ...real, saveOnly: undefined }), 'memory: saved as note sunday-closing-time · nothing saved about bookings · used 0 of 1 notes');
});

// REAL OUTPUT 2: "can I book Ravi at 7:30 pm this Sunday?" (no remember in it) showed "memory: not saved (cannot) · used 1 of 1
// notes: sunday-closing-time · lessons: none (just talk)" with no lesson saved at all.
test('fix 3 + fix 4: no save part for a refusal with no remember; "lessons: none (just talk)" only for talk with lessons left out', () => {
  const used = [{ name: 'sunday-closing-time', how: 'link', for: ['bookings'] }];
  const NOTES1 = { total: 1, edited: 0, untagged: 0 };
  assert.equal(memoryLine(view({ used, notes: NOTES1, kind: 'work', lessons: 'none', lessonCount: 0 })),
    'memory: used 1 of 1 notes: sunday-closing-time (link: needed for bookings)');
  assert.equal(memoryLine(view({ used, notes: NOTES1, kind: 'talk', lessons: 'none', lessonCount: 0 })),
    'memory: used 1 of 1 notes: sunday-closing-time (link: needed for bookings)', 'no lessons at all: no lessons part');
  assert.equal(memoryLine(view({ used, notes: NOTES1, kind: 'talk', lessons: 'none', lessonCount: 2 })),
    'memory: used 1 of 1 notes: sunday-closing-time (link: needed for bookings) · lessons: none (just talk)');
  assert.equal(memoryLine(view({ used, notes: NOTES1, kind: 'work', lessons: 'all', lessonCount: 2 })),
    'memory: used 1 of 1 notes: sunday-closing-time (link: needed for bookings)', 'work, lessons sent: as today');
  assert.doesNotMatch(memoryLine(view({ used, notes: NOTES1, kind: 'work', lessons: 'none', lessonCount: 2 })), /just talk/);
});

const TALK_FRONT = (memory) => ({ verdict: 'plan', kind: 'talk', goal: { kind: 'talk', needs: [] }, memory });
const MEM = view({ used: [{ name: 'shop-hours', how: 'link', for: ['bookings'] }], lessons: 'none', kind: 'talk', lessonCount: 1 });

test('T25 renderCompact: the memory line sits right under the rules line; rules-line off hides both', () => {
  const b = { state: 'NO_EFFECTS', answer: 'We close at 7 pm on Sundays.', toolCalls: [], front: TALK_FRONT(MEM) };
  const lines = renderCompact(b, { color: false }).split('\n').map((l) => l.trim());
  const r = lines.findIndex((l) => l.startsWith('rules: '));
  assert.ok(r >= 0, lines.join('\n'));
  assert.equal(lines[r + 1], memoryLine(MEM), 'right under the rules line');
  const off = renderCompact(b, { color: false }, { rulesLine: false });
  assert.ok(!/rules: |memory: /.test(off), off);
  assert.ok(off.includes('We close at 7 pm on Sundays.'));
  // With no door, the run's own body.memory is shown.
  const noDoor = renderCompact({ state: 'NO_EFFECTS', answer: 'ok', toolCalls: [], memory: view({ picked: false, reason: 'no door' }) }, { color: false });
  assert.ok(noDoor.includes('memory: not picked (no door)'), noDoor);
  assert.ok(!noDoor.includes('rules: '));
});

test('T14: a SAVED or NOT_SAVED answer is shown even with the rules line off, with no "!" attention line for SAVED', () => {
  const saved = { state: 'SAVED', answer: 'Saved as note "shop-hours" (about: shop-hours). Read back confirmed.',
    toolCalls: [{ tool: 'note.write', state: 'VERIFIED', ruleId: 'r', ruleVersion: 1 }],
    front: TALK_FRONT(view({ saved: { verdict: 'save', name: 'shop-hours' } })) };
  const out = renderCompact(saved, { color: false }, { rulesLine: false });
  assert.ok(out.includes('Saved as note "shop-hours" (about: shop-hours). Read back confirmed.'), out);
  assert.ok(!out.includes('! '), 'SAVED went well: ' + out);
  const not = { state: 'NOT_SAVED', answer: 'Not saved: you said no.', toolCalls: [], front: TALK_FRONT(view({ notSaved: 'you said no' })) };
  const out2 = renderCompact(not, { color: false }, { rulesLine: false });
  assert.ok(out2.includes('Not saved: you said no.'), out2);
  assert.ok(out2.includes('! not saved to memory'), out2);
});

// ---- the REPL, driven like test/repl.test.mjs (in-memory streams, a scripted runTask) ----
function notesFolder() {
  const dir = join(mkdtempSync(join(tmpdir(), 'scarloop-mem-ui-')), 'data', 'notes');
  mkdirSync(dir, { recursive: true });
  return dir;
}
function seed(dir, { name, text, about, needed_for = [], kind = 'fact', saved = '2026-11-01' }) {
  writeFileSync(join(dir, name + '.txt'), text);
  const store = indexStore(dir);
  store.save([...store.load(), { name, about, needed_for, kind, saved, digest: sha256(text), lastUsed: null, usedCount: 0 }]);
}
function session(dir, runTask = async () => ({ status: 200, body: { state: 'NO_EFFECTS', answer: 'ok', toolCalls: [] } })) {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (c) => { text += c; });
  const calls = [];
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws-1', model: 'Sarvam' },
    runTask: async (p, onStep, opts) => { calls.push({ p, opts }); return runTask(p, onStep, opts); },
    audit: async () => ({ stdout: '', stderr: '' }), notesDir: dir, memoryRuntime: runtime });
  /** Types a line and waits until the output since it matches `re`. */
  const type = async (line, re = null) => {
    const start = text.length;
    input.write(line + '\n');
    const end = Date.now() + 5000;
    do { await new Promise((r) => setTimeout(r, 20)); } while (re && !re.test(text.slice(start)) && Date.now() < end);
    return text.slice(start);
  };
  return { type, calls, end: async () => { input.end(); await done; }, text: () => text };
}

test('T29 /memory lists every note: name, kind, about, needed for, saved, and indexed / edited / untagged', async () => {
  const dir = notesFolder();
  seed(dir, { name: 'shop-hours', text: 'closes at 7 pm', about: ['shop-hours'], needed_for: ['bookings'] });
  seed(dir, { name: 'old', text: 'old text', about: ['old'], kind: 'preference', saved: '2026-10-01' });
  writeFileSync(join(dir, 'old.txt'), 'old text, edited');
  writeFileSync(join(dir, 'loose.txt'), 'loose');
  const s = session(dir);
  const out = await s.type('/memory', /untagged/);
  await s.end();
  const line = (n) => out.split('\n').find((l) => l.includes(n)) ?? '';
  assert.match(line('shop-hours'), /shop-hours +fact · about shop-hours · needed for bookings · saved 2026-11-01 · indexed/);
  assert.match(line(' old '), /old +preference · about old · needed for none · saved 2026-10-01 · edited/);
  assert.match(line('loose'), /loose +untagged/);
  assert.match(out, /1 indexed · 1 edited · 1 untagged/);
});

test('/memory why and why-not: the rules\' own words on the current index and the last message\'s topics; none before a message', async () => {
  const dir = notesFolder();
  seed(dir, { name: 'prices', text: 'a haircut is 300 rupees', about: ['prices'] });
  seed(dir, { name: 'shop-hours', text: 'closes at 7 pm', about: ['shop-hours'] });
  const body = { state: 'NO_EFFECTS', answer: '300 rupees.', toolCalls: [],
    front: TALK_FRONT(view({ used: [{ name: 'prices', how: 'direct' }], topics: ['prices'], kind: 'talk' })) };
  const s = session(dir, async () => ({ status: 200, body }));
  assert.match(await s.type('/memory why prices', /no message yet/), /no message yet in this session/);
  await s.type('what do we charge for a haircut', /300 rupees/);
  const why = await s.type('/memory why prices', /used/);
  const not = await s.type('/memory why-not shop-hours', /not used/);
  await s.end();
  assert.match(why, /your last message was about: prices/);
  assert.match(why, /note "prices" is used \(direct\)\./);
  assert.match(not, /note "shop-hours" is not used:/);
});

test('/memory tag re-indexes a note from its current text; bad words, a secret or a missing note are refused with the reason', async () => {
  const dir = notesFolder();
  writeFileSync(join(dir, 'loose.txt'), 'the menu changes on Mondays');
  writeFileSync(join(dir, 'keys.txt'), 'my aws key is AKIAIOSFODNN7EXAMPLE');
  const s = session(dir);
  const good = await s.type('/memory tag loose about menu needed-for bookings', /in memory|not tagged/);
  const bad = await s.type('/memory tag loose about Shop Hours', /not tagged/);
  const secret = await s.type('/memory tag keys about aws', /not tagged/);
  const missing = await s.type('/memory tag nothing-here about x', /not tagged/);
  await s.end();
  assert.match(good, /✓ loose is in memory: about menu · needed for bookings/);
  const e = indexStore(dir).load().find((x) => x.name === 'loose');
  assert.deepEqual([e.about, e.needed_for, e.kind, e.digest], [['menu'], ['bookings'], 'fact', sha256('the menu changes on Mondays')]);
  assert.match(e.saved, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(bad, /✗ not tagged: about is 1 to 3 topic words \(lowercase letters, digits, hyphens\)/);
  assert.match(secret, /✗ not tagged: it looks like a password, key or card number/);
  assert.match(missing, /✗ not tagged: there is no note nothing-here/);
  assert.deepEqual(indexStore(dir).load().map((x) => x.name), ['loose'], 'only the good tag changed the index');
});

test('/memory forget removes the index entry and keeps the note file', async () => {
  const dir = notesFolder();
  seed(dir, { name: 'shop-hours', text: 'closes at 7 pm', about: ['shop-hours'] });
  const s = session(dir);
  const out = await s.type('/memory forget shop-hours', /removed|not removed/);
  const again = await s.type('/memory forget shop-hours', /no note/);
  await s.end();
  assert.ok(out.includes('removed from memory (the note file is kept: ' + join(dir, 'shop-hours.txt') + ')'), out);
  assert.deepEqual(indexStore(dir).load(), []);
  assert.ok(existsSync(join(dir, 'shop-hours.txt')), 'the file is kept');
  assert.equal(readFileSync(join(dir, 'shop-hours.txt'), 'utf8'), 'closes at 7 pm');
  assert.match(again, /no note named shop-hours in memory/);
});

test('/remember sends its words with prompt === task (no earlier messages around it)', async () => {
  const dir = notesFolder();
  const s = session(dir);
  await s.type('hello there', /ok/);
  await s.type('/remember on Sundays the shop closes at 7 pm', /ok/);
  await s.type('/remember', /remember <words>/);
  await s.end();
  assert.equal(s.calls.length, 2, 'a bare /remember sends nothing');
  const { p, opts } = s.calls[1];
  assert.equal(p, 'remember: on Sundays the shop closes at 7 pm');
  assert.equal(opts.task, p, 'prompt === task');
});

test('T8 /remember end to end: the real door gets it as a fresh request (not a short follow-up), it is SAVED, the screen shows the answer and the memory line', async (t) => {
  const QUOTE = 'on Sundays the shop closes at 7 pm';
  const remember = { name: 'shop-hours', quote: QUOTE, about: ['shop-hours'], needed_for: ['bookings'], kind: 'fact' };
  const talk = (about, extra = {}) => ({ v: 2, kind: 'talk', summary: 'a plain question', needs: [], success: [], about, ...extra });
  const c = await doorSetup({ door: [talk([]), talk(['shop-hours'], { remember })], deps: { memoryPick: 'on' } });
  t.after(() => c.stop());
  const r = replSession(c);
  t.after(() => r.end());
  await r.send('what is two plus two', (x) => /memory: /.test(x));
  const screen = await r.send('/remember ' + QUOTE, (x) => /Saved as note|Not saved/.test(x) && /memory: /.test(x));
  assert.match(screen, /Saved as note "shop-hours" \(about: shop-hours; needed for: bookings\)\. Read back confirmed\./);
  assert.match(screen, /memory: saved as note shop-hours \(read back confirmed\)/, 'fix 2: the save outcome is the whole line');
  assert.doesNotMatch(screen, /used 0 of/);
  const door = c.model.doors()[1].request.messages[1].content;
  assert.ok(door.includes('Request:\nremember: ' + QUOTE), 'the door got the remember request: ' + door.slice(-200));
  assert.ok(!door.includes('Earlier in this session') && !door.includes('what is two plus two'), 'and no earlier message around it');
  assert.doesNotMatch(screen, /nothing saved about shop-hours/, 'a topic just saved is not a gap');
  assert.equal(readFileSync(join(c.paths.notesDir, 'shop-hours.txt'), 'utf8'), QUOTE);
  const list = await r.send('/memory', (x) => /indexed ·/.test(x));
  assert.match(list, /shop-hours +fact · about shop-hours · needed for bookings/);
  const why = await r.send('/memory why shop-hours', (x) => /note "shop-hours"/.test(x));
  assert.match(why, /your last message was about: shop-hours/);
});
