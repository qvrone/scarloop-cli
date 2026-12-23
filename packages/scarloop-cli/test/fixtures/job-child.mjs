// A harness in its own process on REAL files, for the kill matrix. The parent starts it, drives it over stdin (one
// JSON command per line, one JSON answer per line on stdout), kills it with SIGKILL, and starts it again on the same
// home. Environment (all set by the parent): JOB_HOME, JOB_USERHOME, JOB_PROJECT, JOB_KEYCHAIN (json file), JOB_CLOCK
// (file holding the current time in ms; the parent moves it), JOB_AGENT_ARGS (json array: the fixture's args),
// JOB_KILL ("point[#n][@tool]": SIGKILL self at the n-th time (default 1) that jobHooks.at(point, info) is called with
// info.tool matching), JOB_HOOK_LOG (file: every point name called, one per line, so the parent can record the list
// from a happy run: M10), JOB_CLOUD ("down": the heartbeat is refused). The shipped CLI never sets deps.jobHooks; only
// this fixture does.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fakeKeychain, makeDeps } from '../helpers.mjs';
import { fileKeychain, FAKE } from '../job-helpers.mjs';
import { startHarness } from '../../src/harness.mjs';
import { harnessRequest } from '../../src/harness-client.mjs';

const E = process.env;
const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');
let slept = 0;
const clock = () => Number(readFileSync(E.JOB_CLOCK, 'utf8')) + slept;
const [kp, ...kr] = (E.JOB_KILL ?? '').split('@')[0].split('#');
const killTool = (E.JOB_KILL ?? '').includes('@') ? E.JOB_KILL.split('@')[1] : null;
let seen = 0;
// JOB_HOOKS_JSON: [{point, writeFile: {path, content}}]: a callback hook for the lock tests (a concurrent booter's lock appearing at a named point)
const scripted = JSON.parse(E.JOB_HOOKS_JSON ?? '[]');
const hooks = {
  at: async (point, info) => {
    for (const h of scripted) if (h.point === point && h.writeFile) writeFileSync(h.writeFile.path, h.writeFile.content);
    if (E.JOB_HOOK_LOG) appendFileSync(E.JOB_HOOK_LOG, point + (info?.tool ? '@' + info.tool : '') + '\n');
    if (kp && point === kp && (!killTool || info?.tool === killTool)) { seen += 1; if (seen === Number(kr[0] ?? 1)) process.kill(process.pid, 'SIGKILL'); }
  },
};
const down = E.JOB_CLOUD === 'down';
const fetch = async (url) => (/\/heartbeat$/.test(url) ? new Response(null, { status: down ? 503 : 204 }) : new Response('{}', { status: 404 }));
let h;
try {
  const deps = {
    ...makeDeps({ home: E.JOB_HOME, keychain: fileKeychain(E.JOB_KEYCHAIN), fetch, lines: [], now: clock, cwd: E.JOB_PROJECT, homeDir: E.JOB_USERHOME,
      makeProvider: () => { throw new Error('a job called a Scarloop model'); } }),
    // timers of the harness are never run here: the parent sends `tick` and `beat` itself
    acpAgents: { claude: { command: process.execPath, args: [FAKE, ...JSON.parse(E.JOB_AGENT_ARGS ?? '[]')], label: 'fake Claude' } },
    env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SARVAM|ANTHROPIC|OPENAI)_/.test(k))),
    sleep: async (ms) => { slept += ms; },
    jobHooks: hooks,
    // a real SIGTERM or SIGINT reaches the harness's own stop(), as in the shipped CLI (deps.mjs)
    // The process leaves when stop() is done (as `scarloop start` does: nothing else holds its event loop; this fixture's stdin reader would).
    onStop: (fn) => { for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { Promise.resolve(fn()).finally(() => process.exit(0)); }); },
  };
  h = await startHarness(deps);
  say({ boot: 'ok', socket: h.socketPath });
} catch (error) {
  say({ boot: 'error', code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 300) });
  process.exit(3);
}
const rl = createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  try {
    if (m.cmd === 'tick') { const r = await h.tickSchedules(); say({ id: m.id, ok: true, fired: r.map((x) => ({ id: x.id, state: x.state })) }); }
    else if (m.cmd === 'beat') { await h.beatNow(); say({ id: m.id, ok: true }); }
    else if (m.cmd === 'req') { const r = await harnessRequest(h.socketPath, m.method, m.path, m.body, 30_000); say({ id: m.id, ok: true, status: r.status, body: r.body }); }
    else if (m.cmd === 'stop') { await h.stop(); say({ id: m.id, ok: true }); process.exit(0); }
  } catch (error) { say({ id: m.id, ok: false, error: String(error?.message ?? error) }); }
});
