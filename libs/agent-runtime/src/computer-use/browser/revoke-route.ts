/**
 * CU-4b — the generic computer-use revoke routes: sign the person out of a site, and delete a key on its key page, by
 * driving the server browser's page. Each route is an ACTION (a click) followed by a PROBE (a fresh page read). The
 * route's answer comes only from that probe, never from whether a click was pressed.
 *
 * Pure: no I/O of its own. The page is a port (`RevokePage`), so the same
 * logic runs over the runner's page or a fake. No credential value crosses it:
 * a route takes a URL and a label, never a secret.
 */

export const SIGN_OUT_CONTROL_NAMES = ['Sign out', 'Sign Out', 'Log out', 'Log Out', 'Logout'] as const;
export const DELETE_KEY_CONTROL_NAMES = ['Delete', 'Revoke', 'Remove'] as const;
// Never a row-level name: a confirm press is unscoped, so 'Delete' or 'Revoke' here could click another key's row.
export const CONFIRM_CONTROL_NAMES = ['Confirm', 'Yes, delete', 'Yes, revoke', 'Yes, remove'] as const;

export const KEY_LABEL_MAX = 200;

export interface RevokePage {
  /** Loads the URL and waits for the page to settle (the implementation owns its timeouts). */
  goto(url: string): Promise<void>;
  /** Clicks the first visible control with this accessible name, inside the row or section that contains `within` when given. False when none. */
  press(name: string, within?: string): Promise<boolean>;
  /** Whether a visible control with this accessible name is on the page now. */
  hasControl(name: string): Promise<boolean>;
  /** The page's visible text now. */
  visibleText(): Promise<string>;
  /**
   * CU-4b attempt 3: the rows of the ONE container named `listName` — for every
   * visible control named one of `controlNames` inside it, the name of the row
   * that holds it ('' for an unnamed row), with repeats. `null` when there is
   * not exactly one such container (an error page, a sign-in page, a page
   * still loading): the listing was not read.
   */
  rows(listName: string, controlNames: readonly string[]): Promise<string[] | null>;
}

/** A route step that could not run (the page changed, or a control is missing). Carries no page content. */
export class RevokeStepError extends Error {
  readonly code = 'REVOKE_STEP_FAILED';
  constructor(readonly step: string) {
    super(`REVOKE_STEP_FAILED: ${step}`);
    this.name = 'RevokeStepError';
  }
}

async function pressFirst(page: RevokePage, names: readonly string[], within?: string): Promise<boolean> {
  for (const name of names) {
    if (await page.press(name, within)) return true;
  }
  return false;
}

async function anyControl(page: RevokePage, names: readonly string[]): Promise<boolean> {
  for (const name of names) {
    if (await page.hasControl(name)) return true;
  }
  return false;
}

/** A positive signed-out signal: the page offers a way to sign in. */
export const SIGN_IN_CONTROL_NAMES = ['Sign in', 'Sign In', 'Log in', 'Log In'] as const;

const SCARLOOP_LABEL_WORD = /^scarloop-[A-Za-z0-9-]{1,192}$/;

/** The `scarloop-` labels a page lists, as whole whitespace-separated words (never a substring). */
export function labelTokensOf(text: string): string[] {
  const out = new Set<string>();
  for (const word of text.split(/\s+/)) {
    if (SCARLOOP_LABEL_WORD.test(word)) out.add(word);
  }
  return [...out].sort();
}

/** Sign-out ACTION: load the account page and press its sign-out control. A missing control is a step failure. */
export async function signOutAction(page: RevokePage, route: { accountUrl: string }): Promise<void> {
  await page.goto(route.accountUrl);
  if (!(await pressFirst(page, SIGN_OUT_CONTROL_NAMES))) {
    throw new RevokeStepError('sign_out_control_missing');
  }
}

/**
 * Sign-out PROBE, on a fresh load: signed out only when the page offers a
 * sign-in control AND no sign-out control. A page that failed to load shows
 * neither, and counts as still signed in (BAR B10; decision A).
 */
export async function signOutProbe(page: RevokePage, route: { accountUrl: string }): Promise<{ signedIn: boolean }> {
  await page.goto(route.accountUrl);
  const signOut = await anyControl(page, SIGN_OUT_CONTROL_NAMES);
  const signIn = await anyControl(page, SIGN_IN_CONTROL_NAMES);
  return { signedIn: signOut || !signIn };
}

