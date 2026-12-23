// group 8 (record file) and the rest of group 12 that is a test. Run ONE file at a time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAIL, dec, home, recs, sc, sym } from './symbolic-helpers.mjs';

const dir = (h, d = 'front-chain-console') => join(h, 'data', d); const file = (h) => join(dir(h), 'front-chain.jsonl');

test('console-record-separate-dir', async () => {
  const r = await dec(MAIL); const l = recs(r.home); assert.equal(l.length, 1); assert.ok(!existsSync(dir(r.home, 'front-chain')), 'the real record dir is never touched');
  assert.equal(l[0].case, 'console'); assert.equal(l[0].runId, null); assert.equal(l[0].lm, null); assert.match(r.out, /RECORD\s+captured .*front-chain-console\/front-chain\.jsonl/);
});
test('record-modes-0700-0600', async () => { const r = await dec(MAIL); assert.equal(statSync(dir(r.home)).mode & 0o777, 0o700); assert.equal(statSync(file(r.home)).mode & 0o777, 0o600); });
test('record-cap-visible-line', async () => {
  const h = home(); mkdirSync(dir(h), { recursive: true, mode: 0o700 }); writeFileSync(file(h), 'x'.repeat(2 * 1024 * 1024)); const r = await dec(MAIL, { home: h });
  assert.match(r.out, /capture full: delete or archive /); assert.match(r.out, /verdict: CANNOT/, 'a record failure never changes the answer'); assert.equal(r.code, 0);
});
test('record-has-no-raw-id', async () => {
  const hostile = ['sk-live-abcdefghijklmnop1234', '/Users/x/.ssh/id_rsa']; const r = await dec(['base empty', 'mcp ' + hostile[0] + ' write', 'need aaa: outside read account by ' + hostile[0] + ',' + hostile[1]]);
  for (const h of hostile) assert.ok(r.out.includes(h), 'shown on screen as typed: ' + h); const raw = readFileSync(file(r.home), 'utf8'); for (const h of hostile) assert.ok(!raw.includes(h), 'never in the file: ' + h);
});
test('probe-chain-uses-memory-sink', async () => {
  const h = home(); const r = await sc({ home: h }); assert.ok(r.j, r.all.slice(0, 200)); assert.ok(!existsSync(dir(h)) && !existsSync(dir(h, 'front-chain')), 'self-check, its probes and D wrote no record at all');
});
test('self-check-leaves-record-byte-identical', async () => {
  const h = home(); await dec(MAIL, { home: h }); const before = readFileSync(file(h)); for (const o of [{}, { seams: { probe: (n, m) => (n === 1 ? (x) => x : m) } }, { seams: { zen: (z) => async (p) => ({ ...(await z(p)), verdict: 'plan' }) } }]) {
    await sc({ ...o, home: h }); assert.ok(readFileSync(file(h)).equals(before), 'the record changed after self-check ' + JSON.stringify(Object.keys(o)));
  } void sym;
});
