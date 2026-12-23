// test helper (carried row S1a R2-1): one writer process for the stale-lock takeover stress test. It opens the store
// on the given home and workspace, appends `count` distinct facts to one site, one fact per call, and prints one JSON
// line {reported, errors} like site-memory-writer-child.mjs. While it holds the store write (hooks.beforeRename runs
// under the per-site lock), it writes an enter record and then an exit record to a shared probe file opened O_APPEND,
// so the parent can check from the file order that no two processes were ever inside the write at once. Usage: node
// site-memory-s2a-child.mjs <home> <workspaceId> <site> <tag> <count> <probeFile> (env SCARLOOP_SITES=on) It never
// throws: the parent asserts on what it prints. Zero model, zero network; the parent gives it a temp home.
import { randomBytes } from 'node:crypto';
import { openSync, writeSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { makeFact, openSiteMemory } from '../src/site-memory/index.mjs';

const [home, workspaceId, site, tag, countText, probeFile] = process.argv.slice(2);
const count = Number(countText);
let reported = 0;
const errors = [];
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));
const stamp = () => (performance.timeOrigin + performance.now()).toFixed(3);
let entered = 0;
try {
  const probeFd = openSync(probeFile, 'a', 0o600); // 'a' = O_APPEND: each record lands whole, in one total order
  const mem = openSiteMemory({
    home,
    workspaceId,
    env: process.env,
    platform: 'linux',
    exec: () => ({ status: 0, stdout: '', stderr: '' }),
    allowUnsigned: true, // An unsigned store is for tests and local previews only
    hooks: {
      beforeRename: () => {
        entered += 1;
        const id = `${process.pid}:${tag}:${entered}`;
        writeSync(probeFd, `E ${id} ${stamp()}\n`);
        Atomics.wait(SLEEP_CELL, 0, 0, 1); // stay inside the write a moment, so an overlap would show
        writeSync(probeFd, `X ${id} ${stamp()}\n`);
      },
    },
  });
  for (let i = 0; i < count; i += 1) {
    try {
      const f = makeFact({
        kind: 'page', args: [site, `https://${site}/s2a-${tag}-p${i}`], src: 'run', builder: { name: 's2a-child', version: '1' },
        runId: `s2a-${tag}`, auditSeq: i, validFrom: 1_764_000_000_000, evidence: randomBytes(32).toString('hex'),
      });
      const r = mem.append(site, [f]);
      reported += Number(r?.appended ?? 0);
    } catch (e) {
      errors.push(String(e?.code ?? e?.message ?? e));
    }
  }
} catch (e) {
  errors.push('OPEN:' + String(e?.code ?? e?.message ?? e));
}
process.stdout.write(JSON.stringify({ reported, errors }) + '\n');
