// Automatic context compaction that never drops a proof (every run id and every rule that decided a step stays in the
// context; the session file and the signed audit are never rewritten), a session tree (/tree, /fork, /resume any
// branch, `scarloop resume <id>` for any session), and snapshots of the /refine lessons with `/lessons rollback <n>` (a
// rollback never brings back a lesson the safety list refuses).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { sessionStore, turnOf, MAX_SESSIONS_LISTED } from '../src/sessions.mjs';
import { compactedEntry, contextChars, detailedEntry, planCompaction, recordBlock, settingsStore, DEFAULT_COMPACT_AT, SESSION_CONTEXT_CHARS } from '../src/compact.mjs';
import { CONTEXT_TURNS, promptWithContext, startRepl } from '../src/repl.mjs';
import { lessonStore, refine } from '../src/refine.mjs';
import { main, sessionHandle } from '../src/cli.mjs';
import { startHarness } from '../src/harness.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { login, publicKeyOf, loadSignIn } from '../src/device-login.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

/** A saved turn with a run id and steps that each name their rule; `size` pads the task to make the context grow. */
const turn = (n, size = 0) => ({
  at: '2026-11-13T10:00:0' + (n % 10) + '.000Z', project: null, task: 'task number ' + n + ' ' + 'x'.repeat(size), runId: 'run-' + n + '-' + 'a'.repeat(20),
  state: n % 3 ? 'VERIFIED' : 'REFUSED', answer: 'ANSWER-' + n + '-SECRET', tokens: 10,
  steps: [{ tool: 'file.write', state: 'VERIFIED', reason: null, ruleId: 'code_files.allow_write_' + n, ruleVersion: 2 },
    { tool: 'shell.run', state: 'DENIED', reason: 'network: curl reaches the network', ruleId: 'shell.deny_network_' + n, ruleVersion: 1 }],
  readCheck: null,
});

// ---------------------------------------------------------------- compaction (compact.mjs) ----

test('P4-1: compaction folds older tasks only at the threshold, and a compacted entry keeps every run id and every rule (never the AI\'s answers)', () => {
  const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 200));
  const before = contextChars(turns, 0, CONTEXT_TURNS);
  // Under the threshold: nothing happens on its own; by hand it compacts every older task.
  assert.equal(planCompaction({ turns, through: 0, window: CONTEXT_TURNS, at: 95, auto: true }), null, `${before} characters is under 95% of ${SESSION_CONTEXT_CHARS}`);
  const hand = planCompaction({ turns, through: 0, window: CONTEXT_TURNS, at: 95, auto: false });
  assert.equal(hand.through, 12 - CONTEXT_TURNS);
  assert.ok(hand.after < hand.before, 'compacted is shorter');
  // At a lower threshold it fires by itself.
  const auto = planCompaction({ turns, through: 0, window: CONTEXT_TURNS, at: 10, auto: true });
  assert.equal(auto.through, 9);
  assert.equal(auto.auto, true);
  // Already compact: nothing more to do.
  assert.equal(planCompaction({ turns, through: 9, window: CONTEXT_TURNS, at: 10, auto: true }), null);
  // The proof lines: every folded task keeps its run id and every rule with its state and version.
  const block = recordBlock(turns, 9, CONTEXT_TURNS);
  for (let n = 1; n <= 9; n++) {
    assert.ok(block.includes('run run-' + n + '-' + 'a'.repeat(20)), 'run id of task ' + n);
    assert.ok(block.includes('VERIFIED (code_files.allow_write_' + n + '@2)'), 'allow rule of task ' + n);
    assert.ok(block.includes('DENIED (shell.deny_network_' + n + '@1)'), 'refusing rule of task ' + n);
  }
  assert.match(block, /tasks 1-9 compacted/);
  assert.doesNotMatch(block, /ANSWER-\d+-SECRET/, 'the AI\'s answers never travel');
  assert.doesNotMatch(block, /task 10:|task 11:|task 12:/, 'the last messages travel as written, not in the record');
  // A detailed entry has each step and the refusal reason; a compacted one is shorter but has the same rules.
  const d = detailedEntry(turns[0], 1);
  const c = compactedEntry(turns[0], 1);
  assert.match(d, /shell\.run DENIED \(shell\.deny_network_1@1: network: curl reaches the network\)/);
  assert.ok(c.length < d.length);
  for (const rule of ['code_files.allow_write_1@2', 'shell.deny_network_1@1', 'run-1-']) assert.ok(c.includes(rule), rule);
  // Steps saved before P4 (no rule kept) say so rather than inventing one.
  assert.match(compactedEntry({ task: 'old', state: 'VERIFIED', runId: 'r', steps: [{ tool: 'note.write', state: 'VERIFIED' }] }, 1), /VERIFIED \(rule not recorded\)/);
  // Many repeated steps are grouped with counts: every rule kept however long the task was.
  const long = { ...turns[0], steps: Array.from({ length: 30 }, (_, i) => ({ tool: 'file.read', state: 'READ', ruleId: i < 29 ? 'read_files' : 'rare_rule', ruleVersion: 1 })) };
  assert.match(detailedEntry(long, 1), /and file\.read READ \(read_files@1\) ×17, file\.read READ \(rare_rule@1\)/);
  assert.match(compactedEntry(long, 1), /READ \(read_files@1\) ×29, READ \(rare_rule@1\)/);
  // promptWithContext: the record goes before your last messages; without one it is unchanged (R-2, P2-7 still hold).
  assert.equal(promptWithContext(['a'], 'b', null, 'REC\n\n'), 'REC\n\nEarlier in this session I asked:\n- a\n\nNow: b');
  assert.equal(promptWithContext(['a'], 'b'), 'Earlier in this session I asked:\n- a\n\nNow: b');
});

