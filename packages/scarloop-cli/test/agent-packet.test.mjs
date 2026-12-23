// t.router.packet and t.router.packet_redact (design draft 10, 3.10.1 (g) "The state packet", review minors N7 and
// N8). The packet is built and rendered by code from the run results; check tails go through commandTail, the diff
// through detect + maskText (secret classes only, no line cut). The maskers are scripted fakes here, shaped like the
// real ones (libs/agent-runtime/src/guard/detect.ts, project-reasoner/command-tail.ts), except one test that loads the
// REALLY BUILT bundle dist/steps.mjs. No network, no real agent, no model. Every secret below is obviously fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import {
  DIFF_TOO_LARGE_TEXT, OUTPUT_WITHHELD, PACKET_LIMIT, PacketTooLarge, SECRET_PATH_TEXT,
  assertGoalFits, buildPacket, loadMaskers, loadSecretPaths, maskDiff, maskTail, renderPacket, runTask,
} from '../src/agent-route.mjs';
import { writeTask } from '../src/agent-ledger.mjs';
import { routerDeps, tempDirs } from './fake-acp-run.mjs';

const KEY = 'sk-FAKEtestkey0123456789abcd';
const AWS = 'AKIAFAKEFAKEFAKE1234';
const PASSWORD = 'Hq7xLm2Pw9Zk';
const EMAIL = 'arun@example.test';
const CHECK = 'node scripts/check-readme.mjs';
const LOCK_HASH = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9';

// ---------------------------------------------------------------- scripted maskers (the real ones' shapes)

/** maskText, the same logic as guard/detect.ts: merged spans, each replaced by one mask. */
function fakeMaskText(text, findings, mask = '█') {
  const sorted = [...findings].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const { start, end } of sorted) {
    const last = merged[merged.length - 1];
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else merged.push({ start, end });
  }
  let out = '';
  let at = 0;
  for (const { start, end } of merged) { out += text.slice(at, start) + mask; at = end; }
  return out + text.slice(at);
}

const FAKE_RULES = Object.freeze([
  { re: /sk-[A-Za-z0-9]{16,}/g, cls: 'secret', confidence: 'high', kind: 'prefixed_api_key' },
  { re: /AKIA[0-9A-Z]{16}/g, cls: 'secret', confidence: 'high', kind: 'aws_access_key' },
  { re: /password=\S+/g, cls: 'secret', confidence: 'high', kind: 'labelled_secret' },
  { re: /[\w.+-]+@[\w-]+\.[\w.-]+/g, cls: 'pii', confidence: 'high', kind: 'email' },
  { re: /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{32,}\b/g, cls: 'secret', confidence: 'low', kind: 'high_entropy' },
]);

/** Scripted maskers. `throwDetect`: the detector throws on every call (commandTail then withholds, as the real one). */
function fakeMaskers({ throwDetect = false } = {}) {
  const calls = { detect: [], commandTail: 0 };
  const detect = (text, opts = {}) => {
    calls.detect.push({ length: String(text).length, opts });
    if (throwDetect) throw new Error('scripted detector failure');
    if (typeof text !== 'string') throw new Error('detect: input is not a string');
    if (text.length > 1_048_576) throw new Error('detect: input too long');
    const out = [];
    for (const r of FAKE_RULES) {
      if (opts.minConfidence === 'high' && r.confidence !== 'high') continue;
      for (const m of text.matchAll(new RegExp(r.re.source, 'g'))) {
        out.push({ start: m.index, end: m.index + m[0].length, class: r.cls, kind: r.kind, confidence: r.confidence, ruleId: 'fake.' + r.kind });
      }
    }
    return out.sort((a, b) => a.start - b.start || b.end - a.end);
  };
  const commandTail = (raw) => {
    calls.commandTail += 1;
    if (typeof raw !== 'string' || raw === '') return '';
    try {
      const lines = raw.replace(/\r\n?/g, '\n').split('\n');
      while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
      const last = lines.slice(-40).join('\n');
      const masked = fakeMaskText(last, detect(last), '[withheld]');
      const capped = masked.split('\n').map((l) => (l.length > 300 ? l.slice(0, 300) + '…' : l)).join('\n');
      return capped.length > 4000 ? '…' + capped.slice(-4000) : capped;
    } catch {
      return '[output withheld]';
    }
  };
  return { maskers: Object.freeze({ commandTail, detect, maskText: fakeMaskText }), calls };
}

