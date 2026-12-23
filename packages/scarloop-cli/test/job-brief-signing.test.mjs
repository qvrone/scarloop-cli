// The person's browser signs a job's brief with a non-extractable P-256 key; this computer verifies it before it acts, against the ONE key the person pasted
// (`scarloop jobs trust <key>`). The signer in this file is written here with WebCrypto (as the browser does it) and builds the signed message from the LITERAL
// text of the design, not from the module under test, so a drift in either side shows as a refusal.
//
// Nothing here opens an app: the controller is a fake that answers what the harness route would, and records whether it was asked and with what.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, webcrypto } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkBrief, closedWordResult, createComputerUseJobs, gatesOf, JOB_STOP_WORDS, readAllowList, reportTextState, writeAllowList, writeJobSwitch } from '../src/computer-use-jobs.mjs';
import { BRIEF_WORDS, KEY_PREFIX, briefDigest, briefMessage, clearTrust, parseJobKey, readTrust, verifyBrief, writeTrust } from '../src/job-brief-trust.mjs';
import { main } from '../src/cli.mjs';
import { fakeKeychain, makeDeps } from './helpers.mjs';

const subtle = webcrypto.subtle;
const { privateKey } = generateKeyPairSync('ed25519'); // the DEVICE's own key (device to server); the person's key is a different kind and a different place
const WS = randomUUID();
const DEV = randomUUID();
const KIND = 'computer_use_run';
const TICKET = randomUUID();
const signIn = { apiOrigin: 'https://cloud.test', workspaceId: WS, deviceId: DEV };
const GOAL = 'Use Calculator to add 12 and 30';
const NO = { reportText: false, press: false };
const tmp = (t) => { const d = mkdtempSync(join(tmpdir(), 'qv-a68s5b-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

/** A person's browser key: NOT extractable (only the public half is exported), as the panel makes it. */
async function person() {
  const kp = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const raw = Buffer.from(await subtle.exportKey('raw', kp.publicKey));
  return { kp, text: 'scarloop-job-key-1:' + raw.toString('base64url') };
}
const HEX = (s) => createHash('sha256').update(s).digest('hex');
/** Sign exactly as the design says: domain, ws, dev, kind, runId, nonce, briefDigest, expiry (text written out here, not imported). */
async function signFor(p, { runId, goal = GOAL, grants = NO, nonce = 'n' + randomUUID().replaceAll('-', ''), expiry = Date.now() + 3_600_000, ws = WS, dev = DEV, kind = KIND }) {
  const digest = HEX(JSON.stringify(['qvrone.job-brief-body.v1', goal, grants.reportText, grants.press]));
  const message = `qvrone.job-brief.v1\n${ws}\n${dev}\n${kind}\n${runId}\n${nonce}\n${digest}\n${expiry}`;
  const signature = Buffer.from(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, p.kp.privateKey, Buffer.from(message))).toString('base64url');
  return { nonce, expiry, signature };
}
const plainBrief = (runId, extra = {}) => ({ runId, kind: KIND, goal: GOAL, settings: null, leaseMs: 180000, renewEveryMs: 60000, deadlineAt: Date.now() + 3_600_000, ...extra });
const signedBrief = async (p, o = {}) => {
  const runId = o.runId ?? randomUUID();
  const grants = o.grants ?? NO;
  const signed = await signFor(p, { runId, grants, goal: o.signGoal ?? GOAL, expiry: o.expiry, nonce: o.nonce, dev: o.dev });
  return plainBrief(runId, { grants, signed, ...(o.brief ?? {}) });
};

const res = (status, body) => ({ status, json: async () => body, headers: { get: () => null } });
/** A cloud that answers the poll and the claim with whatever the test says (a lying server included) and records the result. */
function cloud(theBrief, claimExtra = {}) {
  const calls = [];
  const BASE = `/api/computers/devices/${DEV}`;
  const fetch = async (url, init) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(init.body);
    calls.push({ path, body });
    if (path === `${BASE}/work/poll`) return res(200, { workIds: [TICKET] });
    if (path === `${BASE}/job-runs/claim`) return res(200, { runId: theBrief.runId, leaseExpiresAt: Date.now() + 180000, brief: theBrief, ...claimExtra });
    if (/\/lease$/.test(path)) return res(200, { stop: false, reason: null, leaseExpiresAt: 0 });
    if (/\/result$/.test(path)) return res(200, { status: 'done', words: 'x' });
    return res(404, {});
  };
  return { fetch, calls, outcome: () => calls.find((c) => c.path.endsWith('/result'))?.body.outcome };
}
const ctl = () => {
  const asked = [];
  const run = async (body) => { asked.push(body); return { status: 200, body: { word: 'done_proven', words: 'x', steps: [{ rung: 'C3', verdict: 'verified', words: 'pressed 1' }], triggers: ['T7'], pressRefused: 0 } }; };
  return { asked, run };
};
async function runOnce(home, theBrief, { claimExtra, controller = ctl() } = {}) {
  const c = cloud(theBrief, claimExtra);
  const j = createComputerUseJobs({ signIn, privateKey, fetch: c.fetch, now: () => Date.now(), scarloopHome: home, socketPath: '/nonexistent', fresh: () => true, canRun: () => true,
    log: () => {}, setInterval: () => 0, clearInterval: () => {}, sleep: async () => {}, runController: controller.run });
  await j.tick(); await j.whenIdle();
  return { outcome: c.outcome(), asked: controller.asked, last: j.last(), calls: c.calls };
}
const ready = (home) => { writeJobSwitch(home, 'computer-use-jobs', true); writeAllowList(home, { apps: ['Calculator'], sites: [] }); };

// ---- the literal shapes ----

test('T12: the signed message and the digest are the literal text of the design (the web signer builds the same bytes)', () => {
  assert.equal(briefMessage('W', 'D', KIND, 'R', 'N', 'G', 99), `qvrone.job-brief.v1\nW\nD\n${KIND}\nR\nN\nG\n99`);
  assert.equal(briefDigest(GOAL, { reportText: true, press: false }), HEX(JSON.stringify(['qvrone.job-brief-body.v1', GOAL, true, false])));
  assert.deepEqual([...BRIEF_WORDS], ['brief_unsigned', 'brief_wrong_key', 'brief_replayed', 'brief_expired']);
  for (const w of BRIEF_WORDS) assert.ok(JOB_STOP_WORDS.includes(w), `${w} is a closed stop word of the device`);
});

test('T12: a pasted key parses only when it is exactly a P-256 point; anything else is not a key', async () => {
  const p = await person();
  assert.ok(parseJobKey(p.text), 'a real key parses');
  assert.ok(parseJobKey('  ' + p.text + '\n'), 'surrounding blanks are ignored');
  for (const bad of ['', 'abc', p.text.slice(KEY_PREFIX.length), 'scarloop-job-key-1:', p.text.slice(0, -1), p.text + 'A', 'scarloop-job-key-2:' + p.text.slice(KEY_PREFIX.length), 'scarloop-job-key-1:' + 'A'.repeat(87), null, undefined, 7]) {
    assert.equal(parseJobKey(bad), null, `not a key: ${String(bad).slice(0, 30)}`);
  }
  const raw = Buffer.from(p.text.slice(KEY_PREFIX.length), 'base64url');
  raw[0] = 3; // a compressed-point marker is not the format
  assert.equal(parseJobKey(KEY_PREFIX + raw.toString('base64url')), null);
});

// ---- enrolment: the paste is the only way in ----

test('T12: trust and untrust: nothing trusted by default; a paste trusts one key; untrust removes it; a damaged file is not "nothing trusted"', async (t) => {
  const home = tmp(t);
  const p = await person();
  assert.equal(readTrust(home).state, 'none');
  assert.throws(() => writeTrust(home, 'scarloop-job-key-1:nope'), /not a Scarloop job key/);
  assert.equal(readTrust(home).state, 'none', 'a refused paste trusts nothing');
  const w = writeTrust(home, p.text);
  assert.equal(w.state, 'key');
  assert.equal(readTrust(home).text, p.text);
  const q = await person();
  assert.equal(writeTrust(home, q.text).text, q.text, 'a second paste replaces the first: one key at a time');
  writeFileSync(join(home, 'job-trust.json'), '{"publicKey":"not a key"');
  assert.equal(readTrust(home).state, 'damaged');
  writeFileSync(join(home, 'job-trust.json'), JSON.stringify({ publicKey: 'x' }));
  assert.equal(readTrust(home).state, 'damaged');
  assert.equal(clearTrust(home).state, 'none');
});

test('T12: `scarloop jobs trust <key>`, `status` and `untrust` through the command line', async (t) => {
  const home = tmp(t);
  const deps = makeDeps({ home, keychain: fakeKeychain(), fetch: async () => res(404, {}), lines: [], now: () => 1_000_000 });
  const p = await person();
  assert.match((await main(['jobs', 'status'], deps)).stdout, /no key trusted/);
  const bad = await main(['jobs', 'trust', 'hello'], deps);
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /not a Scarloop job key/);
  assert.equal(readTrust(deps.scarloopHome).state, 'none');
  const ok = await main(['jobs', 'trust', p.text], deps);
  assert.equal(ok.code, 0, ok.stderr);
  assert.match((await main(['jobs', 'status'], deps)).stdout, /trusts key [0-9a-f]{16}/);
  assert.equal(readTrust(deps.scarloopHome).text, p.text);
  assert.equal((await main(['jobs', 'untrust'], deps)).code, 0);
  assert.equal(readTrust(deps.scarloopHome).state, 'none');
  assert.notEqual((await main(['jobs', 'trust'], deps)).code, 0, 'trust needs the key');
  assert.notEqual((await main(['jobs', 'trust', p.text, 'extra'], deps)).code, 0);
});