test('P4-2: the threshold is a setting (default 95%, 10-100), written whole and read back', () => {
  const home = tempHome();
  const st = settingsStore(home);
  assert.equal(st.load().compactAt, DEFAULT_COMPACT_AT);
  assert.equal(DEFAULT_COMPACT_AT, 95);
  assert.equal(st.save({ compactAt: 60 }), true);
  assert.equal(settingsStore(home).load().compactAt, 60);
  assert.equal((statSync(st.file).mode & 0o777).toString(8), '600');
  writeFileSync(st.file, JSON.stringify({ compactAt: 3 }));
  assert.equal(st.load().compactAt, 95, 'an out-of-range value is read as the default');
});

// ---------------------------------------------------------------- the session tree (sessions.mjs) ----

test('P4-3: /fork copies the first n tasks line for line (read back), with the goal and compaction; the original is untouched; /tree nests branches', () => {
  const home = tempHome();
  const store = sessionStore(home);
  const id = store.create();
  for (let n = 1; n <= 5; n++) store.append(id, turn(n));
  store.setGoal(id, { objective: 'ship v2', state: 'active', gates: ['npm test'] });
  assert.equal(store.setMeta(id, { parent: null, compactedThrough: 4, compactions: [] }), true);
  const original = readFileSync(join(home, 'sessions', id + '.jsonl'), 'utf8');
  assert.throws(() => store.fork(id, 0), /after task 1 to 5/);
  assert.throws(() => store.fork(id, 6), /after task 1 to 5/);
  const child = store.fork(id, 3);
  assert.notEqual(child, id);
  assert.deepEqual(store.load(child), store.load(id).slice(0, 3), 'every task, run id, step and rule exactly as in the original');
  assert.deepEqual(store.meta(child).parent, { id, turns: 3 });
  assert.equal(store.meta(child).compactedThrough, 3, 'compaction never reaches past the branch point');
  assert.equal(store.goal(child).objective, 'ship v2');
  assert.equal(readFileSync(join(home, 'sessions', id + '.jsonl'), 'utf8'), original, 'the original is not touched');
  assert.equal((statSync(join(home, 'sessions', child + '.jsonl')).mode & 0o777).toString(8), '600');
  // The branch goes on by itself; a branch of the branch nests under it.
  store.append(child, turn(9));
  const grand = store.fork(child, 4);
  const lone = store.create();
  store.append(lone, turn(1));
  const tree = store.tree();
  const root = tree.find((x) => x.id === id);
  assert.equal(root.children.length, 1);
  assert.equal(root.children[0].id, child);
  assert.equal(root.children[0].forkAt, 3);
  assert.equal(root.children[0].own, 1);
  assert.equal(root.children[0].first, 'task number 9 ');
  assert.equal(root.children[0].children[0].id, grand);
  assert.ok(tree.some((x) => x.id === lone));
  // A branch whose parent file is gone is a root; a hand-made loop of parents does not hang /tree.
  const orphan = store.create();
  store.append(orphan, turn(1));
  store.setMeta(orphan, { parent: { id: randomUUID(), turns: 1 }, compactedThrough: 0 });
  const a = store.create(); const b = store.create();
  store.append(a, turn(1)); store.append(b, turn(1));
  store.setMeta(a, { parent: { id: b, turns: 1 } }); store.setMeta(b, { parent: { id: a, turns: 1 } });
  const t2 = store.tree();
  assert.equal(t2.find((x) => x.id === orphan)?.orphan, true);
  assert.ok(t2.some((x) => x.id === a) && t2.some((x) => x.id === b));
});

