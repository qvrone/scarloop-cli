// The person names the team with `scarloop team --members family:model[:role],...`, and a named member is used as named
// or the team stops; it is never swapped for another agent or model, not even on a retry. Pure: no network, no model,
// no environment read. The probes, the install list and the limit marks are facts the caller read from the person's
// own harness and router home (team-command.mjs), handed in.
import { ACP_AGENTS, ACP_MODEL_ID } from './acp-client.mjs';
import { isOwnModel, ownModelRefusedText } from './agent-route.mjs';
import { HOST_FAMILY, HOST_NAMED_TEXT } from './team-host.mjs';

export const MAX_MEMBERS = 6;
export const MEMBER_ROLES = Object.freeze(['edit', 'review']);
export const NO_EDIT_MEMBER_TEXT = 'a team needs at least one edit member';
export const NO_NAMED_RETRY_TEXT = 'not retried: no other named member can take it';
export const AGY_EDIT_TEXT = 'agy reads files by running commands, which Scarloop refuses outside builder mode; it cannot edit yet. '
  + 'Name it `antigravity:<model>:review` to have it review';
/** A probe older than this is stale and refuses the member (DESIGN; the command probes fresh every time, so 0 s old). */
export const PROBE_MAX_AGE_MS = 10 * 60_000;
/** S5b-2a m1: how far ahead of this computer's clock a probe may be dated (skew) before it is refused. */
export const PROBE_SKEW_MS = 60_000;

const plain = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');

/** `family:model` or `family:model:review`, as the person wrote it. */
export const memberLabel = (m) => `${m.family}:${m.model}${m.role === 'review' ? ':review' : ''}`;
/** "member 2 (claude:sonnet)": numbered from 1 for people; `index` is from 0. */
export const memberName = (m) => `member ${m.index + 1} (${plain(memberLabel(m))})`;
/** Two choices are the same only when both the family and the model are. */
export const samePair = (a, b) => Boolean(a) && Boolean(b) && a.family === b.family && (a.model ?? null) === (b.model ?? null);

/**
 * The --members list to members [{index, family, model, role}], or {ok: false, error}. Each entry is family:model[:role],
 * role edit by default; at most MAX_MEMBERS; the same family and model may appear twice (each member has its own index).
 */
export function parseMembers(text) {
  if (typeof text !== 'string' || text.trim() === '') return { ok: false, error: '--members is empty: name each member as family:model[:review]' };
  const entries = text.split(',').map((e) => e.trim());
  if (entries.length > MAX_MEMBERS) return { ok: false, error: `--members names ${entries.length} members; at most ${MAX_MEMBERS}` };
  const members = [];
  for (const [i, e] of entries.entries()) {
    if (e === '') return { ok: false, error: `--members: member ${i + 1} is empty` };
    const parts = e.split(':');
    // The NeSy member is never named; it is on every team by itself and is not one of the 6
    if (parts[0] === HOST_FAMILY) return { ok: false, error: `--members: ${HOST_NAMED_TEXT}` };
    if (parts.length < 2 || parts.length > 3) return { ok: false, error: `--members: "${plain(e).slice(0, 80)}" is not family:model or family:model:review` };
    const [family, model, role = 'edit'] = parts;
    if (!Object.hasOwn(ACP_AGENTS, family)) return { ok: false, error: `--members: ${plain(family).slice(0, 40)} is not an agent (one of: ${Object.keys(ACP_AGENTS).join(', ')})` };
    if (!ACP_MODEL_ID.test(model)) return { ok: false, error: `--members: "${plain(model).slice(0, 80)}" is not a model id` };
    if (!MEMBER_ROLES.includes(role)) return { ok: false, error: `--members: the role must be edit or review, not "${plain(role).slice(0, 40)}"` };
    members.push({ index: i, family, model, role });
  }
  return { ok: true, members };
}