// ---- the closed brief carries only two new things ----

test('T12: the brief carries a closed grants block and a closed signature block; nothing else can ride in them', () => {
  const ok = checkBrief(plainBrief(randomUUID(), { grants: { reportText: true, press: false }, signed: { nonce: 'n'.repeat(20), expiry: 5, signature: 'A'.repeat(86) } }));
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.brief.grants, { reportText: true, press: false });
  assert.deepEqual(checkBrief(plainBrief(randomUUID())).brief.grants, NO, 'no grants is no yes');
  assert.equal(checkBrief(plainBrief(randomUUID())).brief.signed, null);
  for (const grants of [{ press: 'yes' }, { reportText: 1 }, { allow: true }, [], 'press']) assert.equal(checkBrief(plainBrief(randomUUID(), { grants })).ok, false, JSON.stringify(grants));
  const sg = { nonce: 'n'.repeat(20), expiry: 5, signature: 'A'.repeat(86) };
  for (const signed of [{ ...sg, key: 'scarloop-job-key-1:x' }, { ...sg, publicKey: 'x' }, { ...sg, nonce: 'short' }, { ...sg, expiry: 'soon' }, { ...sg, signature: 'A'.repeat(85) }, { nonce: sg.nonce }, []]) {
    assert.equal(checkBrief(plainBrief(randomUUID(), { signed })).ok, false, JSON.stringify(signed));
  }
});

