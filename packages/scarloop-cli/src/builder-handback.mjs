// What a builder run's result means for the coordinator, and whether builder runs are on.
//
// handbackVerdict(body): the coordinator reads a run's `hostRunUnknown` FIRST. `hostRunTouched: []` with
// `hostRunUnknown` set does NOT mean nothing changed, so the run is never handed back as clean then. A run that
// touched host-run files (package.json, scripts/**, *.config.*, .husky/...) is handed back with those names: the
// coordinator reviews them, then runs its own check in the same sandbox (`gateCheck`), never `npm test` on the host
// over files the builder wrote. Returns null for a run that is not a builder run (the result has no `builder: true`),
// so a plain run prints nothing new.

/** @returns {null | {clean: boolean, why: 'unknown' | 'touched' | 'no-record' | null, files: string[], words: string}} */
export function handbackVerdict(body) {
  if (!body || typeof body !== 'object' || body.builder !== true) return null;
  if (body.hostRunUnknown !== null && body.hostRunUnknown !== undefined) {
    return { clean: false, why: 'unknown', files: Array.isArray(body.hostRunTouched) ? [...body.hostRunTouched] : [],
      words: 'not clean: a command changed more files than the runner lists, so the host-run files that changed are not all known; the coordinator checks the whole folder before it uses the run' };
  }
  if (!Array.isArray(body.hostRunTouched)) {
    return { clean: false, why: 'no-record', files: [], words: 'not clean: the run result does not say which host-run files changed' };
  }
  if (body.hostRunTouched.length > 0) {
    return { clean: false, why: 'touched', files: [...body.hostRunTouched],
      words: 'review first: host-run files changed (' + body.hostRunTouched.join(', ') + '); the coordinator reads them, then runs its own check in the sandbox' };
  }
  return { clean: true, why: null, files: [], words: 'clean: no host-run file changed' };
}

/**
 * D14: the builder flag. Turned ON by default in S5, once the end-to-end's two legs passed: a builder run (`--builder`, which also
 * needs --auto and claude) starts when ACP_BUILDER_RUN_ENABLED is unset or exactly "true". Anything else ("", "false", "0", "1", "off") is off and the
 * request is a 409. A plain --auto run does not read the flag at all, so "off" is today's behaviour byte for byte (T12).
 */
export function builderFlagOn(env) {
  const v = env?.ACP_BUILDER_RUN_ENABLED;
  return v === undefined || v === 'true';
}

/** The words of the 409 when the flag is off: what turns it on, and the value it has (cut to 20 characters; a value that looks like a key is not shown). */
export function flagValueWords(v) {
  const text = String(v ?? '');
  const shown = /sk-|secret|token|key|bearer/i.test(text) || /^[A-Za-z0-9+/_=-]{24,}$/.test(text) ? '[hidden]' : text.length > 20 ? text.slice(0, 20) + '…' : text;
  return 'builder mode is on only when ACP_BUILDER_RUN_ENABLED is unset or exactly true; it is set to ' + (shown === '[hidden]' ? shown : "'" + shown + "'");
}
