// round Tc: the pinned Public Suffix List and the own-host test.
//
// Why it exists: the runner reads a response body only when the request went to the site's OWN registrable domain, and
// the host only learns calls from own responses. If "own" were "ends with the site's name", alice.github.io would read
// bob.github.io's data as its own, and a tenant on a shared hosting suffix (vercel.app, co.uk) would be "the same site"
// as every other tenant. So own = the same registrable domain (eTLD+1) from a pinned copy of the list, ICANN and private
// sections merged, checked by its sha256 before use.
//
// The expected values for 200 hosts come from an INDEPENDENT oracle written here (a plain reading of the standard
// algorithm over the same file), so the code is checked against the real rules, not against values typed by hand.
// Pins beyond the brief: a tampered file throws an error with `.code === 'PSL_TAMPERED'` whose message names the file;
// loadPsl({file}) of an untouched copy does not throw.
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PSL_SHA256, isOwnHost, loadPsl, registrableDomain } from '../src/site-memory/psl.mjs';

const PSL_FILE = fileURLToPath(new URL('../src/site-memory/public_suffix_list.txt', import.meta.url));
const BYTES = readFileSync(PSL_FILE);
const PINNED = '4e300ad56dd11b6de24653685690f17acdf685c828c2ed31f445648a7841b4eb';
const attempt = (fn) => { try { return { ok: true, value: fn() }; } catch (error) { return { ok: false, error }; } };

// ---------------------------------------------------------------------------------------------------------------------
// The oracle: the standard algorithm as written at publicsuffix.org, done the plain way (no index, no trie).
const RULE_LINES = BYTES.toString('utf8').split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('//'));
const NORMAL = new Set();
const EXCEPTION = new Set();
for (const r of RULE_LINES) (r.startsWith('!') ? EXCEPTION.add(r.slice(1)) : NORMAL.add(r));

const isIpv4 = (h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h);
function oracle(hostIn) {
  let h = hostIn.toLowerCase();
  if (h.endsWith('.')) h = h.slice(0, -1);
  if (isIpv4(h) || h.includes(':') || !h.includes('.')) return h;
  const labels = h.split('.');
  const n = labels.length;
  let suffixLen = 0;
  // An exception rule wins whenever one matches: the suffix is the rule minus its leftmost label.
  for (let i = 0; i < n && suffixLen === 0; i += 1) {
    if (EXCEPTION.has(labels.slice(i).join('.'))) suffixLen = n - i - 1;
  }
  // Else the matching rule with the most labels (a '*' label matches any one label).
  if (suffixLen === 0) {
    for (let i = 0; i < n; i += 1) {
      const exact = labels.slice(i).join('.');
      const wild = ['*', ...labels.slice(i + 1)].join('.');
      if (NORMAL.has(exact) || NORMAL.has(wild)) { suffixLen = n - i; break; }
    }
  }
  // Else the implicit rule '*': the last label.
  if (suffixLen === 0) suffixLen = 1;
  if (suffixLen >= n) return h;
  return labels.slice(n - suffixLen - 1).join('.');
}

/** 200 hosts over the real rules: every exception rule, a spread of wildcard rules and a spread of plain rules. */
function sampleHosts() {
  const ascii = (r) => /^[!*a-z0-9.-]+$/.test(r);
  const exc = RULE_LINES.filter((r) => r.startsWith('!') && ascii(r));
  const wild = RULE_LINES.filter((r) => r.startsWith('*.') && ascii(r));
  const plain = RULE_LINES.filter((r) => !r.startsWith('!') && !r.startsWith('*') && ascii(r));
  const spread = (list, k) => Array.from({ length: k }, (_, i) => list[Math.floor((i * list.length) / k)]);
  const hosts = [];
  for (const r of exc) hosts.push('www.' + r.slice(1));
  spread(wild, 40).forEach((r, i) => hosts.push(i % 2 === 0 ? 'shop.tenant' + r.slice(1) : 'tenant' + r.slice(1)));
  const forms = [(r) => 'app.' + r, (r) => 'a.b.' + r, (r) => r, (r) => ('Mixed.' + r + '.').toUpperCase()];
  spread(plain, 200 - hosts.length).forEach((r, i) => hosts.push(forms[i % forms.length](r)));
  return hosts;
}