// ---- T12: the refusals ----

test('T12 I23: an unsigned brief on a computer that trusts a key never runs: brief_unsigned, and the controller is never asked', async (t) => {
  const home = tmp(t); ready(home);
  const p = await person();
  writeTrust(home, p.text);
  const r = await runOnce(home, plainBrief(randomUUID()));
  assert.equal(r.outcome.stopWord, 'brief_unsigned');
  assert.equal(r.asked.length, 0, 'nothing was controlled');
  assert.equal(r.outcome.steps, 0);
  // a signature block with a made-up signature is not "unsigned", it is wrong
  const forged = plainBrief(randomUUID(), { signed: { nonce: 'n'.repeat(24), expiry: Date.now() + 60_000, signature: 'A'.repeat(86) } });
  const r2 = await runOnce(home, forged);
  assert.equal(r2.outcome.stopWord, 'brief_wrong_key');
  assert.equal(r2.asked.length, 0);
});

test('T12 I23: a brief signed by ANOTHER key never runs: brief_wrong_key', async (t) => {
  const home = tmp(t); ready(home);
  const mine = await person();
  const other = await person();
  writeTrust(home, mine.text);
  const r = await runOnce(home, await signedBrief(other));
  assert.equal(r.outcome.stopWord, 'brief_wrong_key');
  assert.equal(r.asked.length, 0);
});

