// The REAL cloud pairing and heartbeat routes (apps/backend-api computers.routes.ts) with in-memory stores.
// Started by test/e2e.test.mjs and test/login.test.mjs through apps/backend-api's tsx. Test-only control routes
// stand in for the owner in the panel: /__test/pair (create a code and approve a key) and /__test/revoke.
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';

const backend = fileURLToPath(new URL('../../../../apps/backend-api/', import.meta.url));
const require = createRequire(join(backend, 'package.json'));
const Fastify = (await import(pathToFileURL(require.resolve('fastify')).href)).default;
const { computerRoutes } = await import(pathToFileURL(join(backend, 'src/modules/computers/computers.routes.ts')).href);
const { DevicePairingService, InMemoryPairingStore } = await import(pathToFileURL(join(backend, 'src/modules/computers/device-pairing.ts')).href);
const { DeviceRegistry, InMemoryDeviceStore } = await import(pathToFileURL(join(backend, 'src/modules/computers/device-registry.ts')).href);
const { DeviceRateLimits } = await import(pathToFileURL(join(backend, 'src/modules/computers/device-rate-limit.ts')).href);

const WORKSPACE = process.env.FIXTURE_WORKSPACE ?? '11111111-1111-4111-8111-111111111111';
const OWNER = { workspaceId: WORKSPACE, userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };

const devices = new InMemoryDeviceStore();
const pairingStore = new InMemoryPairingStore();
// The durable store commits the device with the challenge; bridge the two in-memory stores the same way.
const consume = pairingStore.consume.bind(pairingStore);
pairingStore.consume = async (workspaceId, id, device, now) => {
  const ok = await consume(workspaceId, id, device, now);
  if (ok) devices.add(device);
  return ok;
};
const pairing = new DevicePairingService(pairingStore);
const registry = new DeviceRegistry(devices);

const app = Fastify();
await app.register(computerRoutes, { prefix: '/api/computers', pairing, registry, rateLimits: new DeviceRateLimits() });
app.post('/__test/pair', async (req) => {
  const { publicKeyPem } = req.body as { publicKeyPem: string };
  const challenge = await pairing.begin(OWNER);
  if (publicKeyPem) await pairing.approve(OWNER, challenge.id, publicKeyPem);
  return { token: challenge.token };
});
app.post('/__test/revoke', async (req) => {
  await registry.revoke(OWNER, (req.body as { deviceId: string }).deviceId);
  return { ok: true };
});
await app.listen({ host: '127.0.0.1', port: 0 });
const address = app.server.address();
process.stdout.write(`PORT ${typeof address === 'object' && address ? address.port : 0}\n`);
