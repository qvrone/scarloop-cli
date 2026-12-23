// findings M3 and m9: the instruction walk is visible to the person. renderRun prints one 'instructions' block (what
// was read, what was not, and why) right after the task line, wrapped, through safe(). m9: /settings instructions-walk
// and /status tell the value actually in force, including the SCARLOOP_INSTRUCTIONS_WALK override. Red until src/ui.mjs,
// src/providers.mjs and src/repl.mjs change (next round).
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderRun } from '../src/ui.mjs';
import { applySetting } from '../src/providers.mjs';
import { settingsStore } from '../src/compact.mjs';
import { startRepl } from '../src/repl.mjs';
import { cleanPath } from '../src/quote-block.mjs';
import { screen } from './screen.mjs';

const NL = String.fromCodePoint(10);
const CR = String.fromCodePoint(13);
const ESC = String.fromCodePoint(27);
const RLO = String.fromCodePoint(0x202e);
const PAD = ' '.repeat(13);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const OK = { status: 200, body: { runId: 'r', state: 'NO_EFFECTS', writable: true, answer: 'Hello there.', error: null, runOutcome: null, readCheck: null, toolCalls: [], usage: { totalTokens: 4000 }, budget: { maxTokens: 400_000 } } };

function tty({ models = null, settings, env, runTask } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true; output.columns = 100; output.rows = 30;
  let raw = '';
  output.on('data', (c) => { raw += c; });
  const tasks = [];
  const done = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws-1', model: 'Sarvam m', project: '/p' }, models,
    settings, env,
    runTask: async (p) => { tasks.push(p); return runTask ? runTask(p) : OK; }, audit: async () => ({ stdout: '' }) });
  const view = () => screen(raw, { cols: 100, rows: 30 }).filter(Boolean);
  return { input, tasks, raw: () => raw, view, key: async (k, ms = 30) => { input.write(k); await wait(ms); }, done };
}

function block(lines) {
  const at = lines.findIndex((l) => l.startsWith('instructions '));
  if (at < 0) return { at, text: '' };
  const parts = [lines[at]];
  for (let i = at + 1; i < lines.length && lines[i].startsWith(PAD); i += 1) parts.push(lines[i]);
  return { at, text: parts.map((l) => l.trim()).join(' ') };
}

test('M3b: renderRun shows what was read and what was not, in one block', () => {
  const b = {
    state: 'NO_EFFECTS', answer: 'ok', toolCalls: [],
    instructions: ['your own AGENTS.md', 'AGENTS.md', 'packages/web/AGENTS.md'],
    instructionNotes: [
      { path: 'x/CLAUDE.md', why: 'not read', reason: 'OUTSIDE_PROJECT: x' },
      { path: 'y/SCARLOOP.md', why: 'left out' },
      { path: 'packages/web/AGENTS.md', why: 'cut short' },
      { path: 'a/b', why: 'folders above not read' },
    ],
  };
  const out = renderRun(b, 'hi', { color: false }).split(NL);
  assert.equal(out.filter((l) => l.startsWith('instructions ')).length, 1, out.join(NL));
  const { at, text } = block(out);
  for (const want of [
    'read your own AGENTS.md, AGENTS.md, packages/web/AGENTS.md',
    'not read: x/CLAUDE.md (OUTSIDE_PROJECT: x)',
    'left out: y/SCARLOOP.md',
    'cut short: packages/web/AGENTS.md',
    'folders above a/b not read',
  ]) assert.ok(text.includes(want), 'missing "' + want + '" in: ' + text);
  const task = out.findIndex((l) => l.startsWith('task'));
  assert.ok(task >= 0, out.join(NL));
  assert.ok(at > task, 'the block comes after the task line' + NL + out.join(NL));
});

test('M3c: no block when nothing was read and nothing was lost', () => {
  const empty = renderRun({ state: 'NO_EFFECTS', answer: 'ok', toolCalls: [], instructions: [] }, 'hi', { color: false }).split(NL);
  assert.ok(!empty.some((l) => l.startsWith('instructions')), empty.join(NL));
  const missing = renderRun({ state: 'NO_EFFECTS', answer: 'ok', toolCalls: [] }, 'hi', { color: false }).split(NL);
  assert.ok(!missing.some((l) => l.startsWith('instructions')), missing.join(NL));
});