test('T12 I23: a signed brief whose words, grants, run id, device or workspace changed after signing never runs (the server cannot edit what the person signed)', async (t) => {
  const home = tmp(t); ready(home);
  const p = await person();
  writeTrust(home, p.text);
  const swapped = await signedBrief(p, { brief: { goal: 'Use Calculator to add 1 and 1' } });
  assert.equal((await runOnce(home, swapped)).outcome.stopWord, 'brief_wrong_key', 'goal swapped');
  const widened = await signedBrief(p, { grants: NO });
  widened.grants = { reportText: false, press: true };
  const rw = await runOnce(home, widened);
  assert.equal(rw.outcome.stopWord, 'brief_wrong_key', 'a press the person did not grant');
  assert.equal(rw.asked.length, 0);
  const other = await signedBrief(p);
  other.runId = randomUUID();
  assert.equal((await runOnce(home, other)).outcome.stopWord, 'brief_wrong_key', 'run id swapped');
  assert.equal((await runOnce(home, await signedBrief(p, { dev: randomUUID() }))).outcome.stopWord, 'brief_wrong_key', 'signed for another computer');
  const nonce = await signedBrief(p);
  nonce.signed = { ...nonce.signed, nonce: 'x'.repeat(30) };
  assert.equal((await runOnce(home, nonce)).outcome.stopWord, 'brief_wrong_key', 'nonce swapped');
  const exp = await signedBrief(p);
  exp.signed = { ...exp.signed, expiry: exp.signed.expiry + 1000 };
  assert.equal((await runOnce(home, exp)).outcome.stopWord, 'brief_wrong_key', 'expiry stretched');
});

test('T12 I23: a good signed brief runs, once; the same run id again (same process, or after a restart) is brief_replayed', async (t) => {
  const home = tmp(t); ready(home);
  const p = await person();
  writeTrust(home, p.text);
  const b = await signedBrief(p);
  const first = await runOnce(home, b);
  assert.equal(first.outcome.stopWord, 'done_proven');
  assert.equal(first.asked.length, 1);
  assert.equal(first.asked[0].readOnly, true, 'a signed brief with no grants is still read only');
  const again = await runOnce(home, b); // a new poller on the same home: a restart of Scarloop
  assert.equal(again.outcome.stopWord, 'brief_replayed');
  assert.equal(again.asked.length, 0);
  // a refused brief does not use up its run id: the right signature for the same run still runs
  const id = randomUUID();
  const other = await person();
  assert.equal((await runOnce(home, await signedBrief(other, { runId: id }))).outcome.stopWord, 'brief_wrong_key');
  assert.equal((await runOnce(home, await signedBrief(p, { runId: id }))).outcome.stopWord, 'done_proven', 'a wrong-key attempt burned nothing');
});

test('T12 I23: an expired brief never runs: brief_expired; a signature good for more than a day is refused too', async (t) => {
  const home = tmp(t); ready(home);
  const p = await person();
  writeTrust(home, p.text);
  const old = await signedBrief(p, { expiry: Date.now() - 1000 });
  const r = await runOnce(home, old);
  assert.equal(r.outcome.stopWord, 'brief_expired');
  assert.equal(r.asked.length, 0);
  const long = await signedBrief(p, { expiry: Date.now() + 3 * 86_400_000 });
  assert.equal((await runOnce(home, long)).outcome.stopWord, 'brief_expired');
  const dayish = await signedBrief(p, { expiry: Date.now() + 3_600_000 });
  assert.equal((await runOnce(home, dayish)).outcome.stopWord, 'done_proven');
});

