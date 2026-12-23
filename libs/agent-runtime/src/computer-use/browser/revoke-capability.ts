/**
 * CU-4b — the capability that authorises ONE policy revoke's clicks.
 *
 * The person's revoke policy is the approval. What turns it into a click is a
 * `browser_revocations` row the service opened for one target: one verb, one
 * host, one key label, a click budget and a 60 s expiry. The runner resolves a
 * `revoke:<id>` token to that row (and spends a click) before the page; the
 * gate then checks the element against it with `revokeClickProblem`. A token
 * is never enough on its own, unlike a person's approval.
 *
 * Pure: no I/O.
 */
import { CONFIRM_CONTROL_NAMES, DELETE_KEY_CONTROL_NAMES, SIGN_OUT_CONTROL_NAMES } from './revoke-route.js';

export const REVOKE_TOKEN_PREFIX = 'revoke:';
export const REVOKE_CAPABILITY_TTL_MS = 60_000;
export type RevokeVerb = 'sign_out' | 'delete_key';
/** Clicks one capability may spend: sign-out is one press; a key is its row's delete and the dialog's confirm. */
export const REVOKE_CLICK_BUDGET: Readonly<Record<RevokeVerb, number>> = Object.freeze({ sign_out: 1, delete_key: 2 });

/** What the gate is given, read from the claimed row by the runner. Never supplied by a caller. */
export interface RevokeClickCapability {
  id: string;
  verb: RevokeVerb;
  host: string;
  keyLabel: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function revokeTokenOf(capabilityId: string): string {
  return `${REVOKE_TOKEN_PREFIX}${capabilityId}`;
}

/** The capability id a token names, or null for anything that is not exactly `revoke:<uuid>`. */
export function revocationIdOf(token: unknown): string | null {
  if (typeof token !== 'string' || !token.startsWith(REVOKE_TOKEN_PREFIX)) return null;
  const id = token.slice(REVOKE_TOKEN_PREFIX.length);
  return UUID.test(id) ? id : null;
}

/** `role "name"` → name, as `snapshot.ts` renders a path segment. */
function segmentName(segment: string): string | null {
  const m = /^[a-z]+ "(.*)"$/.exec(segment);
  return m ? m[1]! : null;
}

const CLICK_ROLES = new Set(['button', 'link']);

/**
 * Why this click is NOT covered by the capability, or null when it is.
 * Row scoping is exact: the delete control must sit inside a container named
 * exactly the key's label, and the confirm inside a dialog that names it as a
 * whole word. `scarloop-a1b2` never matches `scarloop-a1b2x`.
 */
export function revokeClickProblem(
  cap: RevokeClickCapability,
  token: string | undefined,
  click: { verb: string; role: string; name: string | null; path: readonly string[] },
): string | null {
  if (token !== revokeTokenOf(cap.id)) return 'the token does not name this capability';
  if (click.verb !== 'click') return `a revoke capability covers clicks only, not ${click.verb}`;
  if (!CLICK_ROLES.has(click.role)) return `a revoke capability covers buttons and links only, not ${click.role}`;
  const name = click.name ?? '';
  if (cap.verb === 'sign_out') {
    return (SIGN_OUT_CONTROL_NAMES as readonly string[]).includes(name) ? null : `"${name}" is not a sign-out control`;
  }
  const label = cap.keyLabel;
  if (!label) return 'a key capability without a label covers nothing';
  if ((DELETE_KEY_CONTROL_NAMES as readonly string[]).includes(name)) {
    return click.path.some((s) => segmentName(s) === label) ? null : `"${name}" is not inside the row named ${label}`;
  }
  if ((CONFIRM_CONTROL_NAMES as readonly string[]).includes(name)) {
    const inDialog = click.path.some((s) => (s.startsWith('dialog "') || s.startsWith('alertdialog "'))
      && (segmentName(s) ?? '').split(/\s+/).includes(label));
    return inDialog ? null : `"${name}" is not inside a dialog that names ${label}`;
  }
  return `"${name}" is not a delete or confirm control`;
}
