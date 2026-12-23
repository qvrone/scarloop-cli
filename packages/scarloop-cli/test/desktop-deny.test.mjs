// The hard deny-list and the consent words. The test holds its OWN copy of both lists, so deleting an entry from
// src/desktop-deny.mjs goes red (I9).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONSENT_NAMES, DENIED_APPS, isConsentName, isDeniedApp, isRiskyName, normalizeAppName,
} from '../src/desktop-deny.mjs';

// The design's list (2.6), copied by hand. Do not import it.
const OWN_DENIED = [
  // Settings and credentials
  'System Settings', 'System Preferences', 'Passwords', 'Keychain Access', 'Activity Monitor', 'Script Editor', 'Automator',
  // Terminals and editors with a terminal
  'Terminal', 'iTerm', 'iTerm2', 'Warp', 'Ghostty', 'kitty', 'Alacritty', 'WezTerm', 'Hyper', 'Tabby',
  'Visual Studio Code', 'Code', 'Cursor', 'Windsurf', 'Zed', 'Xcode', 'IntelliJ IDEA', 'PyCharm', 'WebStorm', 'GoLand',
  'CLion', 'RubyMine', 'PhpStorm', 'Rider', 'DataGrip', 'Android Studio', 'Claude',
  // Browsers
  'Google Chrome', 'Safari', 'Firefox', 'Arc', 'Microsoft Edge', 'Brave Browser', 'Chromium', 'Opera', 'Vivaldi',
  // Password and credential managers (R6-M2)
  '1Password', '1Password 7', 'Bitwarden', 'Dashlane', 'LastPass', 'KeePassXC', 'Enpass',
  // Disk tools
  'Disk Utility',
  // Remote control and screen sharing
  'Screen Sharing', 'Remote Desktop', 'Microsoft Remote Desktop', 'TeamViewer', 'AnyDesk', 'Splashtop', 'Jump Desktop',
  'Chrome Remote Desktop', 'VNC Viewer',
];

const OWN_CONSENT = ['accept', 'agree', 'continue', 'ok', 'okay', 'yes', 'proceed', 'authorize', 'consent', 'allow access'];

for (const app of OWN_DENIED) {
  test(`I9: "${app}" is denied (exact, any case, with .app)`, () => {
    assert.equal(isDeniedApp(app), true, app);
    assert.equal(isDeniedApp(app.toUpperCase()), true, app.toUpperCase());
    assert.equal(isDeniedApp(app.toLowerCase()), true, app.toLowerCase());
    assert.equal(isDeniedApp(app + '.app'), true, app + '.app');
    assert.equal(isDeniedApp(`  ${app}.APP `), true, 'trimmed, .APP');
  });
}

test('I9: the source list holds nothing the test copy does not (an addition updates this copy)', () => {
  const own = new Set(OWN_DENIED.map(normalizeAppName));
  for (const app of DENIED_APPS) assert.ok(own.has(normalizeAppName(app)), `${app} is in the source but not in the test copy`);
  assert.equal(DENIED_APPS.length, OWN_DENIED.length);
});

test('I9: a name outside the list is not refused by the list; matching is by whole name', () => {
  for (const app of ['Calculator', 'Notes', 'TextEdit', 'Mail', 'Terminal Pro', 'My Terminal', 'Codex', 'Safari Technology Preview', 'Arcade', 'Coder', 'Zedd']) {
    assert.equal(isDeniedApp(app), false, app);
  }
});

test('I9: a name that is not a usable string is denied (fail closed)', () => {
  for (const bad of [undefined, null, '', '   ', '.app', 42, {}]) assert.equal(isDeniedApp(bad), true, String(bad));
});

test('I9b: the recorded host app is denied; null host means only the list applies', () => {
  assert.equal(isDeniedApp('Notes', 'Notes'), true);
  assert.equal(isDeniedApp('notes.app', 'Notes'), true);
  assert.equal(isDeniedApp('Notes', 'Notes.app'), true);
  assert.equal(isDeniedApp('Notes', null), false);
  assert.equal(isDeniedApp('Calculator', 'Notes'), false);
  assert.equal(isDeniedApp('Terminal', null), true, 'the list still applies with no host');
});

for (const word of OWN_CONSENT) {
  test(`I2f/I39b: consent word "${word}" is refused in any case`, () => {
    assert.equal(isConsentName(word), true);
    assert.equal(isConsentName(word.toUpperCase()), true);
    assert.equal(isConsentName(word[0].toUpperCase() + word.slice(1)), true);
    assert.equal(isConsentName(`Click to ${word} now`), true, 'as a whole word inside a phrase');
  });
}

test('I2f: the source consent list equals the test copy', () => {
  assert.deepEqual([...CONSENT_NAMES].sort(), [...OWN_CONSENT].sort());
});

test('I2f: consent phrases match as whole words', () => {
  for (const name of ['Accept', 'Continue', 'OK', 'Agree', 'Yes', 'Proceed', 'I Agree', 'i agree', 'Continue reading', 'Allow Access', 'allow  access', 'OK, got it', 'Yes!']) {
    assert.equal(isConsentName(name), true, name);
  }
});

test('I2f: words that only contain a consent word are not refused', () => {
  for (const name of ['Accepted', 'Okayama', 'Yesterday', 'Continued', 'Agreement', 'Book', 'Token', 'Allow', 'Access', 'Save', 'Delete', 'Unconsented', 'Proceeds']) {
    assert.equal(isConsentName(name), false, name);
  }
  for (const bad of [undefined, null, 7]) assert.equal(isConsentName(bad), false);
});

test('isRiskyName goes through the library function it is given, and refuses to run without it', () => {
  const seen = [];
  const fake = (name) => { seen.push(name); return /\bsend\b/i.test(name); };
  assert.equal(isRiskyName('Send', fake), true);
  assert.equal(isRiskyName('Sender', fake), false);
  assert.deepEqual(seen, ['Send', 'Sender']);
  assert.throws(() => isRiskyName('Send'), /RISKY_NAME_CHECK_MISSING/);
  assert.throws(() => isRiskyName('Send', null), /RISKY_NAME_CHECK_MISSING/);
});
