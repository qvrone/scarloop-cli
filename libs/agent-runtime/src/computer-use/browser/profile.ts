/**
 * CU-4 — a browser profile as pure code.
 *
 * A profile is Playwright's `storageState` (cookies + localStorage) for one
 * workspace and one integration. It is sealed at rest by the backend with the
 * credential envelope; this file only fixes its shape, its limits, and what
 * may be kept: cookies and origins of the session's allowlisted hosts, and no
 * cookie that has already expired. No I/O.
 */
import { z } from 'zod';
import { BROWSER_RUNNER_LIMITS } from './contract.js';

export const PROFILE_LIMITS = Object.freeze({
  /** CU-0 §4 `profileMaxBytes`: the JSON of one storage state, plaintext. */
  maxStateBytes: BROWSER_RUNNER_LIMITS.profileMaxBytes,
  maxCookies: 1_000,
  /** One origin per allowlisted host at most. */
  maxOrigins: BROWSER_RUNNER_LIMITS.egressHostsPerIntegration,
  maxLocalStorageItems: 1_000,
  /** `state_export` / `state_import` round trip to the container, ms. */
  stateOpTimeoutMs: 10_000,
});

/** A connector slug, as connector ids are (`razorpay`, `google-ads`). */
export const INTEGRATION_KEY_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export function isIntegrationKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 && INTEGRATION_KEY_RE.test(value);
}

const CookieSchema = z.object({
  name: z.string().max(4_096),
  value: z.string().max(8_192),
  domain: z.string().min(1).max(253),
  path: z.string().max(1_024),
  /** Seconds since the epoch; -1 = a session cookie. */
  expires: z.number(),
  httpOnly: z.boolean(),
  secure: z.boolean(),
  sameSite: z.enum(['Strict', 'Lax', 'None']),
});

export const StorageStateSchema = z.object({
  cookies: z.array(CookieSchema).max(PROFILE_LIMITS.maxCookies),
  origins: z.array(z.object({
    origin: z.string().max(300),
    localStorage: z.array(z.object({ name: z.string(), value: z.string() })).max(PROFILE_LIMITS.maxLocalStorageItems),
  })).max(PROFILE_LIMITS.maxOrigins),
});

export type StorageState = z.infer<typeof StorageStateSchema>;
export type StorageCookie = StorageState['cookies'][number];

export class ProfileError extends Error {
  constructor(readonly code: 'PROFILE_INVALID' | 'PROFILE_TOO_LARGE', message: string) {
    super(message);
    this.name = 'ProfileError';
  }
}

export function stateBytes(state: StorageState): number {
  return Buffer.byteLength(JSON.stringify(state), 'utf8');
}

/** A storage state within limits, or `ProfileError`. The message never carries a value. */
export function parseStorageState(raw: unknown): StorageState {
  const parsed = StorageStateSchema.safeParse(raw);
  if (!parsed.success) throw new ProfileError('PROFILE_INVALID', 'the browser profile is not a storage state within limits');
  if (stateBytes(parsed.data) > PROFILE_LIMITS.maxStateBytes) {
    throw new ProfileError('PROFILE_TOO_LARGE', `the browser profile is over ${PROFILE_LIMITS.maxStateBytes} bytes`);
  }
  return parsed.data;
}

/** True when a cookie for `domain` is sent to `host` (exact, or `host` is a subdomain of it). */
function cookieReaches(domain: string, host: string): boolean {
  const d = domain.toLowerCase().replace(/^\./, '');
  if (!d.includes('.')) return false;
  return host === d || host.endsWith(`.${d}`);
}

/**
 * Only what the session's own hosts use: a cookie is kept when it would be
 * sent to an allowlisted host; an origin when it IS `https://<allowlisted host>`.
 */
export function scopeStateToAllowlist(state: StorageState, allowlist: readonly string[]): StorageState {
  const origins = new Set(allowlist.map((host) => `https://${host}`));
  return {
    cookies: state.cookies.filter((c) => allowlist.some((host) => cookieReaches(c.domain, host))),
    origins: state.origins.filter((o) => origins.has(o.origin)),
  };
}

/** Drops cookies whose expiry has passed. Session cookies (`expires` -1) are kept: the site decides those. */
export function dropExpiredCookies(state: StorageState, nowMs: number): StorageState {
  return {
    cookies: state.cookies.filter((c) => c.expires === -1 || c.expires * 1000 > nowMs),
    origins: state.origins,
  };
}

export function stateCounts(state: StorageState): { cookies: number; origins: number } {
  return { cookies: state.cookies.length, origins: state.origins.length };
}

export function isEmptyState(state: StorageState): boolean {
  return state.cookies.length === 0 && state.origins.every((o) => o.localStorage.length === 0);
}

export type ProfileLoadState = 'loaded' | 'none' | 'expired';

/** What `computer_use__open` tells the agent about the saved sign-in. Value-free. */
export function profileMessage(integration: string, state: ProfileLoadState): string {
  switch (state) {
    case 'loaded': return `The saved sign-in to ${integration} was loaded. If the site still asks for a sign-in, the person is asked to sign in again.`;
    case 'expired': return `The saved sign-in to ${integration} has expired. When the site asks, the person signs in again; the agent waits.`;
    default: return `There is no saved sign-in to ${integration}. When the site asks, the person signs in; it is saved (encrypted) for next time.`;
  }
}

/**
 * CU-4 attempt 2 (VERDICT-1 F2): what became of the sign-in when the browser
 * closed. `person_step`: the page was the person's (sign-in, code, key,
 * payment), so nothing was saved; `save_failed`: it could not be read,
 * exported, sealed or stored, and the previous saved sign-in is untouched.
 */
export type ProfileSaveOutcome = 'saved' | 'person_step' | 'save_failed';
export interface ProfileSaveReport { integration: string; outcome: ProfileSaveOutcome }

/** What `computer_use__close` tells the agent about the saved sign-in. Value-free. */
export function profileSaveMessage(integration: string, outcome: ProfileSaveOutcome): string {
  switch (outcome) {
    case 'saved': return `Your sign-in to ${integration} is saved for the next browser.`;
    case 'person_step': return `Your sign-in to ${integration} was not saved: the page was waiting for the person (a sign-in, code, key or payment step). The next browser asks them to sign in if it is needed.`;
    default: return `Your updated sign-in to ${integration} could not be saved. The browser is closed; the next browser may ask the person to sign in again.`;
  }
}
