// test helper (M1): one writer process for the multi-process lock test. It appends `count` distinct facts to one site,
// one fact per call, and prints one JSON line {reported, errors}: reported = the sum of `appended` the store said it
// wrote, errors = the code of every error thrown. It never throws: the parent asserts on what it prints. Usage: node
// site-memory-writer-child.mjs <home> <workspaceId> <site> <tag> <count> (env SCARLOOP_SITES=on) Zero model, zero
// network; the parent gives it a temp home, never the real ~/.scarloop.
import { randomBytes } from 'node:crypto';
import { makeFact, openSiteMemory } from '../src/site-memory/index.mjs';

const [home, workspaceId, site, tag, countText] = process.argv.slice(2);
const count = Number(countText);
let reported = 0;
const errors = [];
try {
  const mem = openSiteMemory({
    home, workspaceId, env: process.env, platform: 'linux', exec: () => ({ status: 0, stdout: '', stderr: '' }),
    allowUnsigned: true, // A test store with no signed digest says so
  });
  for (let i = 0; i < count; i += 1) {
    try {
      const f = makeFact({
        kind: 'page', args: [site, `https://${site}/w${tag}-p${i}`], src: 'run', builder: { name: 'writer-child', version: '1' },
        runId: `child-${tag}`, auditSeq: i, validFrom: 1_764_000_000_000, evidence: randomBytes(32).toString('hex'),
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