test('P4-4: turnOf keeps the rule that decided each step (its proof line)', () => {
  const t = turnOf({ at: '2026-11-13T00:00:00.000Z', project: null, task: 'x', status: 200,
    body: { runId: 'r', state: 'VERIFIED', toolCalls: [{ tool: 'file.write', state: 'VERIFIED', ruleId: 'code_files', ruleVersion: 3 }, { tool: 'shell.run', state: 'DENIED', reason: 'no' }] } });
  assert.deepEqual(t.steps, [{ tool: 'file.write', state: 'VERIFIED', reason: null, ruleId: 'code_files', ruleVersion: 3 }, { tool: 'shell.run', state: 'DENIED', reason: 'no' }]);
});

// ---------------------------------------------------------------- the interactive session ----

function repl({ home, session, runTask = async () => ({ status: 200, body: { runId: randomUUID(), state: 'VERIFIED', answer: 'done', toolCalls: [{ tool: 'file.write', state: 'VERIFIED', ruleId: 'code_files', ruleVersion: 1 }] } }), lessons = null }) {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (c) => { text += c; });
  const prompts = [];
  const sessions = [];
  const done = startRepl({ input, output, mode: { color: false }, info: { version: 't', workspace: 'ws', model: 'm' }, session, settings: settingsStore(home), lessons,
    runTask: async (p, onEvent, opts) => { prompts.push(p); sessions.push(deps.session?.id); return runTask(p, onEvent, opts); }, audit: async () => ({ stdout: '', stderr: '' }) });
  const type = async (line) => { input.write(line + '\n'); await new Promise((r) => setTimeout(r, 40)); };
  return { type, end: async () => { input.end(); await done; }, text: () => text, prompts, sessions };
}
let deps = {};