const SECRET_PATHS = loadSecretPaths();

/** A scripted check output: 60 lines, a fake key on line 50, a fake password on line 55, one line of 500 characters. */
function checkOutput() {
  const lines = [];
  for (let i = 1; i <= 60; i += 1) lines.push(`check line ${i}: README.md ok`);
  lines[49] = `using token ${KEY} for the fake registry`;
  lines[54] = `config password=${PASSWORD} loaded`;
  lines[57] = 'x'.repeat(500);
  return lines.join('\n');
}

/** A 200-line diff of a code file: a fake key in a code string on line 3, a fake e-mail address on line 10. */
function codeDiff() {
  const lines = [];
  for (let i = 1; i <= 200; i += 1) lines.push(`+const line${i} = ${i};`);
  lines[2] = `+const apiKey = "${KEY}";`;
  lines[9] = `+const owner = "${EMAIL}";`;
  return lines.join('\n');
}

function attempt(over = {}) {
  return {
    n: 1, size: 'small', agent: 'antigravity', modelAsked: 'gemini-4-argon-low', modelConfirmed: 'gemini-4-argon-low',
    outcome: 'check_failed', checkTail: 'README.md: line 2 still says Teh', files: ['src/a.ts'], restorePoint: 'r-12', ...over,
  };
}

function packetOf(over = {}, maskers = fakeMaskers().maskers) {
  return buildPacket({
    task: 'fix the typo in README.md',
    size: 'small',
    why: 'size small: row s.r4 (one named file)',
    check: CHECK,
    attempts: [attempt()],
    diff: [{ path: 'src/a.ts', text: '+export const a = 1;' }],
    ...over,
  }, { maskers, secretPaths: SECRET_PATHS });
}

// ---------------------------------------------------------------- t.router.packet

test('t.router.packet: the packet holds the goal, size and why, every attempt and the diff', () => {
  const second = attempt({ n: 2, size: 'medium', agent: 'claude', modelAsked: 'cl-mid', modelConfirmed: 'cl-mid-2', outcome: 'not_finished', files: ['src/a.ts', 'src/b.ts'], restorePoint: 'r-13' });
  const p = packetOf({ attempts: [attempt(), second] });
  assert.equal(p.goal, 'fix the typo in README.md');
  assert.equal(p.size, 'small');
  assert.equal(p.why, 'size small: row s.r4 (one named file)');
  assert.equal(p.attempts.length, 2);
  for (const [i, want] of [[0, attempt()], [1, second]]) {
    const a = p.attempts[i];
    for (const k of ['n', 'size', 'agent', 'modelAsked', 'modelConfirmed', 'outcome', 'restorePoint']) assert.equal(a[k], want[k], k);
    assert.deepEqual(a.files, want.files);
    assert.equal(a.checkTail, 'README.md: line 2 still says Teh');
  }
  assert.deepEqual(p.diff.map((d) => d.path), ['src/a.ts']);
  assert.equal(p.diff[0].text, '+export const a = 1;');
  const text = renderPacket(p);
  assert.ok(text.startsWith('fix the typo in README.md'), 'the goal comes first');
  assert.ok(text.includes('What was tried:'), text);
  assert.ok(text.includes('1) small, antigravity gemini-4-argon-low: check failed; last lines: README.md: line 2 still says Teh'), text);
  assert.ok(text.includes('files changed: src/a.ts (restore point r-12)'), text);
  assert.ok(text.includes('2) medium, claude cl-mid-2: not finished'), 'the confirmed model is shown: ' + text);
  assert.ok(text.indexOf('What was tried:') < text.indexOf('+export const a = 1;'), 'the diff comes after the attempts');
});