test('T12 I23: a key OFFERED BY THE SERVER is never trusted: only the paste counts', async (t) => {
  const home = tmp(t); ready(home);
  const attacker = await person();
  // (1) nothing pasted; the server signs with its own key, offers it in the claim and asks for a press. Nothing runs.
  const b = await signedBrief(attacker, { grants: { reportText: false, press: true } });
  const offered = { trustKey: attacker.text, publicKey: attacker.text, jobKey: attacker.text, signed: { publicKey: attacker.text } };
  const r1 = await runOnce(home, b, { claimExtra: offered });
  assert.equal(r1.outcome.stopWord, 'brief_unsigned', 'with nothing pasted a signature cannot open a gate');
  assert.equal(r1.asked.length, 0);
  assert.equal(readTrust(home).state, 'none', 'the offered key was not written anywhere');
  // (2) the key rides INSIDE the brief: the closed brief refuses the extra field
  const inside = await signedBrief(attacker, { brief: { publicKey: attacker.text } });
  assert.equal((await runOnce(home, inside)).outcome.stopWord, 'brief_refused');
  const insideSigned = await signedBrief(attacker);
  insideSigned.signed = { ...insideSigned.signed, publicKey: attacker.text };
  assert.equal((await runOnce(home, insideSigned)).outcome.stopWord, 'brief_refused');
  // (3) a key IS pasted (the person's); the server offers the attacker's and signs with it: still refused
  const mine = await person();
  writeTrust(home, mine.text);
  const r3 = await runOnce(home, await signedBrief(attacker), { claimExtra: offered });
  assert.equal(r3.outcome.stopWord, 'brief_wrong_key');
  assert.equal(readTrust(home).text, mine.text, 'the pasted key is still the one trusted');
  assert.equal(r3.asked.length, 0);
});

test('T12: a damaged trust file is not "nothing trusted": nothing runs until the person pastes again', async (t) => {
  const home = tmp(t); ready(home);
  const p = await person();
  writeTrust(home, p.text);
  writeFileSync(join(home, 'job-trust.json'), '{{{');
  const r = await runOnce(home, plainBrief(randomUUID()));
  assert.equal(r.outcome.stopWord, 'brief_unsigned');
  assert.equal(r.asked.length, 0);
  const s = await runOnce(home, await signedBrief(p));
  assert.equal(s.outcome.stopWord, 'brief_wrong_key');
});

test('T12: with no key pasted, jobs behave exactly as S5 (read only, closed words); untrust returns there', async (t) => {
  const home = tmp(t); ready(home);
  const r = await runOnce(home, plainBrief(randomUUID()));
  assert.equal(r.outcome.stopWord, 'done_proven');
  assert.equal(r.asked[0].readOnly, true);
  assert.deepEqual(r.last.gates, { reportText: false, press: false });
  const p = await person();
  writeTrust(home, p.text);
  assert.equal((await runOnce(home, plainBrief(randomUUID()))).outcome.stopWord, 'brief_unsigned');
  clearTrust(home);
  assert.equal((await runOnce(home, plainBrief(randomUUID()))).outcome.stopWord, 'done_proven');
});

// ---- T12: the two gates ----

test('T12 gate (b): a press (readOnly false) needs a verified brief that grants it; every other brief stays read only', async (t) => {
  const home = tmp(t); ready(home);
  const p = await person();
  // no key pasted: a brief that asks for a press, signed or not, is refused outright and the controller is never asked
  const asking = plainBrief(randomUUID(), { grants: { reportText: false, press: true } });
  const r0 = await runOnce(home, asking);
  assert.equal(r0.outcome.stopWord, 'brief_unsigned');
  assert.equal(r0.asked.length, 0);
  writeTrust(home, p.text);
  // a verified brief WITHOUT the grant: read only
  const r1 = await runOnce(home, await signedBrief(p));
  assert.equal(r1.asked[0].readOnly, true);
  // a verified brief WITH the grant: the controller is asked to press
  const r2 = await runOnce(home, await signedBrief(p, { grants: { reportText: false, press: true } }));
  assert.equal(r2.outcome.stopWord, 'done_proven');
  assert.equal(r2.asked[0].readOnly, false, 'the press gate opens only for the signed grant');
  assert.deepEqual(r2.last.gates, { reportText: false, press: true });
  // the grant on an unsigned brief, wrong-key brief or expired brief: never
  const r3 = await runOnce(home, plainBrief(randomUUID(), { grants: { reportText: false, press: true } }));
  assert.equal(r3.outcome.stopWord, 'brief_unsigned');
  const other = await person();
  const r4 = await runOnce(home, await signedBrief(other, { grants: { reportText: false, press: true } }));
  assert.equal(r4.outcome.stopWord, 'brief_wrong_key');
  const r5 = await runOnce(home, await signedBrief(p, { grants: { reportText: false, press: true }, expiry: Date.now() - 5 }));
  assert.equal(r5.outcome.stopWord, 'brief_expired');
  for (const r of [r3, r4, r5]) assert.equal(r.asked.length, 0);
});

