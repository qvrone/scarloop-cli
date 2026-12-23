// capture: one trace line per symbolic evaluation, one file, 0600 in a 0700 directory, never sent anywhere. Imports
// node:fs only: no network, no model.
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';

/** The file writer: when the next line would pass the cap it STOPS (no rotation, nothing cut). */
export function createFileSink(dir, { cap = 2 * 1024 * 1024 } = {}) {
  const file = join(dir, 'front-chain.jsonl');
  return { file, async write(line) {
    let fh = null;
    try {
      await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
      fh = await fsp.open(file, 'a', 0o600);
      const text = JSON.stringify(line) + '\n';
      // The size is read on EVERY write: after "delete or archive" the next write recovers.
      if ((await fh.stat()).size + Buffer.byteLength(text) > cap) {
        return { ok: false, message: 'capture full: delete or archive ' + file };
      }
      await fh.write(text);
      return { ok: true };
    } catch (e) { return { ok: false, message: 'capture off: ' + (e?.code ?? 'error') }; }
    finally { await fh?.close(); }
  } };
}

/**
 * An in-memory destination (the bench): the same lines, only the last few are kept; every line
 *  is counted, and so is every line that names a model (lm is not null), not only the kept ones.
 */
export const memorySink = (keep = 20) => {
  const s = { count: 0, nonNull: 0, last: [], write(l) {
    s.count += 1;
    if (l.lm !== null) s.nonNull += 1;
    if (s.last.push(l) > keep) s.last.shift();
    return { ok: true };
  } };
  return s;
};

/**
 * Runs the events file says were traced, or failed to be, with no line in the trace file: per
 *  runId, inside the window both files cover. A skip is no run; a trimmed events file is no gap.
 */
export function captureGaps(events, trace) {
  const whole = (x) => x && typeof x === 'object' && Number.isFinite(x.at);
  const [ev, tr] = [events.filter(whole), trace.filter(whole)];
  const first = (a) => Math.min(...a.map((x) => x.at));
  const from = tr.length ? Math.max(first(ev), first(tr)) : -Infinity;
  const have = new Set(tr.map((t) => t.runId));
  return ev.filter((e) => e.at >= from && !e.skip && typeof e.traced === 'boolean'
    && (!e.traced || !have.has(e.runId)))
    .map((e) => ({ runId: e.runId, kind: e.traced ? 'missing' : 'write_failed' }));
}
