// The smallest part of the job-test plumbing: imports nothing from src/ except through a dynamic import, so a test of a module that does not
// exist yet fails with "NOT BUILT" and never with an unrelated missing file (the runtime bundle, the harness).
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const SRC = fileURLToPath(new URL('../src/', import.meta.url));
export const MIN = 60_000;
export const DAY = 24 * 60 * MIN;
export const T0 = Date.UTC(2026, 10, 16, 6, 0); // 2026-11-16 06:00 UTC = 11:30 Asia/Kolkata
export const sha = (data) => createHash('sha256').update(data).digest('hex');

/** The module the test needs, or a failure that names it: a missing module is the feature not built yet, never a harness fault. */
export async function need(name) {
  try { return await import('../src/' + name); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && String(error.message).includes(name)) throw new Error('NOT BUILT: src/' + name + ' does not exist yet');
    throw error;
  }
}


export async function waitFor(fn, { ms = 20_000, every = 15, what = 'the condition' } = {}) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out after ' + ms + ' ms waiting for ' + what);
    await new Promise((r) => setTimeout(r, every));
  }
}
