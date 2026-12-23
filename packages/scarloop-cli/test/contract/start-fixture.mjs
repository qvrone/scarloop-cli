// Starts cloud-fixture.mts and resolves {origin, workspaceId, pair(pem), revoke(id), close()}.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const backend = fileURLToPath(new URL('../../../../apps/backend-api/', import.meta.url));
export const FIXTURE_WORKSPACE = '11111111-1111-4111-8111-111111111111';

export function startCloudFixture() {
  // Placeholder values that only satisfy the backend env schema at import; the fixture uses no database.
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test',
    CREDENTIALS_ENCRYPTION_KEY: 'a'.repeat(64), JWT_SECRET: 'fixture', COOKIE_SECRET: 'fixture',
    DATABASE_URL: 'postgres://fixture@127.0.0.1:1/none', FIXTURE_WORKSPACE };
  const child = spawn(backend + 'node_modules/.bin/tsx', [fileURLToPath(new URL('./cloud-fixture.mts', import.meta.url))], { cwd: backend, env, stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('cloud fixture did not start: ' + err.slice(-500))); }, 60_000);
    child.stderr.on('data', (c) => { err += c; });
    child.stdout.on('data', (c) => {
      out += c;
      const m = out.match(/PORT (\d+)/);
      if (!m) return;
      clearTimeout(timer);
      const origin = `http://127.0.0.1:${m[1]}`;
      const post = async (path, body) => (await fetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
      resolve({
        origin,
        workspaceId: FIXTURE_WORKSPACE,
        pair: async (publicKeyPem) => (await post('/__test/pair', { publicKeyPem })).token,
        revoke: (deviceId) => post('/__test/revoke', { deviceId }),
        close: () => new Promise((r) => { child.once('close', r); child.kill('SIGTERM'); }),
      });
    });
    child.once('close', (code) => { clearTimeout(timer); reject(new Error('cloud fixture exited ' + code + ': ' + err.slice(-500))); });
  });
}