/** Sign-out: the action, then the probe. `signedIn` is the probe's answer only. */
export async function signOutByComputerUse(page: RevokePage, route: { accountUrl: string }): Promise<{ signedIn: boolean }> {
  await signOutAction(page, route);
  return signOutProbe(page, route);
}

function checkLabel(keyLabel: string): void {
  if (keyLabel.length === 0 || keyLabel.length > KEY_LABEL_MAX) {
    throw new RangeError(`keyLabel must be 1-${KEY_LABEL_MAX} characters`);
  }
}

/** The accounts a page says it is signed in as: distinct `X` of lines exactly `Signed in as X`. */
export function accountsShown(text: string): string[] {
  const out = new Set<string>();
  for (const line of text.split('\n')) {
    const m = /^Signed in as (\S{1,200})$/.exec(line.trim());
    if (m) out.add(m[1]!);
  }
  return [...out];
}

/**
 * A key route. `listName` is the accessible name of the container that lists
 * the keys; `account` is the account the key was revealed in. Both are needed
 * to tell a fully loaded listing of THIS account from any other page.
 */
export interface KeyRoute { keysUrl: string; keyLabel: string; listName: string; account: string }

/** Every row of this account's listing, or null when the page is not that (CU-4b attempt 3, BAR C5, C6). */
async function listingOf(page: RevokePage, route: KeyRoute): Promise<string[] | null> {
  const rows = await page.rows(route.listName, DELETE_KEY_CONTROL_NAMES);
  if (rows === null) return null;
  const accounts = accountsShown(await page.visibleText());
  return accounts.length === 1 && accounts[0] === route.account ? rows : null;
}

/** `before` with exactly one `label` removed, or null when `label` is not in it. Multiset: repeats count. */
export function rowsAfterRemoving(before: readonly string[], label: string): string[] | null {
  const at = before.indexOf(label);
  if (at < 0) return null;
  return [...before.slice(0, at), ...before.slice(at + 1)];
}

/** Multiset equality of two row lists. */
export function sameRows(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const x = [...a].sort();
  const y = [...b].sort();
  return x.every((v, i) => v === y[i]);
}

/**
 * Key delete ACTION. Nothing is pressed unless the page is a fully loaded
 * listing of the expected account (else `listing_unknown`) holding the label
 * exactly once (twice: `label_not_unique`). Absent: `clicked:false`, never
 * read as revoked. Otherwise the row's delete control, then the confirm
 * control if the page shows one. `rowsBefore` is every row, for the diff.
 */
export async function deleteKeyAction(page: RevokePage, route: KeyRoute): Promise<{ clicked: boolean; rowsBefore: string[] }> {
  checkLabel(route.keyLabel);
  await page.goto(route.keysUrl);
  const rowsBefore = await listingOf(page, route);
  if (rowsBefore === null) throw new RevokeStepError('listing_unknown');
  const count = rowsBefore.filter((r) => r === route.keyLabel).length;
  if (count === 0) return { clicked: false, rowsBefore };
  if (count > 1) throw new RevokeStepError('label_not_unique');
  if (!(await pressFirst(page, DELETE_KEY_CONTROL_NAMES, route.keyLabel))) {
    throw new RevokeStepError('delete_control_missing');
  }
  await pressFirst(page, CONFIRM_CONTROL_NAMES);
  return { clicked: true, rowsBefore };
}

/**
 * Key delete PROBE, on a fresh load. `unknown` unless the page is a fully
 * loaded listing of the expected account: an error page, a sign-in page or
 * another account's list is never read as "gone" (VERDICT-2 finding 2).
 */
export async function deleteKeyProbe(page: RevokePage, route: KeyRoute): Promise<{ state: 'gone' | 'listed' | 'unknown'; rows: string[] }> {
  checkLabel(route.keyLabel);
  await page.goto(route.keysUrl);
  const rows = await listingOf(page, route);
  if (rows === null) return { state: 'unknown', rows: [] };
  return { state: rows.includes(route.keyLabel) ? 'listed' : 'gone', rows };
}

/** Key delete: the action, then the probe. A label absent at the start is `absent` with nothing clicked. */
export async function deleteKeyByComputerUse(page: RevokePage, route: KeyRoute): Promise<{ state: 'gone' | 'listed' | 'unknown' | 'absent' }> {
  const acted = await deleteKeyAction(page, route);
  if (!acted.clicked) return { state: 'absent' };
  return { state: (await deleteKeyProbe(page, route)).state };
}
