// Owner 2026-11-20 ("Yes, fix it"): a refused READ is recorded like a refused WRITE. The write tools check the path at parse time, so the gate
// signs DENIED gateway.ARGS_INVALID with the reason; the read tools (file.read, file.list, file.search, code.search with a path) refused
// later inside the tool, so the signed record showed a plain READ line with no reason. They now share the same parse-time check
// (insideProject, one rule, runtime/coding-tools.ts). Allowed reads are unchanged.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { codingTools, codeTools } from '../dist/runtime.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const real = () => realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-rd-')));

async function setup() {
  const home = tempHome();
  const userHome = real();
  const proj = join(userHome, 'proj');
  mkdirSync(join(proj, '.git'), { recursive: true });
  mkdirSync(join(proj, '.scarloop'), { recursive: true });
  writeFileSync(join(proj, 'a.txt'), 'allowed needle\n');
  writeFileSync(join(proj, '.scarloop', 'x'), 'control folder\n');
  writeFileSync(join(userHome, 'outside.txt'), 'outside the project\n');
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome, sandboxBinary: null };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => { throw new Error('a file call used a model'); } }));
  const files = (body) => harnessRequest(h.socketPath, 'POST', '/v1/files', body);
  const audit = () => (existsSync(h.paths.audit) ? readFileSync(h.paths.audit, 'utf8') : '');
  return { h, userHome, proj, files, audit };
}
const lastLine = (text) => JSON.parse(text.trim().split('\n').pop());

test('RD-1: a refused file.read / file.list is signed DENIED gateway.ARGS_INVALID with the reason (like a refused write); an allowed read is still a READ', async (t) => {
  const c = await setup();
  t.after(() => c.h.stop());
  for (const [tool, path, why] of [['file.read', '.scarloop/x', /PROTECTED_PATH/], ['file.read', '../outside.txt', /OUTSIDE_PROJECT/], ['file.list', '..', /OUTSIDE_PROJECT/], ['file.list', '.scarloop', /PROTECTED_PATH/]]) {
    const before = c.audit().trim().split('\n').filter(Boolean).length;
    const r = await c.files({ folder: c.proj, tool, args: { path } });
    assert.notEqual(r.body.outcome, 'success', `${tool} ${path}`);
    assert.equal(r.body.state, 'DENIED', `${tool} ${path}: ${JSON.stringify(r.body)}`);
    const lines = c.audit().trim().split('\n').filter(Boolean);
    assert.equal(lines.length, before + 1, 'one signed line');
    const l = lastLine(c.audit());
    assert.equal(l.state, 'DENIED');
    assert.equal(l.ruleId, 'gateway.ARGS_INVALID');
    assert.match(l.reason, why, `${tool} ${path}: ${l.reason}`);
  }
  const ok = await c.files({ folder: c.proj, tool: 'file.read', args: { path: 'a.txt' } });
  assert.equal(ok.body.outcome, 'success');
  assert.equal(ok.body.state, 'READ');
  const l = lastLine(c.audit());
  assert.equal(l.state, 'READ');
  assert.notEqual(l.ruleId, 'gateway.ARGS_INVALID');
  assert.ok(!l.reason, 'an allowed read has no reason');
  assert.equal(verifyAudit(c.audit(), c.h.publicKey).ok, true);
});

test('RD-2: the argument schema of file.read, file.list, file.search and code.search refuses a path the project refuses, and accepts the allowed ones', () => {
  const base = real();
  const proj = join(base, 'proj');
  mkdirSync(join(proj, '.git'), { recursive: true });
  mkdirSync(join(proj, '.scarloop'), { recursive: true });
  writeFileSync(join(proj, 'a.txt'), 'x\n');
  const coding = codingTools(() => proj);
  const code = codeTools(() => proj);
  const schema = (name) => (coding.find((x) => x.name === name) ?? code.find((x) => x.name === name)).argsSchema;
  const message = (r) => JSON.stringify(r.error?.issues ?? []);
  const bad = [
    ['file.read', { path: '.scarloop/x' }, /PROTECTED_PATH/], ['file.read', { path: '../outside.txt' }, /OUTSIDE_PROJECT/], ['file.read', { path: '/etc/hosts' }, /OUTSIDE_PROJECT/],
    ['file.read', { path: '../outside.txt', question: 'what?' }, /OUTSIDE_PROJECT/],
    ['file.list', { path: '..' }, /OUTSIDE_PROJECT/], ['file.list', { path: '.scarloop' }, /PROTECTED_PATH/],
    ['file.search', { text: 'x', path: '..' }, /OUTSIDE_PROJECT/], ['file.search', { text: 'x', path: '.scarloop' }, /PROTECTED_PATH/],
    ['code.search', { kind: 'importers', path: '../outside.txt' }, /OUTSIDE_PROJECT/], ['code.search', { kind: 'importers', path: '.scarloop/x' }, /PROTECTED_PATH/],
  ];
  for (const [name, args, why] of bad) {
    const r = schema(name).safeParse(args);
    assert.equal(r.success, false, `${name} ${JSON.stringify(args)} must be refused at parse time`);
    assert.match(message(r), why, name);
  }
  const good = [['file.read', { path: 'a.txt' }], ['file.read', { path: 'missing.txt' }], ['file.list', {}], ['file.list', { path: '.' }], ['file.search', { text: 'x' }],
    ['file.search', { text: 'x', path: 'a.txt' }], ['code.search', { kind: 'map' }], ['code.search', { kind: 'definition', query: 'x' }], ['code.search', { kind: 'importers', path: 'a.txt' }]];
  for (const [name, args] of good) assert.equal(schema(name).safeParse(args).success, true, `${name} ${JSON.stringify(args)} must still parse`);
});