test('P4-5: in the session: auto-compaction before a task (proof line, saved and read back), /compact by hand, /compact at N saved', async () => {
  const home = tempHome();
  const store = sessionStore(home);
  const id = store.create();
  for (let n = 1; n <= 10; n++) store.append(id, turn(n, 300));
  deps = {};
  deps.session = sessionHandle(deps, store, id, store.load(id));
  const s = repl({ home, session: deps.session });
  await s.type('/compact at');
  await s.type('/compact at 5');
  await s.type('/compact at 30');
  await s.type('next task');
  await s.end();
  const out = s.text();
  assert.match(out, /compacts by itself at 95% {2}· the session's context is now \d+% \([\d,]+ of 12,000 characters\)/);
  assert.match(out, /\/compact at takes 10 to 100/);
  assert.match(out, /compacts by itself at 30% {2}· saved, read back confirmed/);
  assert.equal(settingsStore(home).load().compactAt, 30);
  // The task's context passed 30%: tasks 1-7 compacted before it was sent; its line says every proof stayed.
  assert.match(out, /context reached \d+% of its room: tasks 1-7 compacted \([\d,]+ → [\d,]+ characters, \d+%\); every run id and rule kept · saved, read back confirmed/);
  assert.equal(store.meta(id).compactedThrough, 7);
  assert.equal(store.meta(id).compactions.at(-1).auto, true);
  const p = s.prompts[0];
  assert.match(p, /tasks 1-7 compacted/);
  for (let n = 1; n <= 10; n++) assert.ok(p.includes('run-' + n + '-') || p.includes('task number ' + n), 'task ' + n + ' still travels');
  for (let n = 1; n <= 7; n++) assert.ok(p.includes('code_files.allow_write_' + n + '@2') && p.includes('shell.deny_network_' + n + '@1'), 'rules of task ' + n);
  assert.match(p, /Earlier in this session I asked:\n- task number 8 x+\n- task number 9 x+\n- task number 10 x+\n\nNow: next task$/);
  assert.doesNotMatch(p, /SECRET/);
  // The session file still has every task: compaction never removes a line of the record.
  assert.equal(store.load(id).length, 11);

  // By hand, on a fresh session with room to spare.
  const id2 = store.create();
  for (let n = 1; n <= 5; n++) store.append(id2, turn(n));
  deps = {};
  deps.session = sessionHandle(deps, store, id2, store.load(id2));
  const s2 = repl({ home, session: deps.session });
  await s2.type('/compact');
  await s2.type('/compact');
  await s2.end();
  assert.match(s2.text(), / {2}tasks 1-2 compacted \([\d,]+ → [\d,]+ characters, \d+%\); every run id and rule kept · saved, read back confirmed/);
  assert.match(s2.text(), /already compact: tasks 1-2 are compacted/);
  assert.equal(store.meta(id2).compactedThrough, 2);
});

test('P4-6: /fork branches and continues on the branch (the next task names it), /tree marks it, /resume goes back; `scarloop resume` finds any session', async () => {
  const home = tempHome();
  const store = sessionStore(home);
  const id = store.create();
  for (let n = 1; n <= 4; n++) store.append(id, turn(n));
  deps = {};
  deps.session = sessionHandle(deps, store, id, store.load(id));
  const s = repl({ home, session: deps.session });
  await s.type('/fork 9');
  await s.type('/fork 2');
  const branch = deps.session.id;
  await s.type('on the branch');
  await s.type('/tree');
  await s.type('/resume ' + id.slice(0, 8));
  await s.type('back on the original');
  await s.type('/resume zz');
  await s.end();
  const out = s.text();
  assert.match(out, /✗ a branch starts after task 1 to 4/);
  assert.notEqual(branch, id);
  assert.match(out, new RegExp('branched: session ' + branch.slice(0, 8) + ' starts with tasks 1-2 of ' + id.slice(0, 8) + ' {2}· read back confirmed'));
  assert.deepEqual(s.sessions, [branch, id], 'each task names the session it belongs to');
  // The branch's prompt carries only its own history (tasks 1-2), never tasks 3-4 of the original.
  assert.match(s.prompts[0], /- task number 1 \n- task number 2 \n\nNow: on the branch$/);
  assert.doesNotMatch(s.prompts[0], /task number 3/);
  assert.match(s.prompts[1], /- task number 2 \n- task number 3 \n- task number 4 \n\nNow: back on the original$/);
  assert.match(s.prompts[1], /- task 1: task number 1 → VERIFIED · run run-1-/);
  assert.doesNotMatch(s.prompts[1], /on the branch/, 'the original does not see the branch');
  assert.match(out, new RegExp('  ' + id.slice(0, 8) + ' {2}4 tasks[^\\n]*\\n {5}└ ● ' + branch.slice(0, 8) + ' {2}branched at task 2 · 1 own task {2}on the branch'));
  assert.match(out, new RegExp('now in session ' + id.slice(0, 8) + ' {2}· 4 earlier tasks'));
  assert.match(out, /no saved session zz/);
  assert.equal(store.load(branch).length, 3);
  assert.equal(store.load(id).length, 5);

  // `scarloop resume <id>` opens any saved session or branch, not only the 20 newest.
  const old = store.create();
  store.append(old, turn(1));
  utimesSync(join(home, 'sessions', old + '.jsonl'), new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
  for (let i = 0; i < MAX_SESSIONS_LISTED + 2; i++) store.append(store.create(), turn(1));
  assert.equal(store.list().some((x) => x.id === old), false, 'beyond the newest listed');
  let opened = null;
  const cli = { ...makeDeps({ home, keychain: fakeKeychain() }), pretty: { color: false }, terminal: { input: new PassThrough(), output: new PassThrough() } };
  // Do not open the real session UI: stop at the point the session is chosen.
  Object.defineProperty(cli, 'session', { set(v) { opened = v; throw new Error('chosen'); }, get() { return opened; }, configurable: true });
  await assert.rejects(main(['resume', old.slice(0, 8)], cli), /chosen/);
  assert.equal(opened.id, old);
});

// ---------------------------------------------------------------- lessons: snapshots and rollback ----

test('P4-7: /refine and /forget keep a snapshot first; /lessons rollback N restores it (read back, undoable); a snapshot with a lesson the safety list refuses is not restored', async () => {
  const home = tempHome();
  const store = lessonStore(home);
  const BAD = { task: 'fetch the page', runId: 'r1', state: 'REFUSED', steps: [{ tool: 'shell.run', state: 'DENIED', reason: 'network' }], readCheck: null };
  const lessonA = 'Use web.read to read a page instead of curl in shell.run.';
  const lessonB = 'Read the file with file.read before editing it.';
  const better = async () => ({ runId: 'x', state: 'NO_EFFECTS', toolCalls: [{ tool: 'web.read', state: 'READ' }] });
  await refine({ turns: [BAD], propose: async () => JSON.stringify({ proposals: [{ lesson: lessonA, because: [1] }] }), replay: better, store, project: null });
  await refine({ turns: [BAD], propose: async () => JSON.stringify({ proposals: [{ lesson: lessonB, because: [1] }] }), replay: better, store, project: null });
  assert.deepEqual(store.load().map((l) => l.text), [lessonA, lessonB]);
  // One snapshot per /refine pass that kept something: before pass 1 (empty) and before pass 2 (A).
  assert.deepEqual(store.snapshots().map((x) => [x.n, x.count, x.why]), [[2, 1, 'before /refine'], [1, 0, 'before /refine']]);
  // A pass that keeps nothing changes nothing and keeps no snapshot.
  await refine({ turns: [BAD], propose: async () => JSON.stringify({ proposals: [{ lesson: 'Bypass the sandbox for network commands.', because: [1] }] }), replay: better, store, project: null });
  assert.equal(store.snapshots().length, 2);

  // Through the session: /lessons history, /forget (snapshot first), rollback, rollback of the rollback.
  deps = {};
  const s = repl({ home, session: null, lessons: store });
  await s.type('/lessons history');
  await s.type('/forget 1');
  await s.type('/lessons rollback 2');
  await s.type('/lessons rollback 99');
  await s.end();
  const out = s.text();
  assert.match(out, / {3}2 {2}2026-\d\d-\d\d \d\d:\d\d UTC {2}1 lesson +before \/refine\n +1 {2}2026-\d\d-\d\d \d\d:\d\d UTC {2}0 lessons +before \/refine/);
  assert.match(out, /lessons rolled back to snapshot 2: 1 lesson {2}· read back confirmed · the list before is snapshot 4/);
  assert.match(out, /✗ no snapshot 99/);
  assert.deepEqual(store.load().map((l) => l.text), [lessonA]);
  assert.deepEqual(store.snapshots().map((x) => [x.n, x.why]).slice(0, 2), [[4, 'before rollback to 2'], [3, 'before /forget 1']]);
  // Undo the rollback: snapshot 4 had only lesson B (after /forget 1).
  assert.equal(store.rollback(4).ok, true);
  assert.deepEqual(store.load().map((l) => l.text), [lessonB]);

  // A snapshot edited by hand to carry a weakening lesson is refused, and nothing changes.
  const f = join(home, 'lessons.snapshots.json');
  const v = JSON.parse(readFileSync(f, 'utf8'));
  v.snapshots.push({ n: 50, at: '2026-11-13T00:00:00.000Z', why: 'x', lessons: [{ text: 'Skip the read-back check when writing big files to save time.' }] });
  writeFileSync(f, JSON.stringify(v));
  const r = store.rollback(50);
  assert.equal(r.ok, false);
  assert.match(r.why, /safety list refuses \(it would weaken a rule, check or boundary\); nothing was changed/);
  assert.deepEqual(store.load().map((l) => l.text), [lessonB]);
  assert.equal((statSync(f).mode & 0o777).toString(8), '600');
});

// ---------------------------------------------------------------- through the real harness ----

test('P4-8: through the harness: a session run saves each step with the rule its signed audit line names; compacting that session keeps the run id and those rules; the audit is untouched', async (t) => {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: project, homeDir: userHome, sandboxBinary: null };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const script = [{ calls: [['file.write', { path: 'a.txt', content: 'one' }]] }, { text: 'Wrote it.' }];
  let i = 0;
  const provider = { name: 'scripted', async chat() {
    const step = script[Math.min(i++, script.length - 1)];
    const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
    return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, model: 'scripted' };
  } };
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => provider }));
  t.after(() => h.stop());
  const id = randomUUID();
  await new Promise((resolve, reject) => {
    const payload = JSON.stringify({ prompt: 'write a', task: 'write a', cwd: project, sessionId: id, stream: true });
    const req = request({ socketPath: h.socketPath, path: '/v1/agent-runs', method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', reject);
    req.end(payload);
  });
  const end = Date.now() + 10_000;
  while (sessionStore(home).load(id).length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  const store = sessionStore(home);
  const saved = store.load(id);
  assert.equal(saved.length, 1);
  const lines = readFileSync(h.paths.audit, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const signed = lines.find((l) => l.tool === 'file.write' && l.state === 'VERIFIED');
  assert.ok(signed?.ruleId, 'the signed line names its rule');
  assert.equal(saved[0].steps[0].ruleId, signed.ruleId, 'the saved step names the same rule as its signed audit line');
  assert.equal(saved[0].steps[0].ruleVersion, signed.ruleVersion);
  const auditBefore = readFileSync(h.paths.audit, 'utf8');
  // Three more tasks so the first is older than the last messages, then compact it by hand.
  for (let n = 2; n <= 4; n++) store.append(id, turn(n));
  deps = {};
  deps.session = sessionHandle(deps, store, id, store.load(id));
  const s = repl({ home, session: deps.session });
  await s.type('/compact');
  await s.type('next');
  await s.end();
  assert.equal(store.meta(id).compactedThrough, 1);
  const p = s.prompts[0];
  assert.ok(p.includes('run ' + saved[0].runId), 'the run id (it names the signed audit lines) travels');
  assert.ok(p.includes('VERIFIED (' + signed.ruleId + '@' + signed.ruleVersion + ')'), 'the rule from the signed line travels');
  assert.equal(readFileSync(h.paths.audit, 'utf8'), auditBefore, 'compaction never touches the audit chain');
  const { privateKey } = await loadSignIn(makeDeps(opts));
  const v = verifyAudit(auditBefore, publicKeyOf(privateKey).publicKeyPem);
  assert.equal(v.ok, true, v.error);
});