test('T12 gate (a): report text is effective only with the switch AND a verified brief that grants it', async (t) => {
  const home = tmp(t); ready(home);
  const p = await person();
  const verifiedYes = { verified: true, grants: { reportText: true, press: false } };
  // switch off: never
  assert.equal(reportTextState(home, verifiedYes).effective, false);
  writeJobSwitch(home, 'report-text', true);
  // switch on but no verified brief, or a verified brief without the grant: never
  assert.equal(reportTextState(home).effective, false);
  assert.equal(reportTextState(home, { verified: false, grants: { reportText: true, press: false } }).effective, false, 'unverified grants count for nothing');
  assert.equal(reportTextState(home, { verified: true, grants: NO }).effective, false);
  assert.equal(reportTextState(home, verifiedYes).effective, true);
  assert.deepEqual(gatesOf(home, { verified: false, grants: { reportText: true, press: true } }), { reportText: false, press: false });
  assert.deepEqual(gatesOf(home, null), { reportText: false, press: false });
  // through the job: asking for report text without a verified brief is refused; with one (and the switch on) the gate opens
  const r0 = await runOnce(home, plainBrief(randomUUID(), { grants: { reportText: true, press: false } }));
  assert.equal(r0.outcome.stopWord, 'brief_unsigned');
  assert.equal(r0.asked.length, 0);
  writeTrust(home, p.text);
  const r1 = await runOnce(home, await signedBrief(p, { grants: { reportText: true, press: false } }));
  assert.equal(r1.outcome.stopWord, 'done_proven');
  assert.deepEqual(r1.last.gates, { reportText: true, press: false });
  assert.equal(r1.asked[0].readOnly, true, 'report text does not open presses');
  // the person's switch still decides: off, the same signed brief runs with report text closed
  writeJobSwitch(home, 'report-text', false);
  const r2 = await runOnce(home, await signedBrief(p, { grants: { reportText: true, press: false } }));
  assert.deepEqual(r2.last.gates, { reportText: false, press: false });
});

test('T12: a refused brief sends only a closed word and counts (no text, no key, no signature leaves the computer)', async (t) => {
  const home = tmp(t); ready(home);
  const p = await person();
  writeTrust(home, p.text);
  const r = await runOnce(home, plainBrief(randomUUID()));
  assert.deepEqual(r.outcome, closedWordResult('brief_unsigned'));
  assert.ok(!JSON.stringify(r.calls.map((c) => c.body)).includes(p.text.slice(20)), 'the trusted key is not sent anywhere');
  assert.deepEqual(readAllowList(home), { apps: ['Calculator'], sites: [] }, 'the allow list was not touched');
});

test('T12: verifyBrief records a used run id only for a verified brief, keeps the list bounded, and fails closed when it cannot record', async (t) => {
  const home = tmp(t);
  const p = await person();
  writeTrust(home, p.text);
  const mk = async (o) => checkBrief(await signedBrief(p, o)).brief;
  const now = Date.now();
  const a = await mk({});
  assert.deepEqual(verifyBrief({ home, workspaceId: WS, deviceId: DEV, brief: a, now }), { ok: true, verified: true });
  assert.equal(verifyBrief({ home, workspaceId: WS, deviceId: DEV, brief: a, now }).word, 'brief_replayed');
  const seen = JSON.parse(readFileSync(join(home, 'job-seen.json'), 'utf8')).runIds;
  assert.deepEqual(Object.keys(seen), [a.runId]);
  // a damaged used-ids file is not an empty one: the brief does not run
  writeFileSync(join(home, 'job-seen.json'), '{{{');
  const b = await mk({});
  assert.equal(verifyBrief({ home, workspaceId: WS, deviceId: DEV, brief: b, now }).ok, false);
  // ids whose expiry passed are forgotten (their signatures are dead anyway)
  writeFileSync(join(home, 'job-seen.json'), JSON.stringify({ runIds: { [randomUUID()]: now - 10 * 60_000 } }));
  assert.equal(verifyBrief({ home, workspaceId: WS, deviceId: DEV, brief: await mk({}), now }).ok, true);
  assert.equal(Object.keys(JSON.parse(readFileSync(join(home, 'job-seen.json'), 'utf8')).runIds).length, 1);
});
