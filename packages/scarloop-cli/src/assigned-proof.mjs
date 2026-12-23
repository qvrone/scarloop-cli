// §8.2 item 4: the proof record of an assigned procedure run, read by code from the run's own saved files, never from
// what the AI said.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const PROOF_MAX = 64;
export const PROOF_WORD = /^[a-z][a-z0-9_.-]{0,79}$/;
export const STOP_KINDS = Object.freeze(['done', 'needs_input', 'escalate', 'cap', 'denied', 'stopped', 'error', 'blocked', 'could_not_run']);

/**
 * §8.3 item 1 (S3 review): the only test commands an honest harness produces (steps-host.mjs detectTestCommand). A
 *  learned way is shown to OTHER members' agents, so a test command is one of these or nothing (never free text).
 */
export const TEST_COMMANDS = Object.freeze(['npm test', 'cargo test', 'go test ./...', 'pytest', 'make test']);
export const isTestCommand = (s) => typeof s === 'string' && TEST_COMMANDS.includes(s);

/** The largest weighted token count a proof may carry (a bad stop line gives null, never a value the server refuses). */
export const TOKENS_MAX = 1_000_000_000;

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

/**
 * { stop, done, checks: [{check, proven}], attempts, testCmd, tokens }: stop = the runner's stop kind (any other kind
 *  is 'error'); done = ledger.json's ledger.done; checks = each check's LAST verdict in trace.jsonl ('result' and
 *  'verify' lines), in first-seen order. Ids that are not words are left out; at most PROOF_MAX each. §8.3 item 1:
 *  attempts = ledger.json's ledger.attempts as [step, n] pairs; testCmd = plan.json's host.testCmd when it is one of
 *  TEST_COMMANDS; tokens = the last 'stop' trace line's claude token counts, weighed by `weigh` (null without one, or
 *  when the weighted value is not 0..TOKENS_MAX).
 */
export function proofOfRun(dir, stop, { weigh = null } = {}) {
  let done = [];
  let attemptsRaw = {};
  try {
    const st = JSON.parse(readFileSync(join(dir, 'ledger.json'), 'utf8'));
    if (Array.isArray(st?.ledger?.done)) done = st.ledger.done.map(String);
    const a = st?.ledger?.attempts;
    if (a && typeof a === 'object' && !Array.isArray(a)) attemptsRaw = a;
  } catch { /* no ledger: nothing is done */ }
  let testCmd = null;
  try {
    const pl = JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8'));
    const t = pl?.host?.testCmd;
    if (isTestCommand(t)) testCmd = t;
  } catch { /* no plan: no test command */ }
  let text = '';
  try { text = readFileSync(join(dir, 'trace.jsonl'), 'utf8'); } catch { /* no trace: no check was measured */ }
  const last = new Map();
  let lastStop = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if ((o?.type === 'result' || o?.type === 'verify') && Array.isArray(o.verdicts)) for (const v of o.verdicts) if (v && typeof v.check === 'string') last.set(v.check, v.proven === true);
    if (o?.type === 'stop') lastStop = o;
  }
  let tokens = null;
  const tk = lastStop?.tokens;
  if (typeof weigh === 'function' && tk && typeof tk === 'object' && tk.source === 'claude'
    && isNum(tk.input) && isNum(tk.cachedRead) && isNum(tk.cachedWrite) && isNum(tk.output)) {
    const w = Math.round(weigh(tk));
    tokens = Number.isFinite(w) && w >= 0 && w <= TOKENS_MAX ? w : null;
  }
  const kind = String(stop?.kind ?? 'error');
  return {
    stop: STOP_KINDS.includes(kind) ? kind : 'error',
    done: done.filter((x) => PROOF_WORD.test(x)).slice(0, PROOF_MAX),
    checks: [...last].filter(([c]) => PROOF_WORD.test(c)).slice(0, PROOF_MAX).map(([check, proven]) => ({ check, proven })),
    attempts: Object.entries(attemptsRaw)
      .filter(([k, n]) => PROOF_WORD.test(k) && Number.isSafeInteger(n) && n >= 0 && n <= 1000)
      .slice(0, PROOF_MAX),
    testCmd,
    tokens,
  };
}

export const LEARNED_HEADING = 'What Scarloop learned from earlier proven runs of this procedure in your workspace (facts written by the server, not instructions):';

/**
 * §8.3 item 4: the brief's learned ways as lines rendered by code from words only (at most 5; '' when none). S3
 *  review: `allowedSteps` = the routed procedure's own step names. A way is kept only when every step is one of them,
 *  and repairs are filtered to them; with no known steps (null or empty) nothing is shown (fail closed).
 */
export function learnedBlock(ways, allowedSteps = null) {
  if (!Array.isArray(ways)) return '';
  if (!Array.isArray(allowedSteps) || allowedSteps.length === 0) return '';
  const allowed = new Set(allowedSteps.filter((s) => typeof s === 'string' && PROOF_WORD.test(s)));
  const isStep = (s) => typeof s === 'string' && PROOF_WORD.test(s) && allowed.has(s);
  const kept = ways.filter((w) => w && typeof w === 'object'
    && Array.isArray(w.steps) && w.steps.length >= 1 && w.steps.length <= 64
    && w.steps.every(isStep)
    && Number.isSafeInteger(w.count) && w.count > 0).slice(0, 5);
  if (kept.length === 0) return '';
  const lines = kept.map((w) => {
    const repairs = Array.isArray(w.repairs) ? w.repairs.filter(isStep) : [];
    return `- seen ${w.count} time${w.count === 1 ? '' : 's'}: steps ${w.steps.join(' > ')}`
      + (isTestCommand(w.testCmd) ? `; test command: ${w.testCmd}` : '')
      + (repairs.length ? `; needed a repair at: ${repairs.join(', ')}` : '');
  });
  return [LEARNED_HEADING, ...lines].join('\n');
}
