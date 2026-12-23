import { delimiter, join } from 'node:path';

// Lists each distinct `scarloop` executable on PATH, in PATH order. Two PATH
// entries that resolve to the same real file count once (G-1.5b).
export function findScarloopInstalls(pathEnv, { realpath, isExecutable, name = 'scarloop' }) {
  const seen = new Set();
  const installs = [];
  for (const dir of (pathEnv || '').split(delimiter).filter(Boolean)) {
    const candidate = join(dir, name);
    if (!isExecutable(candidate)) continue;
    const real = realpath(candidate);
    if (seen.has(real)) continue;
    seen.add(real);
    installs.push(candidate);
  }
  return installs;
}

export function doctorReport(installs) {
  const ok = installs.length <= 1;
  const warnings = ok
    ? []
    : [installs.length + ' scarloop installs on PATH; the first one wins. Remove the others: ' + installs.join(', ')];
  return { ok, installs, warnings };
}