test('M3d: the block goes through safe()', () => {
  const b = {
    state: 'NO_EFFECTS', answer: 'ok', toolCalls: [],
    instructions: ['a' + ESC + '[31mb/AGENTS.md'],
    instructionNotes: [{ path: 'x/CLAUDE.md', why: 'not read', reason: 'bad' + RLO + 'reason' }],
  };
  const out = renderRun(b, 'hi', { color: false });
  assert.ok(out.includes('instructions'), out);
  assert.ok(!out.includes(ESC), 'no ESC reaches the terminal');
  assert.ok(!out.includes(RLO), 'no U+202E reaches the terminal');
});

test('m9a: /settings instructions-walk tells the value in force', () => {
  const settings = settingsStore(mkdtempSync(join(tmpdir(), 'iw-view-')));
  const forced = applySetting(['instructions-walk'], { settings, windows: null, runtime: null, env: { SCARLOOP_INSTRUCTIONS_WALK: 'off' } });
  assert.match(forced.line, /^instructions walk off/);
  assert.ok(forced.line.includes('SCARLOOP_INSTRUCTIONS_WALK=off is set and decides; saved: on'), forced.line);
  const plain = applySetting(['instructions-walk'], { settings, windows: null, runtime: null, env: {} });
  assert.equal(plain.line, 'instructions walk on');
  const set = applySetting(['instructions-walk', 'on'], { settings, windows: null, runtime: null, env: { SCARLOOP_INSTRUCTIONS_WALK: 'off' } });
  assert.equal(set.ok, true, set.line);
  assert.ok(set.line.endsWith('SCARLOOP_INSTRUCTIONS_WALK=off is set and still decides'), set.line);
  assert.equal(settings.load().instructionsWalk, 'on');
});

async function status(settings, env) {
  const t = tty({ settings, env });
  await t.key('/status');
  await t.key(CR, 60);
  const v = t.view().join(NL);
  t.input.end();
  await t.done;
  return v;
}

test('m9b: /status shows the instructions walk in force', async () => {
  const a = await status({ load: () => ({}) }, { SCARLOOP_INSTRUCTIONS_WALK: 'off' });
  assert.match(a, /instr\. walk +off \(SCARLOOP_INSTRUCTIONS_WALK\)/, a);
  const b = await status({ load: () => ({ instructionsWalk: 'off' }) }, {});
  assert.match(b, /instr\. walk +off/, b);
  assert.doesNotMatch(b, /SCARLOOP_INSTRUCTIONS_WALK/, b);
  const c = await status({ load: () => ({}) }, {});
  assert.match(c, /instr\. walk +on/, c);
});


const cp = (...ns) => String.fromCodePoint(...ns);
const MID = cp(0xb7);

test('N3: a folder name cannot forge a segment of the person line', () => {
  const b = {
    state: 'NO_EFFECTS', answer: 'ok', toolCalls: [],
    instructions: ['x ' + MID + ' not read: your own AGENTS.md (over 32 KB) ' + MID + ' read y/AGENTS.md'],
    instructionNotes: [{ path: 'z/CLAUDE.md', why: 'not read', reason: 'r) ' + MID + ' left out: w' }],
  };
  const out = renderRun(b, 'hi', { color: false }).split(NL);
  const { text } = block(out);
  const segs = text.split(' ' + MID + ' ');
  assert.equal(segs.length, 2, JSON.stringify(segs));
  assert.ok(segs[0].startsWith('instructions read x ? not read? your own AGENTS.md ?over 32 KB? ? read y/AGENTS.md'), JSON.stringify(segs[0]));
  for (const s of segs) {
    assert.ok(!s.startsWith('not read: your own'), JSON.stringify(s));
    assert.ok(!s.startsWith('left out: w'), JSON.stringify(s));
  }
});