test('t.router.packet: the rendered prompt is at most 20,000 characters, also with a huge diff and long tails', () => {
  assert.equal(PACKET_LIMIT, 20000);
  const big = [{ path: 'src/big.ts', text: '+'.concat('y'.repeat(30000)) }, { path: 'src/c.ts', text: '+z'.repeat(5000) }];
  const tails = [attempt({ checkTail: 't'.repeat(4000) }), attempt({ n: 2, size: 'medium', checkTail: 'u'.repeat(4000) })];
  for (const goalLen of [30, 12000, 19000]) {
    const goal = 'g'.repeat(goalLen);
    const text = renderPacket(packetOf({ task: goal, attempts: tails, diff: big }));
    assert.ok(text.length <= 20000, goalLen + ': ' + text.length);
    assert.ok(text.startsWith(goal), goalLen + ': the goal is whole and first');
  }
});

test('t.router.packet: the diff is cut first, the goal never, and the prompt is at most 20,000 characters', () => {
  const goal = 'rename the helper in src/a.ts and keep every caller working. '.repeat(250).slice(0, 15000);
  const tail = 'TAIL-KEPT: README.md: line 2 still says Teh';
  const p = packetOf({ task: goal, attempts: [attempt({ checkTail: tail })], diff: [{ path: 'src/a.ts', text: '+d'.repeat(5000) }] });
  const text = renderPacket(p);
  assert.ok(text.length <= 20000, String(text.length));
  assert.ok(text.includes(goal), 'the goal is never cut');
  assert.ok(text.includes(tail), 'the tails stay while cutting the diff is enough');
  assert.ok(!text.includes('+d'.repeat(5000)), 'the diff was cut');
});

test('t.router.packet: a goal too long to fit is refused before any run', async () => {
  const goal = 'h'.repeat(20001);
  assert.throws(() => assertGoalFits(goal), PacketTooLarge);
  assert.throws(() => renderPacket(packetOf({ task: goal })), PacketTooLarge);
  assert.doesNotThrow(() => assertGoalFits('fix the typo in README.md'));
  const r = routerDeps({ attempts: [{}], checks: [{ exitCode: 1, tail: 'no' }, { exitCode: 0, tail: 'ok' }] });
  let res = null;
  let err = null;
  try {
    res = await runTask({ task: goal, assignee: 'priya', folder: r.folder, size: 'small', mode: 'auto', check: CHECK }, r.deps);
  } catch (e) {
    err = e;
  }
  if (err) assert.ok(err instanceof PacketTooLarge, String(err));
  else assert.equal(res.status, 'stopped');
  assert.equal(r.fake.requests.length, 0, 'no harness request');
  assert.equal(r.plans.length, 0, 'no run');
  assert.equal(r.check.calls.length, 0, 'not even the check before attempt 1');
});

test('t.router.packet: the check command is stored but not in the rendered prompt', () => {
  const p = packetOf();
  assert.equal(p.check, CHECK);
  const text = renderPacket(p);
  assert.ok(!text.includes(CHECK), text);
  assert.ok(!text.includes('check-readme'), text);
});

// ---------------------------------------------------------------- t.router.packet_redact

test('t.router.packet_redact: a check output with a fake key and password is stored and rendered as commandTail shapes it', () => {
  const { maskers } = fakeMaskers();
  const raw = checkOutput();
  const p = packetOf({ attempts: [attempt({ checkTail: raw })] }, maskers);
  const stored = p.attempts[0].checkTail;
  assert.equal(stored, maskers.commandTail(raw), 'stored exactly as commandTail shapes it');
  assert.ok(!stored.includes(KEY) && !stored.includes(PASSWORD), stored);
  const lines = stored.split('\n');
  assert.ok(lines.length <= 40, String(lines.length));
  assert.ok(lines.every((l) => l.length <= 301), 'each line cut at 300');
  assert.ok(stored.length <= 4001, String(stored.length));
  assert.equal(maskTail(raw, maskers), stored);
  const text = renderPacket(p, { maskers });
  assert.ok(!text.includes(KEY), 'the fake key is not in the rendered prompt');
  assert.ok(!text.includes(PASSWORD), 'the fake password is not in the rendered prompt');
  assert.ok(text.includes('check line 60: README.md ok'), 'the tail is rendered');
});