/**
 * member_capability@1: may this member do its role? First hit. Part A: a review is allowed for any installed agent;
 * an edit only for Claude (today's confined piece); agy and every other agent cannot edit until Part B gives them a
 * measured edit proof, which is not built, so no row reads one yet.
 */
export const MEMBER_CAPABILITY_V1 = Object.freeze([
  Object.freeze({ id: 'c.review', when: { role: 'review' }, allowed: true, reason: 'review_any_installed' }),
  Object.freeze({ id: 'c.claude_edit', when: { role: 'edit', family: 'claude' }, allowed: true, reason: 'claude_confined' }),
  Object.freeze({ id: 'c.agy_edit', when: { role: 'edit', family: 'antigravity' }, allowed: false, reason: 'agy_reads_by_commands' }),
  Object.freeze({ id: 'c.other_edit', when: { role: 'edit' }, allowed: false, reason: 'no_edit_proof' }),
]);

/** {allowed, reason, text}: the first row of member_capability@1 whose `when` matches. */
export function memberCapability({ family, role }) {
  const row = MEMBER_CAPABILITY_V1.find((r) => Object.entries(r.when).every(([k, v]) => ({ family, role })[k] === v));
  if (!row) return { allowed: false, reason: 'no_row', text: 'no capability row matches' };
  if (row.allowed) return { allowed: true, reason: row.reason, text: '' };
  const text = row.reason === 'agy_reads_by_commands'
    ? AGY_EDIT_TEXT
    : `${plain(family)} cannot edit yet: no edit proof exists for it (Part B). Name it \`${plain(family)}:<model>:review\` to have it review`;
  return { allowed: false, reason: row.reason, text };
}

/**
 * checkNamedMember: may this named member run as named? First hit, each refusal a closed reason and words. facts
 * {probes: {family: {offered, at, error}}, notInstalled: [family], limited: {family: untilIso}, now(),
 * maxProbeAgeMs}. The model must be in the agent's OWN probed list, exactly; an absent, stale or empty list refuses
 * (never "no list, so pass"). Returns {ok: true, capability} or {ok: false, reason, text}.
 */
export function checkNamedMember(m, { probes = {}, notInstalled = [], limited = {}, now = () => new Date(), maxProbeAgeMs = PROBE_MAX_AGE_MS } = {}) {
  const no = (reason, text) => ({ ok: false, reason, text: plain(text) });
  const { family, model } = m ?? {};
  if (!Object.hasOwn(ACP_AGENTS, family)) return no('unknown_agent', `${family} is not an agent`);
  if (isOwnModel(model)) return no('own_model', ownModelRefusedText(model));
  const probe = probes[family];
  if (notInstalled.includes(family) || probe?.error === 'NOT_INSTALLED') return no('not_installed', `${family} is not installed on this computer`);
  const nowMs = now().getTime();
  const until = limited[family];
  if (until !== undefined && until !== null) {
    // S5b-2a m2: a mark that cannot be read counts as a limit (refuse, with words), never as "not limited"
    const untilMs = typeof until === 'string' ? Date.parse(until) : Number.NaN;
    if (!Number.isFinite(untilMs)) return no('limited', `${family} has a limit mark that cannot be read (${plain(JSON.stringify(until) ?? '').slice(0, 40)}), so it counts as at its limit`);
    if (untilMs > nowMs) return no('limited', `${family} is at its limit until ${until}`);
  }
  const offered = Array.isArray(probe?.offered) ? probe.offered : null;
  if (offered === null) return no('no_probe', `${family} gave no model list (see scarloop agents probe ${family})`);
  const at = Date.parse(probe.at ?? '');
  if (!Number.isFinite(at) || nowMs - at > maxProbeAgeMs) return no('stale_probe', `${family}'s model list is too old to trust (see scarloop agents probe ${family})`);
  // S5b-2a m1: a probe dated in the future is not fresh (a little clock skew is allowed)
  if (at > nowMs + PROBE_SKEW_MS) return no('stale_probe', `${family}'s model list is dated in the future, so it cannot be trusted (see scarloop agents probe ${family})`);
  if (offered.length === 0 || !offered.includes(model)) {
    return offered.length === 0
      ? no('empty_probe', `${family} offers no models (see scarloop agents probe ${family})`)
      : no('not_offered', `${family} does not offer ${model} (it offers: ${offered.slice(0, 12).join(', ')}${offered.length > 12 ? ', …' : ''})`);
  }
  const cap = memberCapability(m);
  if (!cap.allowed) return no(cap.reason, cap.text);
  return { ok: true, capability: cap };
}