test('N4d: /status names what the last task used', async () => {
  const t = tty({ settings: { load: () => ({}) }, env: {}, runTask: async () => ({ ...OK, body: { ...OK.body, instructionsWalk: 'off' } }) });
  await t.key('say hi');
  await t.key(CR, 150);
  await t.key('/status');
  await t.key(CR, 60);
  const v = t.view().join(NL);
  t.input.end();
  await t.done;
  assert.equal(t.tasks.length, 1, v);
  assert.match(v, /instr\. walk +on, last task off/, v);
});


test('n8: no dot look-alike reaches the person line, at every site', () => {
  const DOT_POINTS = [0xb7, 0x0387, 0x2219, 0x22c5, 0x2027, 0x2022, 0x30fb, 0xff65];
  const DOTS = DOT_POINTS.map((n) => cp(n));
  const forge = (d) => 'x ' + d + ' left out: fake';
  const sites = [
    ['read', (F) => ({ instructions: [F] })],
    ['not read path', (F) => ({ instructionNotes: [{ path: F, why: 'not read', reason: 'r' }] })],
    ['not read reason', (F) => ({ instructionNotes: [{ path: 'p', why: 'not read', reason: F }] })],
    ['left out', (F) => ({ instructionNotes: [{ path: F, why: 'left out' }] })],
    ['cut short', (F) => ({ instructionNotes: [{ path: F, why: 'cut short' }] })],
    ['folders above', (F) => ({ instructionNotes: [{ path: F, why: 'folders above not read' }] })],
    ['other', (F) => ({ instructionNotes: [{ path: F, why: 'odd' }] })],
  ];
  for (const [site, make] of sites) {
    DOTS.forEach((d, i) => {
      const tag = site + ' U+' + DOT_POINTS[i].toString(16);
      const b = { state: 'NO_EFFECTS', answer: 'ok', toolCalls: [], ...make(forge(d)) };
      const { text } = block(renderRun(b, 'hi', { color: false }).split(NL));
      assert.ok(text.length > 0, 'no block: ' + tag);
      for (let k = 0; k < DOTS.length; k++) {
        assert.ok(!text.includes(DOTS[k]), tag + ' shows U+' + DOT_POINTS[k].toString(16) + ': ' + JSON.stringify(text));
      }
    });
  }
});


test('m4a: the person line allows only path characters, at every site', () => {
  const sites = [
    ['read', (F) => ({ instructions: [F] })],
    ['not read path', (F) => ({ instructionNotes: [{ path: F, why: 'not read', reason: 'r' }] })],
    ['not read reason', (F) => ({ instructionNotes: [{ path: 'p', why: 'not read', reason: F }] })],
    ['left out', (F) => ({ instructionNotes: [{ path: F, why: 'left out' }] })],
    ['cut short', (F) => ({ instructionNotes: [{ path: F, why: 'cut short' }] })],
    ['folders above', (F) => ({ instructionNotes: [{ path: F, why: 'folders above not read' }] })],
    ['other', (F) => ({ instructionNotes: [{ path: F, why: 'odd' }] })],
  ];
  const POINTS = [0x2e31, 0x2e33, 0x1427, 0x318d, 0xa78f, 0x2024, 0xff08, 0xff09, 0xff0c, 0x1f600, 0x3a, 0x22, 0x27, 0x3c, 0x7c];
  for (const [site, make] of sites) {
    for (const n of POINTS) {
      if (n === 0x3a && site === 'not read reason') continue;
      const tag = site + ' U+' + n.toString(16);
      const b = { state: 'NO_EFFECTS', answer: 'ok', toolCalls: [], ...make('x' + cp(n) + 'y') };
      const { text } = block(renderRun(b, 'hi', { color: false }).split(NL));
      assert.ok(text.length > 0, 'no block: ' + tag);
      assert.ok(text.includes('x?y'), tag + ' no x?y: ' + JSON.stringify(text));
      assert.ok(!text.includes('x' + cp(n) + 'y'), tag + ' shows: ' + JSON.stringify(text));
    }
  }
});

// ----: review round 4 rows carried over ----

