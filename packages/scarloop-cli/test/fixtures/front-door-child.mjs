// crash fixture: a REAL harness in its own process whose front door kills the process with SIGKILL at a named point
// (deps.frontDoorHooks.<point>), the way checkpoints-shadow.test.mjs kills at `beforeRename`. The parent test sends
// one request to the socket this prints, sees the stream die, and inspects what is left on disk. env FRONT_CHILD =
// JSON {home, userHome, project, keyDir, crashAt, door: [goal objects or strings]}
import { fileKeychain, makeDeps, scriptedFetch, scriptedModel, startHarness } from '../front-helpers.mjs';

const cfg = JSON.parse(process.env.FRONT_CHILD);
const model = scriptedModel({ door: cfg.door, run: [{ text: 'Done.' }] });
const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
const opts = { home: cfg.home, keychain: fileKeychain(cfg.keyDir), fetch, lines: [], now: () => 1_000_000, cwd: cfg.project, homeDir: cfg.userHome, sandboxBinary: null };
const points = ['afterGoal', 'beforeReceipt', 'afterReceipt'];
const frontDoorHooks = Object.fromEntries(points.map((p) => [p, () => { if (p === cfg.crashAt) process.kill(process.pid, 'SIGKILL'); }]));
const deps = Object.assign(makeDeps({ ...opts, makeProvider: () => model.provider }), { frontDoor: 'on', acpAgents: {}, frontDoorHooks });
const h = await startHarness(deps);
process.stdout.write(JSON.stringify({ ready: true, socket: h.socketPath }) + '\n');
