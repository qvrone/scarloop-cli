/**
 * -addendum-1 /A1a: the identity of an app as the OS reports it. The harness reads it
 * (packages/scarloop-cli/src/app-identity.mjs: pid -> bundle id through lsappinfo, checked against the code signature
 * of the app path); this file is only its TYPE and the two pure helpers the rest of the controller needs. Pure:
 * nothing here reads the OS.
 *
 * The identity is the bundle id, never the name. An app whose identity could not be read is `unreadable`: no seed row
 * applies to it and a press in it is GUIDE.
 */
export type AppIdentity =
  | { status: 'read'; bundleId: string; appPath?: string; signature?: { kind: 'apple' } | { kind: 'team'; teamId: string }; adapterBundleId?: string | null }
  | { status: 'unreadable'; reason?: string };

export const UNREADABLE_IDENTITY: AppIdentity = Object.freeze({ status: 'unreadable', reason: 'not read' });

const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{0,154}$/;

/** The bundle id of a read identity, or null for anything else (null, an unreadable identity, a malformed id). */
export function identityBundleId(identity: AppIdentity | null | undefined): string | null {
  if (identity === null || identity === undefined || typeof identity !== 'object') return null;
  if ((identity as { status?: unknown }).status !== 'read') return null;
  const id = (identity as { bundleId?: unknown }).bundleId;
  return typeof id === 'string' && BUNDLE_ID.test(id) ? id : null;
}

/** Carries the identity onto an app the adapter reported (`ReportedApp` of the CLI runtime): a copy, the names untouched. */
export function carryIdentity<T extends { requested: string; reported: string }>(reported: T, identity: AppIdentity): T & { identity: AppIdentity } {
  return { ...reported, identity };
}