test('R4-5 letter and digit look-alikes of a dot, comma or colon never reach the person line', () => {
  // the same sites as m4a (copied so m4a stays as it is)
  const sites = [
    ['read', (F) => ({ instructions: [F] })],
    ['not read path', (F) => ({ instructionNotes: [{ path: F, why: 'not read', reason: 'r' }] })],
    ['not read reason', (F) => ({ instructionNotes: [{ path: 'p', why: 'not read', reason: F }] })],
    ['left out', (F) => ({ instructionNotes: [{ path: F, why: 'left out' }] })],
    ['cut short', (F) => ({ instructionNotes: [{ path: F, why: 'cut short' }] })],
    ['folders above', (F) => ({ instructionNotes: [{ path: F, why: 'folders above not read' }] })],
    ['other', (F) => ({ instructionNotes: [{ path: F, why: 'odd' }] })],
  ];
  const POINTS = [0x0660, 0x06f0, 0x18df, 0x02d1, 0x0971, 0xa4f8, 0xa4f9, 0xa4fd, 0x02d0, 0x2c];
  for (const [site, make] of sites) {
    for (const n of POINTS) {
      const tag = site + ' U+' + n.toString(16);
      const b = { state: 'NO_EFFECTS', answer: 'ok', toolCalls: [], ...make('x' + cp(n) + 'y') };
      const { text } = block(renderRun(b, 'hi', { color: false }).split(NL));
      assert.ok(text.length > 0, 'no block: ' + tag);
      assert.ok(text.includes('x?y'), tag + ' no x?y: ' + JSON.stringify(text));
      assert.ok(!text.includes('x' + cp(n) + 'y'), tag + ' shows: ' + JSON.stringify(text));
    }
  }
});

test('R4-6 the cut mark shows its count as a number', () => {
  const E = cp(0x2026);
  const path = cleanPath('p'.repeat(250) + '/AGENTS.md');
  const m = /\(\+(\d+)\)/.exec(path);
  assert.ok(m, JSON.stringify(path));
  const mark = E + '(+' + m[1] + ')' + E;
  assert.ok(path.includes(mark), JSON.stringify(path));
  // the path has no space, so a wrap is undone by dropping the spaces block() put between the lines
  const shown = (b) => block(renderRun({ state: 'NO_EFFECTS', answer: 'ok', toolCalls: [], ...b }, 'hi', { color: false }).split(NL)).text;
  for (const [site, b] of [['read', { instructions: [path] }], ['left out', { instructionNotes: [{ path, why: 'left out' }] }]]) {
    const text = shown(b);
    assert.ok(text.length > 0, 'no block: ' + site);
    const flat = text.split(' ').join('');
    assert.ok(flat.includes(mark), site + ': ' + JSON.stringify(text));
    assert.ok(!flat.includes('??+'), site + ': ' + JSON.stringify(text));
  }
  // only cleanPath's own mark is kept: a folder literally named 'a(+5)b' still shows its brackets as '?'
  const forged = shown({ instructions: ['a(+5)b/AGENTS.md'] });
  assert.ok(forged.includes('a?+5?b'), JSON.stringify(forged));
});

test('m4b: ordinary names in any script survive', () => {
  const path = cp(0x0d2e, 0x0d32, 0x0d2f, 0x0d3e, 0x0d33, 0x0d02) + '/' + cp(0x0939, 0x093f, 0x0928, 0x094d, 0x0926, 0x0940) + '/' + cp(0x6f22, 0x5b57) + '/a_b-c+d@e~f g.md';
  const b = { state: 'NO_EFFECTS', answer: 'ok', toolCalls: [], instructions: [path], instructionNotes: [{ path: 'p', why: 'not read', reason: 'OUTSIDE_PROJECT: p is outside' }] };
  const { text } = block(renderRun(b, 'hi', { color: false }).split(NL));
  assert.ok(text.includes('read ' + path), JSON.stringify(text));
  assert.ok(text.includes('not read: p (OUTSIDE_PROJECT: p is outside)'), JSON.stringify(text));
});