describe('A55 S4a the pinned Public Suffix List', () => {
  test('fixture sanity: the pinned file is the one the design names', () => {
    assert.equal(createHash('sha256').update(BYTES).digest('hex'), PINNED, 'the file on disk is the pinned file');
    assert.equal(BYTES.length, 133_068);
    assert.equal(RULE_LINES.length, 9_776, 'one rule per line, // comment lines');
    assert.ok(EXCEPTION.has('city.kawasaki.jp') && NORMAL.has('co.uk') && NORMAL.has('github.io'), 'ICANN and private rules are both in it');
  });

  test('PSL_SHA256 is the literal of the pinned file, and loadPsl checks it', () => {
    assert.equal(PSL_SHA256, PINNED);
    const dir = mkdtempSync(join(tmpdir(), 'a55psl-'));
    const good = join(dir, 'copy.txt');
    writeFileSync(good, BYTES);
    const loaded = attempt(() => loadPsl({ file: good }));
    assert.equal(loaded.ok, true, `an untouched copy loads: ${loaded.error?.message}`);

    // One byte changed: a rule's letter (still a plausible list, which is exactly why the digest is checked).
    const bad = join(dir, 'tampered.txt');
    const copy = Buffer.from(BYTES);
    const at = copy.indexOf(Buffer.from('\nco.uk\n')) + 1;
    assert.ok(at > 0, 'fixture sanity: the co.uk rule is in the file');
    copy[at] = 'd'.charCodeAt(0); // co.uk -> do.uk
    writeFileSync(bad, copy);
    const refused = attempt(() => loadPsl({ file: bad }));
    assert.equal(refused.ok, false, 'a tampered list is not used');
    assert.equal(refused.error?.code, 'PSL_TAMPERED');
    assert.ok(String(refused.error?.message).includes(bad), 'the message names the file');
  });

  test('registrableDomain agrees with the independent oracle on 200 hosts over the real rules', () => {
    const hosts = sampleHosts();
    assert.equal(hosts.length, 200);
    const wrong = hosts.map((h) => [h, registrableDomain(h), oracle(h)]).filter(([, got, want]) => got !== want);
    assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} of 200 differ (first 5 as [host, got, want])`);
  });

  test('the named cases: co.uk, github.io tenants, vercel.app, exceptions, normalisation', () => {
    assert.equal(registrableDomain('app.example.co.uk'), 'example.co.uk');
    assert.equal(registrableDomain('example.co.uk'), 'example.co.uk');
    assert.equal(registrableDomain('co.uk'), 'co.uk', 'a suffix itself is its own answer');
    assert.equal(registrableDomain('alice.github.io'), 'alice.github.io');
    assert.equal(registrableDomain('bob.github.io'), 'bob.github.io');
    assert.equal(registrableDomain('pages.alice.github.io'), 'alice.github.io');
    const v = registrableDomain('a.b.vercel.app');
    assert.equal(v, oracle('a.b.vercel.app'), 'vercel.app as the real rules say');
    assert.notEqual(v, 'vercel.app', 'a hosting suffix is never a site');
    assert.equal(registrableDomain('vercel.app'), 'vercel.app');
    assert.equal(registrableDomain('www.city.kawasaki.jp'), 'city.kawasaki.jp', 'an exception rule');
    assert.equal(registrableDomain('a.b.kawasaki.jp'), oracle('a.b.kawasaki.jp'), 'the wildcard beside the exception');
    assert.equal(registrableDomain('APP.Example.CO.UK.'), 'example.co.uk', 'upper case and a trailing dot are normalised');
    assert.equal(registrableDomain('api.app.example'), 'app.example', 'an unknown TLD falls to the implicit * rule');
  });

  test('IP addresses and dotless names are exact-only', () => {
    assert.equal(registrableDomain('127.0.0.1'), '127.0.0.1');
    assert.equal(registrableDomain('10.20.30.40'), '10.20.30.40');
    assert.equal(registrableDomain('localhost'), 'localhost');
    assert.equal(registrableDomain('[::1]'), '[::1]');
    assert.equal(isOwnHost('127.0.0.1:8080', '127.0.0.1'), true, 'a port in the site key is ignored');
    assert.equal(isOwnHost('127.0.0.1', '127.0.0.2'), false);
    assert.equal(isOwnHost('10.0.0.1', '0.0.1'), false, 'an IP is never cut into labels');
    assert.equal(isOwnHost('localhost:3001', 'localhost'), true);
    assert.equal(isOwnHost('localhost', 'evil.localhost'), false);
  });

  test('isOwnHost: the same registrable domain, ports ignored, tenants of a shared suffix apart', () => {
    assert.equal(isOwnHost('app.example', 'api.app.example'), true, 'the design example: api.app.example is own for app.example');
    assert.equal(isOwnHost('desk.example.co.uk', 'cdn.example.co.uk'), true);
    assert.equal(isOwnHost('desk.example:8443', 'DESK.example.'), true);
    assert.equal(isOwnHost('alice.github.io', 'bob.github.io'), false);
    assert.equal(isOwnHost('alice.github.io', 'x.alice.github.io'), true);
    assert.equal(isOwnHost('example.co.uk', 'other.co.uk'), false);
    assert.equal(isOwnHost('desk.example', 'desk.example.evil.test'), false);
    assert.equal(isOwnHost('desk.example', 'co.uk'), false);
  });
});