test('t.router.packet_redact: a 200-line diff keeps all 200 lines, the key masked, the e-mail address left', () => {
  const { maskers, calls } = fakeMaskers();
  const masked = maskDiff({ path: 'src/config.ts', text: codeDiff() }, maskers, { secretPaths: SECRET_PATHS });
  const lines = masked.split('\n');
  assert.equal(lines.length, 200, 'no line cut');
  assert.ok(!masked.includes(KEY), 'the key is masked');
  assert.notEqual(lines[2], `+const apiKey = "${KEY}";`);
  assert.ok(lines[2].startsWith('+const apiKey = "'), lines[2]);
  assert.equal(lines[9], `+const owner = "${EMAIL}";`, 'a pii finding is not a secret class: left as it is');
  assert.equal(lines[199], '+const line200 = 200;');
  assert.equal(calls.commandTail, 0, 'the diff never goes through commandTail');
  const p = packetOf({ diff: [{ path: 'src/config.ts', text: codeDiff() }] }, maskers);
  assert.equal(p.diff[0].text, masked, 'stored masked');
  const text = renderPacket(p, { maskers });
  assert.ok(!text.includes(KEY));
  assert.ok(text.includes(EMAIL));
});

test('t.router.packet_redact: a changed .env.local and deploy.pem appear by name only; a huge secret path names the secret path', () => {
  const { maskers } = fakeMaskers();
  const diff = [
    { path: '.env.local', text: `+API_TOKEN=${AWS}` },
    { path: 'config/deploy.pem', text: '+MIIEFAKEFAKEFAKE' },
    { path: 'src/a.ts', text: '+export const a = 2;' },
  ];
  const p = packetOf({ diff }, maskers);
  assert.equal(p.diff[0].text, SECRET_PATH_TEXT);
  assert.equal(p.diff[1].text, SECRET_PATH_TEXT);
  assert.equal(p.diff[2].text, '+export const a = 2;');
  assert.equal(SECRET_PATH_TEXT, 'content withheld: secret path');
  const text = renderPacket(p, { maskers });
  assert.ok(text.includes('.env.local') && text.includes('deploy.pem'), 'named');
  assert.ok(text.includes('content withheld: secret path'));
  assert.ok(!text.includes(AWS) && !text.includes('MIIEFAKE'), 'no content');
  for (const path of ['id_ed25519', 'keys/server.key', '.env']) {
    assert.equal(maskDiff({ path, text: '+fake' }, maskers, { secretPaths: SECRET_PATHS }), SECRET_PATH_TEXT, path);
  }
  // The secret-path filter runs BEFORE the size check, so the message names the right cause.
  assert.equal(maskDiff({ path: '.env.huge', text: 'x'.repeat(1_048_577) }, maskers, { secretPaths: SECRET_PATHS }), SECRET_PATH_TEXT);
});

test('t.router.packet_redact: the stored task file has mode 0600 and holds the masked texts only', async () => {
  const { maskers } = fakeMaskers();
  const { home } = tempDirs();
  const p = packetOf({ attempts: [attempt({ checkTail: checkOutput() })], diff: [{ path: 'src/config.ts', text: codeDiff() }] }, maskers);
  const { path } = await writeTask(home, { id: 't-packet-1', ...p });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const raw = readFileSync(path, 'utf8');
  assert.ok(!raw.includes(KEY) && !raw.includes(PASSWORD), 'no secret on disk');
});

test('t.router.packet_redact: with the maskers not loadable every tail and diff is "[output withheld]"', async () => {
  assert.equal(OUTPUT_WITHHELD, '[output withheld]');
  assert.equal(await loadMaskers({ loadSteps: () => { throw new Error('no bundle'); } }), null);
  assert.equal(await loadMaskers({ loadSteps: async () => { throw new Error('no bundle'); } }), null);
  assert.equal(await loadMaskers({ loadSteps: async () => ({ commandTail: () => '' }) }), null, 'a bundle without detect is not loaded');
  const p = buildPacket({
    task: 'write the meeting note for the Monday review',
    size: 'small',
    why: 'size small',
    check: CHECK,
    attempts: [attempt({ checkTail: checkOutput() }), attempt({ n: 2, size: 'medium', checkTail: 'plain words' })],
    diff: [{ path: 'notes/monday.md', text: codeDiff() }, { path: 'src/a.ts', text: '+a' }],
  }, { maskers: null, secretPaths: SECRET_PATHS });
  assert.equal(p.maskers, 'missing');
  for (const a of p.attempts) assert.equal(a.checkTail, '[output withheld]');
  for (const d of p.diff) assert.equal(d.text, '[output withheld]');
  const text = renderPacket(p);
  assert.ok(!text.includes(KEY) && !text.includes('plain words'), text.slice(0, 400));
  assert.equal(maskTail('anything', null), '[output withheld]');
  assert.equal(maskDiff({ path: 'src/a.ts', text: '+a' }, null, { secretPaths: SECRET_PATHS }), '[output withheld]');
});

