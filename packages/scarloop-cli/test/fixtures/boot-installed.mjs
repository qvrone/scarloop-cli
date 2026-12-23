// Boots the harness of an INSTALLED scarloop (argv[2] = the installed version dir) with a fake sign-in and makes one
// governed write through it. Prints one JSON line. The installed tree must carry its own bundle and native engine.
import { login } from '../../src/device-login.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from '../helpers.mjs';

const root = process.argv[2];
let code = 1;
let h;
try {
  const { startHarness } = await import(root + '/src/harness.mjs');
  const { harnessRequest } = await import(root + '/src/harness-client.mjs');
  const { fetch } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }],
    [/\/heartbeat$/, { status: 204 }],
  ]);
  const opts = { home: tempHome(), keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000 };
  await login({ api: 'https://api.example.test', workspace: '11111111-1111-4111-8111-111111111111' }, makeDeps(opts));
  h = await startHarness(makeDeps(opts));
  const r = await harnessRequest(h.socketPath, 'POST', '/v1/runs', { tool: 'note.write', args: { name: 'installed', text: 'hi' } });
  process.stdout.write(JSON.stringify({ ok: true, status: r.status, state: r.body.state, rule: r.body.ruleId, readback: r.body.readbackDigest }) + '\n');
  code = 0;
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, code: error.code, message: String(error.message).slice(0, 300) }) + '\n');
} finally {
  await h?.stop();
}
process.exit(code);