const SIZE_RANK = Object.freeze({ large: 3, medium: 2, small: 1 });
/** DESIGN: the stronger model class first: opus > sonnet > every other model. */
export function strengthOf(model) {
  const parts = String(model ?? '').toLowerCase().split(/[^a-z0-9]+/);
  if (parts.includes('opus')) return 3;
  if (parts.includes('sonnet')) return 2;
  return 1;
}

/**
 * team_member_assign@1: the edit pieces to the edit members, larger pieces first (a null size counts as medium, as
 * the router reads it) to the stronger model class (opus > sonnet > others; ties by the order the person named them),
 * round-robin. The choice is the named {family, model} itself: the router's chooseModel is never asked (it would turn
 * claude:opus on a medium piece into sonnet). Every member must get a piece: one that does not stops the team, named.
 * Returns {ok: true, assigned: Map pieceId -> {family, model, member}, piecesOf: Map memberIndex -> [pieceIds]}, or
 * {ok: false, text, assigned, piecesOf}.
 */
export function assignMembers(pieces, members) {
  const list = Array.isArray(pieces) ? pieces : [];
  const all = Array.isArray(members) ? members : [];
  const assigned = new Map();
  const piecesOf = new Map(all.map((m) => [m.index, []]));
  const edit = all.filter((m) => m.role === 'edit');
  if (edit.length === 0) return { ok: false, text: NO_EDIT_MEMBER_TEXT, assigned, piecesOf };
  const byStrength = [...edit].sort((a, b) => strengthOf(b.model) - strengthOf(a.model) || a.index - b.index);
  const order = list.map((p, i) => ({ p, i })).sort((a, b) => (SIZE_RANK[b.p.size ?? 'medium'] ?? 2) - (SIZE_RANK[a.p.size ?? 'medium'] ?? 2) || a.i - b.i);
  order.forEach(({ p }, k) => {
    const m = byStrength[k % byStrength.length];
    assigned.set(p.id, { family: m.family, model: m.model, member: m.index });
    piecesOf.get(m.index).push(p.id);
  });
  for (const m of all) {
    // A review member's piece is appended after checkPlan (team-review.mjs appendReviewPieces), so it needs no edit
    // piece
    if (m.role === 'review' || piecesOf.get(m.index).length > 0) continue;
    return { ok: false, text: `${memberName(m)} got no piece: the plan has ${list.length} ${list.length === 1 ? 'piece' : 'pieces'} for ${edit.length} edit members`, assigned, piecesOf };
  }
  return { ok: true, assigned, piecesOf };
}

/**
 * The retry under --members: only another NAMED EDIT member, compared by {family, model}, in the assignment's order
 * (stronger first); none left is null, and the row says NO_NAMED_RETRY_TEXT. Never the router's pick: the router's
 * default list would turn a failed Claude edit piece into an agy edit. Every member passed checkNamedMember before
 * anything ran. Returns (piece, {excludePairs}) -> {family, model, member} | null.
 */
export function namedRepick(members) {
  const edit = (Array.isArray(members) ? members : []).filter((m) => m.role === 'edit')
    .sort((a, b) => strengthOf(b.model) - strengthOf(a.model) || a.index - b.index);
  return (_piece, { excludePairs = [] } = {}) => {
    const m = edit.find((x) => !excludePairs.some((p) => samePair(p, x)));
    return m ? { family: m.family, model: m.model, member: m.index } : null;
  };
}