test('t.router.packet_redact: a detector that throws withholds both texts, never passes them through', () => {
  const { maskers } = fakeMaskers({ throwDetect: true });
  assert.equal(maskTail(checkOutput(), maskers), '[output withheld]');
  assert.equal(maskDiff({ path: 'src/config.ts', text: codeDiff() }, maskers, { secretPaths: SECRET_PATHS }), '[output withheld]');
  const text = renderPacket(packetOf({ attempts: [attempt({ checkTail: checkOutput() })], diff: [{ path: 'src/config.ts', text: codeDiff() }] }, maskers), { maskers });
  assert.ok(!text.includes(KEY) && !text.includes(PASSWORD), 'nothing passed through');
});

test('t.router.packet_redact: N8 a diff over 1,048,576 characters is withheld with the size message', () => {
  const { maskers, calls } = fakeMaskers();
  const huge = `+${KEY}\n` + 'a'.repeat(1_048_577);
  const out = maskDiff({ path: 'src/big.txt', text: huge }, maskers, { secretPaths: SECRET_PATHS });
  assert.equal(out, DIFF_TOO_LARGE_TEXT);
  assert.match(out, /over 1,048,576 characters/);
  assert.ok(!out.includes(KEY));
  assert.equal(calls.detect.length, 0, 'the size is checked before the detector');
});

test('t.router.packet_redact: N8 a lockfile hash is not masked as high_entropy in the diff', () => {
  const { maskers, calls } = fakeMaskers();
  const diff = `+  "resolved": "https://registry.example.test/left-pad/-/left-pad-1.3.0.tgz",\n+  "shasum": "${LOCK_HASH}",\n+  "token": "${KEY}"`;
  const out = maskDiff({ path: 'package-lock.json', text: diff }, maskers, { secretPaths: SECRET_PATHS });
  assert.ok(out.includes(LOCK_HASH), 'the hash is kept: ' + out);
  assert.ok(!out.includes(KEY), 'a vendor-prefixed key is still masked');
  assert.ok(calls.detect.every((c) => c.opts.minConfidence === 'high'), JSON.stringify(calls.detect));
});

test('t.router.packet_redact: N7 the really built dist/steps.mjs masks a fake key and does not withhold', async (t) => {
  const bundle = new URL('../dist/steps.mjs', import.meta.url);
  if (!existsSync(bundle)) {
    t.skip('SKIPPED: dist/steps.mjs is missing; build it with node scripts/build-steps.mjs');
    return;
  }
  const maskers = await loadMaskers({});
  assert.ok(maskers, 'the real loader loads the built bundle');
  for (const k of ['commandTail', 'detect', 'maskText']) assert.equal(typeof maskers[k], 'function', k);
  const tail = maskTail(`check line 1 ok\nusing token ${KEY} now\ncheck line 3 ok`, maskers);
  assert.notEqual(tail, '[output withheld]');
  assert.ok(!tail.includes(KEY), tail);
  assert.ok(tail.includes('check line 3 ok'), tail);
  const diff = maskDiff({ path: 'src/config.ts', text: codeDiff() }, maskers, { secretPaths: SECRET_PATHS });
  assert.notEqual(diff, '[output withheld]');
  assert.equal(diff.split('\n').length, 200);
  assert.ok(!diff.includes(KEY), 'the real detector masks the fake key');
  assert.ok(diff.includes(EMAIL), 'the e-mail address in code is left');
});
