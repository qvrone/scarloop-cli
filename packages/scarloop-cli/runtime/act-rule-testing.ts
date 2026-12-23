// The TEST-ONLY entry of the act rule (built to test/dist/act-rule-testing.mjs; test/dist/ is git-ignored and not in
// package.json `files`, so it never ships). Everything the production entry exports, plus the loaders, the shape
// checker, the observed schema and the engine. A rule from a loader is { available, reason?, ruleSha256, actClauses,
// checked, contextFor(input), decide(input) }; `opts.engine` replaces evaluate for that instance only and is the ONLY
// engine seam.
import { loadRule, loadShape, type ActClauses, type LoadedRule } from './act-rule-core.js';

export * from './act-rule.js';
export { OBSERVED } from './act-rule-core.js';
export type { Engine, LoadedRule } from './act-rule-core.js';
export {
  parseProgram, checkProgram, evaluate, proofTree, checkProof, proofWords,
} from '../../../libs/agent-runtime/src/logic/datalog.js';

// Minor 1: only an OWN engine is a seam; an inherited Object.prototype.engine is never forwarded.
function ownEngine(opts: unknown): { engine?: unknown } {
  return typeof opts === 'object' && opts !== null && Object.prototype.hasOwnProperty.call(opts, 'engine')
    ? { engine: (opts as { engine?: unknown }).engine }
    : {};
}

/** The SAME load path `actRule` uses, the pin compare against the ACT_RULE_SHA256 literal included. */
export function loadPinnedForTest(text: string, opts: { engine?: unknown } = {}): LoadedRule {
  return loadRule(text, { pin: true, ...ownEngine(opts) });
}

/** No pin compare: available when the shape passes; decisions are stamped with sha256(text). */
export function loadRuleForTest(text: string, opts: { engine?: unknown } = {}): LoadedRule {
  return loadRule(text, { pin: false, ...ownEngine(opts) });
}

/** The shape check alone. */
export function checkRuleShape(text: string): { ok: true; actClauses: ActClauses } | { ok: false; reason: string } {
  const s = loadShape(text);
  return s.ok ? { ok: true, actClauses: s.actClauses } : { ok: false, reason: s.reason };
}
