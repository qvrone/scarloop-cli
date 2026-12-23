// The gateway's AuditSink, written as the signed, chained local audit (audit.mjs). One line per call:
//   write   → PENDING (write-ahead, durable before the tool runs) then its outcome VERIFIED | UNCERTAIN | FAILED
//   read    → READ (allowed and returned, no effect, so no intent)
//   refused → DENIED (blocked by a table, the session, invalid arguments, held for an approval nobody gave, or a
//             computer_use.* read that threw, F3; any other tool's allowed read that threw is still READ) The reason
// of a computer_use.* or desktop.rules line is its code token(s) only. A write's intent and outcome are adjacent: the
// sink holds a lock from recordStarted until that call's outcome, so parallel tool calls in one agent step cannot
// interleave them. With `currentAsk`, the lines of an asked call carry asked: {id, via} (the first call of the ask
// scope only).
import { createHash } from 'node:crypto';
import { ASK_VIAS, canonical, SANDBOX_ROUTE_RULE } from './audit.mjs';
import { SIGNED_OUT_WORDS, STALE_WORDS } from './fresh-words.mjs';

const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');
export const actionDigest = (entry) => sha256Hex(canonical({ tool: entry.toolName, args: entry.args ?? null }));

// The rule that decided the call. An allowed write names its governing table's row; a refusal names its code.
export function ruleOf(entry, governedBy) {
  const p = entry.policy ?? {};
  if (entry.outcome === 'blocked' || entry.outcome === 'escalated' || p.decision === 'denied' || p.decision === 'not_checked') {
    const deciding = governedBy && p.rules?.find((r) => r.table === governedBy && r.rule !== 'allow_rest');
    if (deciding && p.decision === 'denied') return { ruleId: deciding.table + '.' + deciding.rule, ruleVersion: deciding.version };
    const code = p.code ?? entry.code ?? (entry.outcome === 'escalated' ? 'APPROVAL_REQUIRED'
      : /^Invalid arguments/.test(entry.error ?? '') ? 'ARGS_INVALID' : 'REFUSED');
    return { ruleId: 'gateway.' + code, ruleVersion: 0 };
  }
  const own = governedBy && p.rules?.find((r) => r.table === governedBy);
  if (own) return { ruleId: own.table + '.' + own.rule, ruleVersion: own.version };
  return { ruleId: 'tables.allow_rest', ruleVersion: p.rules?.length ?? 0 };
}

// The digest a write's own read-back found when it did NOT match what was written (the gateway records it as a
// read-back that differs). It joins the UNCERTAIN line: what landed.
const landedOf = (entry) => {
  const r = entry.policy?.readBack;
  const ok = r?.status === 'differs' && /^sha256:[0-9a-f]{64}$/.test(String(r.proof));
  return ok ? r.proof.slice(7) : null;
};

// computer_use.act's read-back proof is prose (the gateway's own fresh-snapshot verdict, already cut to 500 characters
// before the sink sees it). Its sha256 is the signed read-back digest, so a confirmed act is VERIFIED; the prose
// itself is stored nowhere. Every other tool still needs the `sha256:<hex64>` form.
export const DESKTOP_ACT_TOOL = 'computer_use.act';
const readbackOf = (entry) => {
  const proof = entry.policy?.verification?.status === 'confirmed' ? entry.policy.verification.proof : null;
  if (typeof proof !== 'string') return null;
  if (/^sha256:[0-9a-f]{64}$/.test(proof)) return proof.slice(7);
  if (entry.toolName === DESKTOP_ACT_TOOL && proof.length > 0) return sha256Hex(proof);
  return null;
};

// F1b: an act whose read-back found nothing to read (the library's `refused` and `not_delivered`: nothing was sent) is
// FAILED, not UNCERTAIN: no effect can have landed.
const nothingSent = (entry) => entry.toolName === DESKTOP_ACT_TOOL && entry.policy?.readBack?.status === 'not_found';

