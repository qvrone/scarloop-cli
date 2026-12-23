/**
 * One controller step. The rungs decide (pure); only when the rungs name a trigger does the injected port get one
 * call, and its answer is checked before it can become an action. The caller (S2 and later) does the acting, the
 * read-back (effects.ts `readBack`) and the bookkeeping; this folder does no I/O.
 */
import { decide, type Decision } from './rungs.js';
import { resolveAsk, type AskContext, type ModelPort, type Resolution } from './triggers.js';
import type { ControllerFacts } from './types.js';

export interface StepOutcome { decision: Decision; resolution: Resolution | null; /** language-model calls this step used */ modelCalls: number; /** the model's own T7 answer, redacted and cut (device only) */ raw?: string }

export async function controllerStep(facts: ControllerFacts, port: ModelPort, ctx: AskContext): Promise<StepOutcome> {
  const decision = decide(facts);
  if (decision.kind !== 'ask') return { decision, resolution: null, modelCalls: 0 };
  const { resolution, modelCalls, raw } = await resolveAsk(decision, facts, port, ctx);
  return { decision, resolution, modelCalls, ...(raw !== undefined ? { raw } : {}) };
}
