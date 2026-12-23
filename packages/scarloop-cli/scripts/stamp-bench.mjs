#!/usr/bin/env node
// 2.5: runs the big test (scripts/front-chain-bench.mjs, about 45 s, no model) and, ONLY if the child exits 0 with no
// failures and the mutation survivors equal spec.equivalentMutants, writes dist/front-chain-bench.json: what the test
// found plus the hashes of the build it was run against. `npm run stamp-bench`. Checkout only.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hashes } from '../src/symbolic-stamp.mjs';

const root = new URL('..', import.meta.url).pathname;
const say = (m) => process.stderr.write('stamp-bench: ' + m + '\n');
let code = 0;
try {
  const bound = Number(process.env.STAMP_BENCH_TIMEOUT_MS) || 300_000;
  const r = spawnSync(process.execPath, [join(root, 'scripts/front-chain-bench.mjs')],
    { cwd: root, encoding: 'utf8', timeout: bound, killSignal: 'SIGKILL', maxBuffer: 64e6 });
  if (r.error?.code === 'ETIMEDOUT') throw new Error(`the bench child did not exit within ${bound} ms; no stamp`);
  if (r.status !== 0) throw new Error(`the bench exited ${r.status}; no stamp. ${String(r.stderr).slice(-300)}`);
  let out;
  try { out = JSON.parse(r.stdout.trim().split('\n').pop()); } catch { throw new Error('the bench printed no summary line; no stamp'); }
  if (out.failures?.length) throw new Error('the bench reports failures: ' + out.failures.join('; '));
  const spec = JSON.parse(readFileSync(join(root, 'test/front-chain-spec.json'), 'utf8'));
  const want = spec.equivalentMutants.map((e) => e.id).sort().join();
  const got = [...(out.mutation?.survivors ?? [])].sort().join();
  if (want !== got) throw new Error('the mutation survivors differ from spec.equivalentMutants (a changed list is a reviewed edit of the spec): ' + got);
  const fc = await import(join(root, 'dist/front-chain.mjs'));
  const stamp = { v: 1, ...hashes(root),
    table: createHash('sha256').update(JSON.stringify(fc.FRONT_DOOR_JDM)).digest('hex'), program: fc.FRONT_PROGRAM_SHA,
    engine: { zen: createRequire(import.meta.url)('@gorules/zen-engine/package.json').version }, at: new Date().toISOString(),
    summary: { ...Object.fromEntries(['T', 'V', 'D', 'R'].map((k) => [k, out.spaces?.[k] ?? null])),
      mutation: { score: out.mutation?.score, survivors: out.mutation?.survivors }, counters: out.counters, lm: out.lm, osDeny: out.osDeny,
      gaps: out.gaps, wallMs: out.wallMs } };
  mkdirSync(join(root, 'dist'), { recursive: true });
  writeFileSync(join(root, 'dist/front-chain-bench.json.tmp'), JSON.stringify(stamp, null, 1) + '\n');
  renameSync(join(root, 'dist/front-chain-bench.json.tmp'), join(root, 'dist/front-chain-bench.json'));
  process.stdout.write(`stamp-bench: wrote dist/front-chain-bench.json (${out.mutation?.score}, ${out.wallMs} ms)\n`);
} catch (e) {
  say(e.message);
  code = 1;
} finally {
  process.exitCode = code;
}
process.exit(code);