// The signed reason of a desktop call holds no screen text and no element name. For computer_use.* and desktop.rules,
// reasonOf keeps the leading code token and replaces the rest with a placeholder naming the sha256 of the full text
// (the person saw that text once, in their terminal). Applied on every branch that writes a reason. Up to two more
// code tokens directly after the first are kept when each holds an underscore and ends at ':' or the end
// (`SNAPSHOT_REFUSED: POLICY_UNREADABLE`, `AGENT_DESKTOP_REFUSED ACCESSIBILITY_NOT_GRANTED`), so a refusal still names
// its cause; an element name is never such a token in the texts the desktop tools write.
export const DESKTOP_RULES_TOOL = 'desktop.rules';
export const DETAIL_KEPT_OFF = '[detail kept off the audit: sha256:';
/** The fixed texts this file writes itself: no model or screen wrote them, so they are kept whole. */
export const REPLAYED_REASON = 'replayed: the same call already ran in this run';
// The not-fresh refusals are harness text too (fresh-words.mjs), so the signed line keeps their words. r2 m10: only
// the words production really sends (the 'SESSION_NOT_FRESH: ' + words forms never were).
const FIXED_REASONS = new Set([REPLAYED_REASON, 'refused', STALE_WORDS, SIGNED_OUT_WORDS]);
const LEAD_CODE = /^[A-Z][A-Z0-9_]{2,40}(?![A-Za-z0-9_])/;
const NEXT_CODE = /^(:\s*|\s+)([A-Z][A-Z0-9]*_[A-Z0-9_]*)(?=:|$)/;
const isComputerUse = (toolName) => typeof toolName === 'string' && toolName.startsWith('computer_use.');
const keepsCodeOnly = (toolName) => typeof toolName === 'string' && (toolName.startsWith('computer_use.') || toolName === DESKTOP_RULES_TOOL);

/** The code tokens a reason starts with (separators normalised) and the raw text after them. */
function splitCode(text) {
  const lead = LEAD_CODE.exec(text);
  if (!lead) return { code: '', tail: text };
  let code = lead[0];
  let rest = text.slice(lead[0].length);
  for (let i = 0; i < 2; i += 1) {
    const m = NEXT_CODE.exec(rest);
    if (!m || m[2].length > 41) break;
    code += (m[1].startsWith(':') ? ': ' : ' ') + m[2];
    rest = rest.slice(m[0].length);
  }
  return { code, tail: rest };
}

/** The code tokens a reason starts with ('' when it starts with none). */
export const codePrefixOf = (text) => splitCode(String(text)).code;

/** The reason a signed line carries for `entry` (null stays null; tools other than the desktop ones unchanged). */
export function reasonOf(entry, raw) {
  if (raw === null || raw === undefined) return null;
  if (!keepsCodeOnly(entry?.toolName)) return raw;
  const text = String(raw);
  if (FIXED_REASONS.has(text)) return text;
  const { code, tail } = splitCode(text);
  // Exactly a code (the thing rule changes sign: `RULE_CHANGE_FAILED`): kept as it is.
  if (code !== '' && /^[\s:]*$/.test(tail)) return code;
  const kept = `${DETAIL_KEPT_OFF}${sha256Hex(text).slice(0, 12)}]`;
  return code === '' ? kept : `${code} ${kept}`;
}

const refusalText = (entry) => String(entry.error ?? entry.reason ?? entry.policy?.code ?? (entry.outcome === 'replayed' ? REPLAYED_REASON : 'refused'));

// write(fields, ran) appends one durable signed line (and throws if it cannot); governance(toolName) → governedBy.
/** The only grant a shell.run gets (runtime/coding-tools.ts): the Rust runner, no network, writes inside the project only. */
export const SHELL_SANDBOX_GRANT = Object.freeze({ rule: SANDBOX_ROUTE_RULE, version: 1, network: false, write: 'project' });

