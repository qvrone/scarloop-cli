// The TEST-ONLY entry of the site rule (built to test/dist/site-rule-testing.mjs; test/dist/ is git-ignored and not in
// package.json `files`, so it never ships). Everything the production entry exports, plus the loader with the engine
// seam, the observed schema, the engine and the repository's envelope helpers (guard/result-screen.ts). A rule from
// the loader is { available, reason?, ruleSha256, checked, contextFor(input), decide(input), hopOk(...) };
// `opts.engine` replaces evaluate for that instance only and is the ONLY engine seam.
import { loadRule as loadCore, type LoadedSiteRule } from './site-rule-core.js';

export * from './site-rule.js';
export { OBSERVED } from './site-rule-core.js';
export type { Engine, LoadedSiteRule } from './site-rule-core.js';
export {
  parseProgram, checkProgram, evaluate, proofTree, checkProof, proofWords,
} from '../../../libs/agent-runtime/src/logic/datalog.js';
export { unwrapToolResult, envelopeOf, ENVELOPE_TAG } from '../../../libs/agent-runtime/src/guard/result-screen.js';

// Only an OWN engine is a seam; an inherited Object.prototype.engine is never forwarded.
function ownEngine(opts: unknown): { engine?: unknown } {
  return typeof opts === 'object' && opts !== null && Object.prototype.hasOwnProperty.call(opts, 'engine')
    ? { engine: (opts as { engine?: unknown }).engine }
    : {};
}

export function loadRule(text: string, opts: { pin: boolean; engine?: unknown }): LoadedSiteRule {
  return loadCore(text, { pin: opts?.pin === true, ...ownEngine(opts) });
}
