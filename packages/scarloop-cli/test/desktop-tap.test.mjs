// The env-gated, read-only step tap in createDesktopRuntime (SCARLOOP_A68_TAP). Off unless the variable names a
// directory; with it, one record per act in <dir>/desktop-tap.jsonl; and the act's value is the same either way.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopStore } from '../src/desktop-store.mjs';
import { isDeniedApp } from '../src/desktop-deny.mjs';

const runtime = await import('../dist/runtime.mjs');
const FAKE = fileURLToPath(new URL('../../../libs/agent-runtime/src/computer-use/adapters/fixtures/fake-agent-desktop-mcp.mjs', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const live = [];
after(async () => { for (const rt of live.splice(0)) await rt.dispose(); });

const tree = (display) => ({ role: 'window', name: 'Calculator', children: [
  { ref_id: '@S:e1', role: 'button', name: '1', states: ['enabled'] },
  { ref_id: '@S:e3', role: 'statictext', name: 'Display', value: display, states: ['enabled'] },
] });
const snap = (display) => ({ data: { app: 'Calculator', window: { id: 'w-1', title: 'Calculator' }, ref_count: 2, complete: true, tree: tree(display) } });
const DELIVERED = { data: { disposition: { delivery: 'delivered_verified', retry: 'unsafe' } } };
const ACT = { workspaceId: WS, app: 'Calculator', verb: 'click', ref: '@e1', perceivedRole: 'button', perceivedName: '1',
  expectedEffect: { kind: 'value', selector: { role: 'statictext', name: 'Display' }, value: '1' } };

function build(env) {
  const dir = mkdtempSync(join(tmpdir(), 'qv-a68-tap-'));
  const scenarioPath = join(dir, 'scenario.json');
  const logPath = join(dir, 'log.jsonl');
  writeFileSync(scenarioPath, JSON.stringify({ snapshots: [snap('0'), snap('0'), snap('0'), snap('0'), snap('0'), snap('1'), snap('1')], actions: { desktop_click: [DELIVERED] } }));
  writeFileSync(logPath, '');
  const client = new runtime.AgentDesktopClient({ command: process.execPath, prefixArgs: [FAKE], env: { ...process.env, AGENT_DESKTOP_FAKE_SCENARIO: scenarioPath, AGENT_DESKTOP_FAKE_LOG: logPath }, timeoutMs: 5000 });
  const home = mkdtempSync(join(tmpdir(), 'qv-a68-home-'));
  const signed = new Map();
  const store = desktopStore({ home, signedDigest: (key) => signed.get(key) });
  signed.set('config', store.writeConfig({ v: 1, enabled: true, workspaceId: WS, binPath: '/opt/homebrew/bin/agent-desktop', binSha256: 'a'.repeat(64), hostApp: null }).digest);
  const w = store.writeRules({ app: 'Calculator', workspaceId: WS, allowedElementNames: ['1'] });
  signed.set(w.key, w.digest);
  const source = runtime.createDesktopGovernanceSource({ store, activeRun: () => true, isDenied: (app, host) => isDeniedApp(app, host), getConfig: (ws) => store.readConfig({ workspaceId: ws }), workspaceId: WS });
  const rt = runtime.createDesktopRuntime({ env, log: () => undefined, binPath: '/nonexistent/agent-desktop', governance: source, isDenied: (app) => isDeniedApp(app, null), requireRun: source.requireRun, client: () => client });
  live.push(rt);
  const ctx = { workspaceId: WS, sessionId: 's-1', idempotencyKey: 'k-1' };
  const act = async () => {
    // the driver's own look first, so the ref is the one the snapshot tool printed
    const seen = await rt.snapshot.handler({ args: { app: 'Calculator' }, context: ctx, signal: new AbortController().signal });
    const ref = /(@e\d+)\s+button\s+"1"/.exec(seen.screen)?.[1] ?? /(@e\d+)[^\n]*"1"/.exec(seen.screen)?.[1];
    assert.ok(ref, seen.screen);
    return rt.act.handler({ args: { ...ACT, ref }, context: { ...ctx, approvalId: 'x' }, signal: new AbortController().signal });
  };
  const clicks = () => readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.method === 'tools/call' && m.params?.name === 'desktop_click').length;
  return { act, clicks };
}
const stable = (v) => { const c = JSON.parse(JSON.stringify(v)); if (c.result?.outcome?.latency) delete c.result.outcome.latency; return c; };

test('A68 S0: the variable unset is today\'s act (no tap); set, one record per act and the same value', async () => {
  const off = build({});
  const vOff = await off.act();
  assert.equal(vOff.status, 'verified', JSON.stringify(vOff.result?.refusal));
  const tapDir = mkdtempSync(join(tmpdir(), 'qv-a68-dir-'));
  const on = build({ SCARLOOP_A68_TAP: tapDir });
  writeFileSync(join(tapDir, 'current.json'), JSON.stringify({ task: 'calc-1', run: 4 }));
  const vOn = await on.act();
  assert.deepEqual(stable(vOn), stable(vOff));
  assert.equal(on.clicks(), off.clicks());
  const lines = readFileSync(join(tapDir, 'desktop-tap.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.deepEqual([lines[0].task, lines[0].run, lines[0].step, lines[0].verdict, lines[0].needsPerson], ['calc-1', 4, 0, 'verified', false]);
  assert.deepEqual(lines[0].action, { verb: 'click', role: 'button', name: '1', hasValue: false });
  assert.ok(lines[0].after.some((e) => e.value === '1'), 'the screen after the act is in the record');
});

test('A68 S0: with the variable set but no current.json nothing is written and the act is unchanged', async () => {
  const tapDir = mkdtempSync(join(tmpdir(), 'qv-a68-dir-'));
  const ref = await build({}).act();
  const v = await build({ SCARLOOP_A68_TAP: tapDir }).act();
  assert.deepEqual(stable(v), stable(ref));
  assert.equal(existsSync(join(tapDir, 'desktop-tap.jsonl')), false);
});
