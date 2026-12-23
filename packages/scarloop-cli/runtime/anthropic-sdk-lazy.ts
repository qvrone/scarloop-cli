// The Anthropic SDK, loaded only when a run actually uses the Anthropic provider. The runtime bundle
// (scripts/build-runtime.mjs) aliases '@anthropic-ai/sdk' to this file. esbuild hoists every import of an external
// package to the top of the bundle, so importing the SDK there directly would make the WHOLE harness fail to load on
// an install without it (it is an optional dependency). Here it is required on first use instead, and its absence is
// one clear error on the run that chose Anthropic, never a broken harness. Only what
// libs/agent-runtime/src/providers/anthropic.ts uses at run time: `new Anthropic(...)` and its error classes.
import { createRequire } from 'node:module';

const load = createRequire(import.meta.url);
let real: any = null;
function sdk(): any {
  if (real === null) {
    let m: any;
    try { m = load('@anthropic-ai/sdk'); } catch {
      throw new Error('the Anthropic SDK (@anthropic-ai/sdk) is not installed with scarloop; reinstall scarloop, or choose another provider with /login');
    }
    real = m?.default ?? m?.Anthropic ?? m;
  }
  return real;
}

// A constructible stand-in: `new Anthropic(opts)` builds the real client; `Anthropic.APIError` and the rest are the real classes.
const Anthropic: any = new Proxy(function Anthropic() { /* replaced by the real SDK on first use */ }, {
  construct(_target, args) { const C = sdk(); return new C(...args); },
  get(_target, prop) { return sdk()[prop]; },
});
export default Anthropic;
