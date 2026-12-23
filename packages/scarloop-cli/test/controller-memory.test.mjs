// The controller's device memory, through the real runtime bundle (the controller shell and its learning), the real
// store and the real signed audit chain. The OS is faked: a Calculator that answers the two snapshot reads and the
// press as the gateway would. Nothing here opens an app or calls a model.
//
//   the done-when: the same task ten times, each run with a freshly opened memory (as separate harness runs): run 1 calls T7; from run 2
//   the learned path replaces the call (zero model calls); the 5th attempt of the promoted path is the yardstick; a changed screen retires
//   the path; a failed claim check retires it; forget makes it unused; the store holds no name, value or word in clear.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeController } from '../src/controller-run.mjs';
import { APP_SITE_SUFFIX, MEMORY_AUDIT_FILE, appSiteKey, openControllerMemory } from '../src/controller-memory.mjs';
import { verifyAuditFiles } from '../src/audit.mjs';
import { makeFact } from '../src/site-memory/facts.mjs';

const runtime = await import('../dist/runtime.mjs');
const WS = '11111111-1111-4111-8111-111111111111';
const WORDS = 'Use Calculator to add 12 and 30.';
const GOAL = 'done :- app("Calculator"), elem(_, _, "42").';
const KEYS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'Add', 'Subtract', 'Equals', 'Clear'];
const press = (names) => names.map((name) => ({ verb: 'press', role: 'button', name, slot: null }));
const PLAN = (add = 'Add') => JSON.stringify({ steps: [{ verb: 'open', role: 'application', name: 'Calculator', slot: null }, ...press(['1', '2', add, '3', '0', 'Equals'])], goal: GOAL });
const OS = { platform: 'linux' }; // Time Machine exclusion is a macOS call; never run here

/** A Calculator behind the gateway's two tools. `rename` shows a key under another name; `lieAfter` makes reads after n snapshots show 41. */
function fakeCalculator({ rename = {}, dead = [], lieAfter = null } = {}) {
  let display = '0'; let acc = null; let op = null; let fresh = true; let snaps = 0;
  const shownName = (k) => rename[k] ?? k;
  const pressed = [];
  const screen = (text) => {
    const lines = ['Calculator', '  in window > display'];
    const keys = KEYS.map((k) => shownName(k));
    const shown = lieAfter !== null && snaps > lieAfter ? '41' : display;
    const out = [];
    let n = 1;
    if (text) { out.push('  in window > display', `  @e${n} statictext (unnamed) = "${shown}"`); n += 1; }
    out.push('  in window > keys');
    for (const [i, k] of keys.entries()) { out.push(`  @e${n} button "${k}" enabled${op !== null && KEYS[i] === op ? ',selected' : ''}`); n += 1; }
    return [lines[0], ...out].join('\n');
  };
  const doPress = (k) => { // by the key that was pressed (by position), so two keys shown under one name are two different keys
    if (dead.includes(k)) return;
    if (/^\d$/.test(k)) { display = fresh ? k : display + k; fresh = false; return; }
    if (k === 'Clear') { display = '0'; acc = null; op = null; fresh = true; return; }
    const cur = Number(display);
    if (op !== null && acc !== null && !fresh) { acc = op === 'Add' ? acc + cur : acc - cur; display = String(acc); } else acc = cur;
    op = k === 'Equals' ? null : k; fresh = true;
    if (op === null) display = String(acc);
  };
  const invoke = async (tool, args) => {
    if (tool === 'computer_use.snapshot') { snaps += 1; return { outcome: 'success', value: { status: 'ok', screen: screen(args.text === true) } }; }
    if (tool === 'computer_use.act') {
      const keys = KEYS.map((k) => shownName(k));
      const at = Number(String(args.ref).replace('@e', '')) - 1;
      if (keys[at] !== args.perceivedName) return { outcome: 'failure', error: 'DESKTOP_REF_UNRESOLVED' };
      doPress(KEYS[at]); pressed.push(args.perceivedName);
      // the act tool says delivered; the controller's own read-back judges whether the screen changed (a dead key does not change it)
      return { outcome: 'success', value: { status: 'verified', said: 'done', delivery: 'delivered_verified' } };
    }
    return { outcome: 'failure', error: 'unknown tool' };
  };
  return { invoke, pressed, get display() { return display; } };
}

