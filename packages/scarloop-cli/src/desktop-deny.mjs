// The hard deny-list for desktop control, and the consent words.
//
// Matched on the whole app name, case-insensitive, with a trailing `.app` ignored. Only these names (plus the recorded
// host app) are covered: a renamed or versioned app that is not on the list is not covered, and nothing here claims
// more. There is no bundle-id match (the agent-desktop snapshot carries no bundle id; design 2.6).
//
// CONSENT_NAMES: short consent words the library's person-only detector does not catch (its recorded holes). An element
// whose name holds one as a whole word is refused (`desktop allow` with no override flag, and the act wrapper before any
// card). Whole words only: `I Agree` and `Continue reading` match; `Accepted`, `Okayama` and `Yesterday` do not.
//
// isRiskyName: the library's NEVER_ALONE words (`isNeverAloneName`). The library is only reachable from the CLI through
// dist/runtime.mjs (the bundle), so this module takes the library function as a parameter and stays a plain module with
// no bundle import; the harness wiring passes `runtime.isNeverAloneName` (U3c).

export const DENIED_SETTINGS_APPS = Object.freeze([
  'System Settings',
  'System Preferences',
  'Passwords',
  'Keychain Access',
  'Activity Monitor',
  'Script Editor',
  'Automator',
]);

export const DENIED_TERMINAL_APPS = Object.freeze([
  'Terminal',
  'iTerm',
  'iTerm2',
  'Warp',
  'Ghostty',
  'kitty',
  'Alacritty',
  'WezTerm',
  'Hyper',
  'Tabby',
  'Visual Studio Code',
  'Code',
  'Cursor',
  'Windsurf',
  'Zed',
  'Xcode',
  'IntelliJ IDEA',
  'PyCharm',
  'WebStorm',
  'GoLand',
  'CLion',
  'RubyMine',
  'PhpStorm',
  'Rider',
  'DataGrip',
  'Android Studio',
  'Claude',
]);

export const DENIED_BROWSER_APPS = Object.freeze([
  'Google Chrome',
  'Safari',
  'Firefox',
  'Arc',
  'Microsoft Edge',
  'Brave Browser',
  'Chromium',
  'Opera',
  'Vivaldi',
]);

export const DENIED_PASSWORD_MANAGER_APPS = Object.freeze([
  '1Password',
  '1Password 7',
  'Bitwarden',
  'Dashlane',
  'LastPass',
  'KeePassXC',
  'Enpass',
]);

export const DENIED_DISK_APPS = Object.freeze([
  'Disk Utility',
]);

export const DENIED_REMOTE_APPS = Object.freeze([
  'Screen Sharing',
  'Remote Desktop',
  'Microsoft Remote Desktop',
  'TeamViewer',
  'AnyDesk',
  'Splashtop',
  'Jump Desktop',
  'Chrome Remote Desktop',
  'VNC Viewer',
]);

export const DENIED_APPS = Object.freeze([
  ...DENIED_SETTINGS_APPS,
  ...DENIED_TERMINAL_APPS,
  ...DENIED_BROWSER_APPS,
  ...DENIED_PASSWORD_MANAGER_APPS,
  ...DENIED_DISK_APPS,
  ...DENIED_REMOTE_APPS,
]);

/** The comparable form of an app name: NFC, trimmed, trailing `.app` removed, lower case. Not a string: null. */
export function normalizeAppName(name) {
  if (typeof name !== 'string') return null;
  let s = name.normalize('NFC').trim();
  if (/\.app$/i.test(s)) s = s.slice(0, -4).trim();
  return s.toLowerCase();
}

const DENIED_SET = new Set(DENIED_APPS.map(normalizeAppName));

/**
 * True when the app may never be read or pressed: on the list, or the recorded host app (`hostApp`, the app the CLI
 * was started from; null means only the list applies). Whole-name match. A name that is not a usable string is denied
 * (fail closed).
 */
export function isDeniedApp(name, hostApp = null) {
  const n = normalizeAppName(name);
  if (n === null || n === '') return true;
  if (DENIED_SET.has(n)) return true;
  const host = normalizeAppName(hostApp);
  return host !== null && host !== '' && host === n;
}

export const CONSENT_NAMES = Object.freeze([
  'accept',
  'agree',
  'continue',
  'ok',
  'okay',
  'yes',
  'proceed',
  'authorize',
  'consent',
  'allow access',
]);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A word boundary that knows letters beyond ASCII: no letter, digit or underscore on either side.
const CONSENT_RES = CONSENT_NAMES.map((w) => new RegExp(`(?<![\\p{L}\\p{N}_])${w.split(' ').map(escapeRe).join('\\s+')}(?![\\p{L}\\p{N}_])`, 'iu'));

/** True when the element name holds a consent word or phrase as a whole word (case-insensitive). */
export function isConsentName(name) {
  if (typeof name !== 'string') return false;
  const s = name.normalize('NFC');
  return CONSENT_RES.some((re) => re.test(s));
}

/**
 * True when the name holds one of the library's NEVER_ALONE words. `isNeverAlone` is the library's
 * `isNeverAloneName`, passed in by the caller (it lives in dist/runtime.mjs). Missing: throws, so a caller that forgot
 * the wiring cannot treat every name as safe.
 */
export function isRiskyName(name, isNeverAlone) {
  if (typeof isNeverAlone !== 'function') throw new Error('RISKY_NAME_CHECK_MISSING: isRiskyName needs the library isNeverAloneName');
  return Boolean(isNeverAlone(String(name)));
}
