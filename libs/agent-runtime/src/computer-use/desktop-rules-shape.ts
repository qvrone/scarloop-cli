import { z } from 'zod';

/**
 * The owner's desktop rule body: one app's rules, exactly the gate's class-row shape (migration 922's
 * `desktop_governance` columns). Moved here from apps/backend-api/src/modules/agent/desktop-rules.routes.ts so the
 * backend route and the CLI's local rules files validate with ONE implementation. The route imports these; nothing
 * here changed in the move.
 */
export const DESKTOP_RULE_ACTION_VERBS = ['click', 'type', 'select', 'check', 'uncheck'] as const;
export const DESKTOP_RULE_REVERSIBILITY = ['reversible', 'compensatable', 'terminal'] as const;

/** No control characters; trimmed; 1..100 (migration 922's CHECK; Fastify's maxParamLength refuses a longer one first: 404, or 414 from Fastify 5.12). */
export const appSchema = z.string().min(1).max(100).refine((s) => s === s.trim() && !/[\u0000-\u001f\u007f]/.test(s), 'app name is not trimmed or has a control character');
const elementText = z.string().min(1).max(256);

export const rulesBodySchema = z.object({
  actionClasses: z.array(z.object({
    verb: z.enum(DESKTOP_RULE_ACTION_VERBS),
    role: z.string().min(1).max(64),
    name: z.string().max(256).nullable(),
    container: elementText.optional(),
    reversibility: z.enum(DESKTOP_RULE_REVERSIBILITY),
  }).strict()).max(200),
  allowedElementNames: z.array(elementText).min(1).max(500).optional(),
}).strict();

export type DesktopRulesBody = z.infer<typeof rulesBodySchema>;