function setup(t, sites = 'on') {
  const home = mkdtempSync(join(tmpdir(), 'qv-a68s3-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const open = (over = {}) => openControllerMemory({ home, workspaceId: WS, env: { SCARLOOP_SITES: sites }, privateKey, publicKey, auditKey: privateKey.export({ type: 'pkcs8', format: 'der' }), ...OS, ...over });
  return { home, open, privateKey, publicKey };
}

async function runOnce(open, calcOpts = {}, plan = PLAN()) {
  const calc = fakeCalculator(calcOpts);
  let chats = 0;
  const provider = { name: 'fake', modelOnly: true, async chat() { chats += 1; return { content: plan, toolCalls: [], wantsTools: false, finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'fake' }; } };
  const m = open();
  const result = await executeController({ runtime, invoke: calc.invoke, provider, words: WORDS, app: 'Calculator', memory: m ? m.forApp('Calculator') : null, now: () => Date.now() });
  return { result, chats, calc };
}

test('S3 done-when: ten runs, each with a freshly opened memory: T7 once, then the learned path; the yardstick on the 5th promoted attempt', async (t) => {
  const { home, open, publicKey } = setup(t);
  const rows = [];
  for (let run = 1; run <= 10; run += 1) {
    const { result, chats } = await runOnce(open);
    rows.push({ chats, word: result.word, outcome: result.learned?.outcome, used: result.learned?.used ?? null, learnedPath: result.learned?.learned, rungs: [...new Set(result.steps.map((s) => s.rung))].join(',') });
    assert.equal(result.word, 'done_proven', `run ${run}: ${result.words}`);
    assert.deepEqual(result.claim, { said: 'done', truth: 'done' });
    assert.equal(result.learning, undefined, 'the keyed learning record stays on the device side of the answer');
  }
  assert.deepEqual(rows.map((r) => r.chats), [1, 0, 0, 0, 0, 0, 1, 0, 0, 0]);
  assert.deepEqual(rows.map((r) => r.used), [null, 'trial', 'replayed', 'replayed', 'replayed', 'replayed', 'yardstick', 'replayed', 'replayed', 'replayed']);
  assert.deepEqual(rows.map((r) => r.rungs), ['C3', 'C2', 'C2', 'C2', 'C2', 'C2', 'C3', 'C2', 'C2', 'C2']);
  assert.equal(rows[0].learnedPath, true);
  // the store file and its audit: signed, verified, no clear text
  const dir = join(home, 'data', 'sites', WS);
  const files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
  assert.deepEqual(files, [`calculator${APP_SITE_SUFFIX}.jsonl`]);
  const bytes = readFileSync(join(dir, files[0]), 'utf8');
  for (const planted of ['Calculator', '"Add"', 'Equals', '"42"', '"12"', '"30"', 'add 12']) assert.equal(bytes.includes(planted), false, `the store holds ${planted} in clear`);
  assert.equal(verifyAuditFiles(join(home, 'data', MEMORY_AUDIT_FILE), publicKey, () => {}).ok, true, 'every write is a line of a verified signed chain');
  const m = open();
  assert.equal(m.signed, true, 'the store opened signed (not allowUnsigned)');
});

test('S3 shadow mode: runs are recorded and no learned path is ever used', async (t) => {
  const { open } = setup(t, 'shadow');
  const chats = [];
  for (let run = 1; run <= 3; run += 1) chats.push((await runOnce(open)).chats);
  assert.deepEqual(chats, [1, 1, 1]);
  assert.ok(open().forApp('Calculator').liveCount() > 0, 'shadow still writes what it learned');
});

test('S3 the switch off: no memory, nothing written (the run is S2\'s)', async (t) => {
  const { home, open } = setup(t, 'off');
  assert.equal(open(), null);
  const { result, chats } = await runOnce(open);
  assert.equal(chats, 1);
  assert.equal(result.learned, undefined);
  assert.throws(() => readdirSync(join(home, 'data', 'sites')), /ENOENT/);
});

test('S3 I8: a changed screen retires the path before any press and the run falls to T7; a failed claim check retires it; forget makes it unused', async (t) => {
  const { open } = setup(t);
  await runOnce(open); await runOnce(open); // learned, then promoted by its trial
  // a changed screen (Add shown as Plus)
  const changed = await runOnce(open, { rename: { Add: 'Plus' } }, PLAN('Plus'));
  assert.equal(changed.result.learned.outcome, 'mismatch');
  assert.ok(changed.result.learned.retired > 0, 'the path was retired');
  assert.equal(changed.chats, 1, 'the run fell to T7, not to a stop');
  assert.equal(changed.result.word, 'done_proven');
  assert.equal(changed.result.learned.learned, true, 'the new screen\'s run is the next candidate');
  // the Plus path: trial, then a failed claim check (the second fresh read shows 41)
  assert.equal((await runOnce(open, { rename: { Add: 'Plus' } }, PLAN('Plus'))).result.learned.used, 'trial');
  const lied = await runOnce(open, { rename: { Add: 'Plus' }, lieAfter: 26 }, PLAN('Plus'));
  assert.equal(lied.result.word, 'check_failed');
  assert.equal(lied.result.learned.outcome, 'claim_failed');
  assert.ok(lied.result.learned.retired > 0);
  assert.equal(lied.result.learned.learned, false);
  // nothing live is left for these words: the next run asks T7 again
  const after = await runOnce(open, { rename: { Add: 'Plus' } }, PLAN('Plus'));
  assert.equal(after.chats, 1);
  // forget everything: read back none live, and the next run asks T7 again
  const f = open().forget({ all: true });
  assert.equal(f.live, 0); assert.ok(f.retired > 0); assert.equal(f.apps, 1);
  assert.equal(open().forApp('Calculator').liveCount(), 0);
  assert.equal((await runOnce(open, { rename: { Add: 'Plus' } }, PLAN('Plus'))).chats, 1);
});

test('S3 I8: a press of the held path that does nothing retires it and is never repeated', async (t) => {
  const { open } = setup(t);
  await runOnce(open); await runOnce(open);
  const dead = await runOnce(open, { dead: ['3'] });
  assert.equal(dead.result.learned.outcome, 'mismatch');
  assert.ok(dead.result.learned.retired > 0);
  assert.equal(dead.chats, 0);
  assert.equal(dead.calc.pressed.filter((p) => p === '3').length, 1);
  assert.equal(dead.result.word, 'outcome_unknown');
});

test('S3: a memory whose file was changed by hand is refused by the signed digest; the run goes on without it and says why', async (t) => {
  const { home, open } = setup(t);
  await runOnce(open);
  const file = join(home, 'data', 'sites', WS, `calculator${APP_SITE_SUFFIX}.jsonl`);
  writeFileSync(file, readFileSync(file, 'utf8').replace('"replayed"', '"replayed"').replace(/"validFrom":\d/, '"validFrom":9'));
  const { result, chats } = await runOnce(open);
  assert.equal(chats, 1, 'no path was used');
  assert.match(result.learned.error, /could not be read \(STORE_(DIGEST_MISMATCH|BAD_LINE|TORN)/);
  assert.equal(result.word, 'done_proven');
});

test('S3 I7: the store refuses a learned fact that would keep a name or a goal word in clear', () => {
  const base = { src: 'run', builder: { name: 'cu_learner', version: '1' }, runId: 'r1', auditSeq: 0, validFrom: 1, evidence: 'e'.repeat(64), keyId: 'a'.repeat(16) };
  const h = 'b'.repeat(64);
  assert.ok(makeFact({ kind: 'cu_step', args: [h, 0, 'press', 'button', h, 0, 0], ...base }));
  assert.throws(() => makeFact({ kind: 'cu_step', args: [h, 0, 'press', 'button', 'Add', 0, 0], ...base }), /64-hex/);
  assert.ok(makeFact({ kind: 'cu_goal_dl', args: [h, `done :- elem(_, _, "${h}").`], ...base }));
  assert.throws(() => makeFact({ kind: 'cu_goal_dl', args: [h, 'done :- elem(_, _, "42").'], ...base }), /fixed list/);
  assert.throws(() => makeFact({ kind: 'cu_goal_dl', args: [h, `done :- elem(Total, _, "${h}").`], ...base }), /fixed list/);
  assert.throws(() => makeFact({ kind: 'cu_step', args: [h, 0, 'navigate', 'button', h, 0, 0], ...base }), /one of/);
});

test('S3 the app site key: a label under .app.invalid, never a real host; other characters add a hash so two apps never share a file', () => {
  assert.equal(appSiteKey('Calculator'), 'calculator.app.invalid');
  assert.equal(appSiteKey('System Settings'), 'system-settings.app.invalid');
  assert.notEqual(appSiteKey('zoom.us'), appSiteKey('zoom-us'));
  assert.match(appSiteKey('計算機'), /^h[0-9a-f]{10}\.app\.invalid$/);
});

// ----, B2: shadow and yardstick runs do not use the stored edges (rung C5) ----

/**
 * The plan's Add step names no control (role button, name null), so on the Calculator it has sixteen equally valid candidates (tier 2,
 * role alone): rung C5 can pick only one of them, the one whose press has a verified edge from this very screen. The model answers T4
 * with the number of the candidate that is the Add key (read from the numbered list the code made).
 */
function ambiguousModel() {
  const asked = { plan: 0, t4: 0 };
  const plan = JSON.stringify({ steps: [{ verb: 'open', role: 'application', name: 'Calculator', slot: null },
    ...['1', '2'].map((name) => ({ verb: 'press', role: 'button', name, slot: null })), { verb: 'press', role: 'button', name: null, slot: null },
    ...['3', '0', 'Equals'].map((name) => ({ verb: 'press', role: 'button', name, slot: null }))], goal: GOAL });
  const provider = { name: 'fake', modelOnly: true, async chat(req) {
    const user = String(req.messages.find((m) => m.role === 'user')?.content ?? '');
    let content;
    if (user.startsWith('Plan the steps')) { asked.plan += 1; content = plan; }
    else if (user.startsWith('The screen is not')) {
      asked.t4 += 1;
      const list = JSON.parse(/Candidates: (\[.*\])/.exec(user)[1]);
      content = String(list.find((c) => c.verb === 'press' && c.name === 'Add').n);
    } else content = '{}';
    return { content, toolCalls: [], wantsTools: false, finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'fake' };
  } };
  return { provider, asked };
}
async function runAmbiguous(open) {
  const calc = fakeCalculator();
  const { provider, asked } = ambiguousModel();
  const m = open();
  const result = await executeController({ runtime, invoke: calc.invoke, provider, words: WORDS, app: 'Calculator', memory: m ? m.forApp('Calculator') : null, now: () => Date.now() });
  return { result, asked, calc };
}
const C5_STEPS = (r) => r.result.steps.filter((s) => s.rung === 'C5').length;

test('S3 B2 control: in mode on, an ambiguous step the memory has a verified edge for is pressed by that edge (C5), with no T4 call', async (t) => {
  const { open } = setup(t, 'on');
  const first = await runAmbiguous(open);
  assert.equal(first.result.word, 'done_proven', first.result.words);
  assert.equal(first.asked.t4, 1, 'run 1 had to ask T4: two keys shown as Add');
  assert.ok(open().forApp('Calculator').liveCount() > 0);
  const second = await runAmbiguous(open);
  assert.equal(second.result.word, 'done_proven', second.result.words);
  assert.equal(second.asked.t4, 0, 'run 2 did not ask: the verified edge chose');
  assert.equal(C5_STEPS(second), 1, 'by rung C5');
});

test('S3 B2: in shadow mode the stored edge does NOT choose between two candidates: the model is asked again, no C5 press', async (t) => {
  const { open } = setup(t, 'shadow');
  await runAmbiguous(open);
  assert.ok(open().forApp('Calculator').liveCount() > 0, 'shadow recorded the edges (so the leak, if it existed, has something to read)');
  const second = await runAmbiguous(open);
  assert.equal(second.result.word, 'done_proven', second.result.words);
  assert.equal(second.asked.t4, 1, 'shadow behaves like off: it asks');
  assert.equal(C5_STEPS(second), 0, 'no step was chosen by rung C5');
  assert.equal(open().forApp('Calculator').load(WORDS, runtime).memory.edges.size, 0, 'load() hands a shadow run no edges');
});

test('S3 B2: a yardstick run is handed no edges (the slow way on purpose), while an ordinary run of the same path is', async (t) => {
  const { open } = setup(t, 'on');
  const loads = [];
  for (let run = 1; run <= 7; run += 1) {
    const l = open().forApp('Calculator').load(WORDS, runtime);
    loads.push({ yardstick: l.memory.yardstick, edges: l.memory.edges.size });
    await runOnce(open);
  }
  assert.deepEqual(loads.map((l) => l.yardstick), [false, false, false, false, false, false, true]);
  assert.equal(loads[0].edges, 0, 'run 1: nothing learned yet');
  for (const l of loads.slice(1, 6)) assert.ok(l.edges > 0, 'an ordinary run of a learned app is handed its edges');
  assert.equal(loads[6].yardstick && loads[6].edges, 0, 'the yardstick run (run 7) is handed none');
});
