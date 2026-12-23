import type { RunContext, ToolDefinition } from '../types.js';

/**
 * The only producer of the facts `identityVerified` and `disclosesSensitive` (judged by `sensitive_disclosure`). The
 * gateway spreads them over every other fact, so neither a model argument, nor a tool's own `policyFacts`, nor a
 * table's facts reader can claim them.
 *
 * Verified, per surface:
 * - a signed-in operator (`surface: 'operator'` with a `userId`) is verified
 *   for any record in their workspace;
 * - a member of the public is verified only for their OWN records: the server
 *   established that they are `subjectId` (`verifiedSubject`: caller-id match,
 *   OTP, signed visitor token) AND the tool returns only the run subject's
 *   records (`own_subject`). A search that can find anyone's (`any_subject`) is
 *   never verified for them, so an unverified or verified caller asking about
 *   another customer is refused by `deny_flag_without_identity`.
 */
export function identityFacts(
  definition: Pick<ToolDefinition<any>, 'disclosesSensitive'>,
  context: RunContext,
): { identityVerified: boolean; disclosesSensitive: boolean } {
  const scope = definition.disclosesSensitive;
  // An own-subject tool on a run with no subject returns only shared workspace facts.
  const disclosesSensitive = scope === 'any_subject' || (scope === 'own_subject' && Boolean(context.subjectId));
  const operator = context.surface === 'operator' && Boolean(context.userId);
  const ownVerified = scope === 'own_subject'
    && Boolean(context.subjectId)
    && context.verifiedSubject?.subjectId === context.subjectId;
  return { identityVerified: operator || ownVerified, disclosesSensitive };
}
