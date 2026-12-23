// A real second process for test/screen-slots.test.mjs. Not a test file (no .test suffix).
//   hold  <dir>  [purpose]        take one place, print {"slot":n}, then wait (killed by the test, or stdin closes)
//   hold-handled <dir> [purpose] as hold, but the process handles SIGINT itself (and stays alive)
//   race  <dir> <goFile>          wait for the go file, make one try on a one-place pool, print {"slot":n|null}
//   churn <dir> <rounds>          take and release a one-place pool <rounds> times, print {"done":n}
//   watch <dir> <stopFile>        read slot-0.lock in a tight loop until the stop file appears, print {"reads":n,"torn":m}
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createScreenSlots } from '../src/screen-slots.mjs';

const [mode, dir, arg] = process.argv.slice(2);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
let code = 0;
try {
  if (mode === 'hold') {
    const pool = createScreenSlots({ dir });
    const lease = pool.tryTake({ purpose: arg ?? 'signup' });
    out({ slot: lease ? lease.slot : null });
    if (lease) await new Promise((r) => { process.stdin.on('end', r); process.stdin.resume(); });
  } else if (mode === 'hold-handled') {
    const pool = createScreenSlots({ dir });
    process.on('SIGINT', () => {});
    const lease = pool.tryTake({ purpose: arg ?? 'signup' });
    out({ slot: lease ? lease.slot : null });
    if (lease) await new Promise((r) => { process.stdin.on('end', r); process.stdin.resume(); });
  } else if (mode === 'race') {
    const pool = createScreenSlots({ dir, max: 1, exitHook: false, sweepAtBuild: false });
    while (!existsSync(arg)) await new Promise((r) => setTimeout(r, 2));
    const lease = pool.tryTake({ purpose: 'race' });
    out({ slot: lease ? lease.slot : null });
    // A winner stays alive (holding its place) until the test closes stdin: a winner that exited would leave a stale lock
    // that the other cleaner may rightly take, and the round would count two winners for one place.
    await new Promise((r) => { process.stdin.on('end', r); process.stdin.resume(); });
  } else if (mode === 'churn') {
    const pool = createScreenSlots({ dir, max: 1, exitHook: false });
    let n = 0;
    for (let i = 0; i < Number(arg); i += 1) { const l = pool.tryTake(); if (l) { l.release(); n += 1; } }
    out({ done: n });
  } else if (mode === 'watch') {
    let reads = 0; let torn = 0;
    while (!existsSync(arg)) {
      let text = null;
      try { text = readFileSync(join(dir, 'slot-0.lock'), 'utf8'); } catch { /* no lock right now */ }
      if (text !== null) { reads += 1; try { const r = JSON.parse(text); if (!Number.isInteger(r.pid) || typeof r.nonce !== 'string') torn += 1; } catch { torn += 1; } }
    }
    out({ reads, torn });
  }
} catch (e) { code = 1; process.stderr.write(String(e?.stack ?? e) + '\n'); } finally { process.exitCode = code; }
process.exit(code);