export function createAuditSink({ write, governance, onLine, hooks = null, currentAsk = null, readReason = null }) {
  // kill matrix: named points around a write's intent and outcome (deps.jobHooks; the shipped CLI never sets it).
  const at = async (point, entry, state) => { if (hooks?.at) await hooks.at(point, { tool: entry.toolName, state }); };
  let held = null; // { callId, base, release }
  let queue = Promise.resolve();
  const lines = [];
  const acquire = () => {
    let release;
    const mine = new Promise((r) => { release = r; });
    const turn = queue.then(() => release);
    queue = queue.then(() => mine);
    return turn;
  };
  // The ask scope's FIRST call (its own callId) carries `asked`; a nested call with another callId does not.
  const askedOf = (entry) => {
    let s = null;
    try { s = currentAsk?.() ?? null; } catch { s = null; }
    // F3/N6: a closed scope, or one without the shown candidates, signs nothing.
    if (!s || s.open === false || typeof s.id !== 'string' || !ASK_VIAS.includes(s.via) || !Array.isArray(s.shown)) return null;
    // N3: only the call the person was shown: its action digest must be one of the scope's candidates.
    const d = actionDigest(entry);
    if (!s.shown.some((x) => x && actionDigest(x) === d)) return null;
    const id = typeof entry.callId === 'string' && entry.callId !== '' ? entry.callId : null;
    if (id === null) return null;
    if (s.callId === null || s.callId === undefined) s.callId = id;
    return s.callId === id ? { id: s.id, via: s.via } : null;
  };
  const baseOf = (entry) => {
    const asked = askedOf(entry);
    return {
      runId: entry.callId ?? null, tool: entry.toolName, ...ruleOf(entry, governance(entry.toolName)), actionDigest: actionDigest(entry),
      // A shell.run names its sandbox route on both of its lines (the grant is fixed by the harness, not the model).
      ...(entry.toolName === 'shell.run' ? { sandbox: SHELL_SANDBOX_GRANT } : {}),
      ...(asked ? { asked } : {}),
      // -addendum-1 A1b: the facts and the rule that derived a press (a desktop.derive line), signed with it.
      ...(entry.act !== undefined && entry.act !== null ? { act: entry.act } : {}),
    };
  };
  async function put(fields, ran, entry) {
    const written = await write(fields, ran);
    lines.push(written);
    // A live view of the run (harness streaming): told only after the line is durable, and it can never fail the write.
    try { onLine?.(fields, entry); } catch { /* the view is best effort */ }
    return written;
  }
  return {
    lines,
    async recordStarted(entry) {
      const release = await acquire();
      const base = { ...baseOf(entry), decision: 'allow' };
      try {
        await put({ ...base, reason: null, state: 'PENDING', readbackDigest: null }, false, entry);
      } catch (error) {
        release();
        throw error;
      }
      held = { callId: entry.callId, base, release };
      await at('audit:afterIntent', entry, 'PENDING');
    },
    async record(entry) {
      if (held && entry.callId === held.callId) {
        const { base, release } = held;
        held = null;
        const readbackDigest = entry.outcome === 'success' ? readbackOf(entry) : null;
        // VERIFIED only on a confirmed read-back; a failure after the intent may have landed, so it is UNCERTAIN.
        // F1b: an act whose read-back says nothing was sent is FAILED.
        const state = readbackDigest ? 'VERIFIED' : nothingSent(entry) ? 'FAILED' : 'UNCERTAIN';
        try {
          await at('audit:beforeOutcome', entry, state);
          const landed = state === 'UNCERTAIN' ? landedOf(entry) : null;
          const fields = { ...base, reason: reasonOf(entry, entry.error ?? null), state, readbackDigest };
          await put(landed ? { ...fields, landed } : fields, true, entry);
        } finally {
          release();
        }
        await at('audit:afterOutcome', entry, state);
        return;
      }
      const release = await acquire();
      try {
        // A read the tables allowed is an allowed read with no effect. F3: a computer_use.* read that threw is DENIED
        // with its code, so "no rule, no look" (a thrown snapshot refusal) is never an allowed read. Only
        // computer_use.*: every other tool keeps the old rule (a failing allowed read is READ), which existing tests
        // pin (claude-code-3 CC3-b3: a failing mcp__ read; nesy-tools LT-5: a failing tool.propose).
        const allowedRead = entry.riskClass === 'read' && entry.policy?.decision === 'allowed'
          && (!isComputerUse(entry.toolName) || entry.outcome === 'success');
        // A browse call (and a web.read while browse is offered in the run) signs its code tokens as the reason, and
        // is DENIED when the driver refused it. `readReason(entry)` is the browse driver's own record of THIS call,
        // taken once.
        const own = allowedRead && readReason ? readReason(entry) : null;
        const readOk = allowedRead && !(own && own.denied);
        await put({
          ...baseOf(entry), decision: readOk ? 'allow' : 'deny',
          reason: own ? own.line : allowedRead ? null : String(reasonOf(entry, refusalText(entry))).slice(0, 500),
          state: readOk ? 'READ' : 'DENIED', readbackDigest: null,
        }, false, entry);
      } finally {
        release();
      }
    },
  };
}
