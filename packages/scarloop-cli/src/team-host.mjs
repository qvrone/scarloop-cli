// Scarloop's own NeSy member in a team. It is always on the team, the person never names it, and it is not one of the up
// to 6 members they choose: it is stored at member index 6 with role `host` and family `scarloop` (migration 1057
// widened the tables; device-team.ts checks the same shape). It works out the split (the one planning call, which is
// its T7), orders the waves, checks each piece by reading it back, merges, and does screen steps; it asks a language
// model only when facts cannot answer. Its model is the person's `nesyModel` setting, Claude only (team-settings.mjs
// MODEL_ONLY_FAMILIES). Pure: no imports, so team-members.mjs, team-report.mjs and the harness's team-share.mjs can
// all use it without a cycle.

export const HOST_INDEX = 6;
export const HOST_FAMILY = 'scarloop';
export const HOST_ROLE = 'host';
/** member_capability@1's host row: the host edits no file itself; its own work is screen steps (device-team.ts CAPABILITY_REASONS). */
export const HOST_CAPABILITY = Object.freeze({ edit: 'no', reason: 'host_computer_use' });
/** The built-in nesyModel (team-settings.mjs DEFAULT_NESY_MODEL; a test keeps the two equal). */
export const HOST_FALLBACK_MODEL = 'acp:claude:sonnet';
/** §3.8 `--members` rule, the design's words first. */
export const HOST_NAMED_TEXT = 'the Scarloop member is always there: it joins every team by itself and is not one of the 6, so leave it out of --members';
/** §3.8 the strip's capability words. */
export const HOST_DUTIES_TEXT = 'works out the split, orders the waves, checks each piece by reading it back, merges, and does screen steps; asks a language model only when facts cannot answer';
/** The server's model id (device-team.ts MODEL_ID, C1): ':' allowed, the first character never '-' or ':'. */
const HOST_MODEL = /^[A-Za-z0-9._][A-Za-z0-9._:-]{0,99}$/;

/** The NeSy member's row of a team snapshot. A model that is not a model id is the built-in one (the row is always sent). */
export function hostMember(model, pieces = []) {
  const m = typeof model === 'string' && HOST_MODEL.test(model) ? model : HOST_FALLBACK_MODEL;
  return { index: HOST_INDEX, family: HOST_FAMILY, askedModel: m, role: HOST_ROLE, capability: { ...HOST_CAPABILITY }, pieces: [...pieces] };
}

/** Does this row claim to be the host in any way (its index, its role or its family)? */
const claimsHost = (m) => m.index === HOST_INDEX || m.role === HOST_ROLE || m.family === HOST_FAMILY;

/**
 * I16 for a snapshot the device is about to sign: exactly one NeSy member, and it is index 6, role host, family scarloop and edits
 * nothing (capability {edit:'no', reason:'host_computer_use'}), and its model is a model id that is not Scarloop's own (the CLI's
 * hostMember shapes the row, but the CLI is not trusted here: this is the signing boundary); every other member is a chosen one
 * (index 0..5, each index once, never role host or family scarloop).
 * isOwnModel: the harness passes agent-route.mjs's (kept out of this file so it stays import-free).
 * Returns an error text, or null when the members keep the rule.
 */
export function hostRuleError(members, { isOwnModel = () => false } = {}) {
  if (!Array.isArray(members)) return 'members must be a list';
  if (!members.every((m) => m !== null && typeof m === 'object')) return 'each member is an object';
  const hosts = members.filter(claimsHost);
  if (hosts.length !== 1) return `a team has exactly one Scarloop NeSy member (index ${HOST_INDEX}, role host, family scarloop); this one has ${hosts.length}`;
  const h = hosts[0];
  if (h.index !== HOST_INDEX || h.role !== HOST_ROLE || h.family !== HOST_FAMILY) return `the Scarloop NeSy member is index ${HOST_INDEX}, role host, family scarloop, and nothing else is`;
  if (h.capability?.edit !== 'no') return 'the Scarloop NeSy member edits no file itself';
  if (h.capability?.reason !== HOST_CAPABILITY.reason) return `the Scarloop NeSy member's capability reason is ${HOST_CAPABILITY.reason}`;
  if (typeof h.askedModel !== 'string' || !HOST_MODEL.test(h.askedModel) || isOwnModel(h.askedModel)) return 'the Scarloop NeSy member\'s model is a model id that is not Scarloop\'s own';
  // (at most 6 chosen: the caller caps the rows at 7, and exactly one of them is the host)
  const chosen = members.filter((m) => !claimsHost(m));
  if (!chosen.every((m) => Number.isInteger(m.index) && m.index >= 0 && m.index < HOST_INDEX)) return `a chosen member's index is 0 to ${HOST_INDEX - 1}`;
  if (new Set(chosen.map((m) => m.index)).size !== chosen.length) return 'each chosen member has its own index';
  return null;
}

/**
 * The terminal's lines for the host, under the plan table. planner: {turns, model} from the harness's /v1/team-plan answer
 * (turns null when an older harness did not count them: said so, never guessed). source: where the nesyModel came from, in words.
 */
export function hostLines({ model, source, planner }) {
  const turns = planner?.turns;
  let calls;
  if (!Number.isInteger(turns) || turns < 1) calls = 'not counted by this harness (restart it: scarloop stop, then scarloop start)';
  else {
    const which = turns === 1 ? 'the plan' : turns === 2 ? 'the plan and one repair' : `the plan and ${turns - 1} repairs`;
    const confirmed = typeof planner.model === 'string' && planner.model !== '' ? `confirmed ${planner.model}` : 'model not confirmed by the agent';
    calls = `${turns} (T7, ${which}), ${confirmed}`;
  }
  return [
    `Scarloop NeSy member (always on the team, not one of the 6): ${HOST_DUTIES_TEXT}`,
    `  its model ${model}${source ? ` (from: ${source})` : ''}; model calls for this plan: ${calls}`,
  ];
}
