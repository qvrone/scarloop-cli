// The recorded footprint of the `scarloop` CLI against Claude Code and Codex CLI, and the rule that decides whether a
// Rust launcher is the next item. A number counts only with the command that produced it and that command's raw output
// beside it.
export const STARTUP_LIMIT_MS = 1000;
export const IDLE_LIMIT_MB = 150;
export const METRICS = ['startup_ms', 'idle_rss_mb', 'peak_rss_mb', 'install_mb'];
export const TOOLS = ['scarloop', 'claude-code', 'codex'];
// `scarloop footprint check` refuses a record bigger than this (the committed Linux record is about 10 KB).
export const MAX_FOOTPRINT_BYTES = 1048576;

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const round1 = (x) => Math.round(x * 10) / 10;
// How each metric's value is derived from its samples: the check recomputes it.
export const AGGREGATE = {
  startup_ms: (xs) => round1(median(xs)),
  idle_rss_mb: (xs) => round1(median(xs)),
  peak_rss_mb: (xs) => round1(Math.max(...xs)),
  install_mb: (xs) => round1(Math.max(...xs)),
  runtime_mb: (xs) => round1(Math.max(...xs)),
};

export function rustVerdict(record) {
  const v = (metric) => record.rows.find((r) => r.tool === 'scarloop' && r.metric === metric)?.value;
  const startup = v('startup_ms');
  const idle = v('idle_rss_mb');
  if (startup === undefined || idle === undefined) return { verdict: 'unmeasured', reasons: ['scarloop start-up or idle memory has no row'] };
  const reasons = [];
  if (startup > STARTUP_LIMIT_MS) reasons.push(`start-up ${startup} ms > ${STARTUP_LIMIT_MS} ms`);
  if (idle > IDLE_LIMIT_MB) reasons.push(`idle memory ${idle} MB > ${IDLE_LIMIT_MB} MB`);
  return reasons.length ? { verdict: 'propose-rust', reasons } : { verdict: 'no-rust', reasons: [`start-up ${startup} ms <= ${STARTUP_LIMIT_MS} ms and idle ${idle} MB <= ${IDLE_LIMIT_MB} MB`] };
}

// Returns a list of problems; empty means every number has a command and output behind it.
export function checkRecord(record, { requiredTools = TOOLS } = {}) {
  const problems = [];
  if (!Array.isArray(record?.rows)) return ['record has no rows'];
  for (const [i, r] of record.rows.entries()) {
    const at = `row ${i} (${r.tool} ${r.metric})`;
    if (typeof r.command !== 'string' || !r.command.trim()) problems.push(`${at}: no command`);
    if (typeof r.output !== 'string' || !r.output.trim()) problems.push(`${at}: no output`);
    const agg = AGGREGATE[r.metric];
    if (!agg) { problems.push(`${at}: unknown metric`); continue; }
    if (!Array.isArray(r.samples) || !r.samples.length || !r.samples.every((x) => Number.isFinite(x) && x > 0)) {
      problems.push(`${at}: no positive samples`);
      continue;
    }
    if (agg(r.samples) !== r.value) problems.push(`${at}: value ${r.value} is not ${agg(r.samples)} from its samples`);
  }
  for (const tool of requiredTools) {
    for (const metric of METRICS) {
      if (!record.rows.some((r) => r.tool === tool && r.metric === metric)) problems.push(`${tool} ${metric}: missing`);
    }
  }
  const want = rustVerdict(record);
  if (record.verdict !== want.verdict) problems.push(`verdict ${record.verdict} is not ${want.verdict}`);
  return problems;
}
