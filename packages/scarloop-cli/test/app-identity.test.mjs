// -addendum-1 (AI17, part): the app identity read from the OS. The OS is a fake runner here: what is asserted is the
// logic (bundle id from the pid, the code signature must agree, anything unreadable is `unreadable`, no shell string).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CODESIGN, LSAPPINFO, appFromList, identityKey, identityOfApp, lsappinfoValue, parseCodesign, readAppIdentity,
} from '../src/app-identity.mjs';

const APPLE_DV = [
  'Executable=/System/Applications/Calculator.app/Contents/MacOS/Calculator',
  'Identifier=com.apple.calculator',
  'Authority=Software Signing', 'Authority=Apple Code Signing Certification Authority', 'Authority=Apple Root CA',
  'TeamIdentifier=not set',
].join('\n');
const TEAM_DV = ['Identifier=com.example.tool', 'Authority=Developer ID Application: Example (ABCDE12345)', 'TeamIdentifier=ABCDE12345'].join('\n');

/** A fake OS: `facts` says what each call answers; `calls` records every (file, args). */
function fakeOs({ bundleId = 'com.apple.calculator', appPath = '/System/Applications/Calculator.app', dv = APPLE_DV, apple = 0, strict = 0, idCode = 0, pathCode = 0, dvCode = 0 } = {}) {
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, [...args]]);
    if (file === LSAPPINFO && args[2] === 'bundleid') return { code: idCode, stdout: bundleId === null ? '' : `"CFBundleIdentifier"="${bundleId}"\n`, stderr: '' };
    if (file === LSAPPINFO && args[2] === 'bundlepath') return { code: pathCode, stdout: appPath === null ? '' : `"LSBundlePath"="${appPath}"\n`, stderr: '' };
    if (file === CODESIGN && args[0] === '-dv') return { code: dvCode, stdout: '', stderr: dv };
    if (file === CODESIGN && args.includes('-R=anchor apple')) return { code: apple, stdout: '', stderr: '' };
    if (file === CODESIGN && args[0] === '--verify') return { code: strict, stdout: '', stderr: '' };
    return { code: 1, stdout: '', stderr: 'unexpected call' };
  };
  return { execFile, calls };
}

test('A0 reads Apple\'s Calculator: the bundle id of the pid, signed by Apple, the identifier agrees', async () => {
  const os = fakeOs();
  const id = await readAppIdentity({ pid: 9638, adapterBundleId: 'com.apple.calculator', execFile: os.execFile });
  assert.deepEqual(id, { status: 'read', bundleId: 'com.apple.calculator', appPath: '/System/Applications/Calculator.app', signature: { kind: 'apple' }, adapterBundleId: 'com.apple.calculator' });
  assert.equal(identityKey(id), 'com.apple.calculator');
});

test('A0 a signature that names another identifier than the bundle id is unreadable (AI17: the check disagreeing)', async () => {
  const os = fakeOs({ dv: APPLE_DV.replace('Identifier=com.apple.calculator', 'Identifier=com.evil.calculator') });
  const id = await readAppIdentity({ pid: 4242, execFile: os.execFile });
  assert.equal(id.status, 'unreadable');
  assert.match(id.reason, /another identifier/);
  assert.equal(identityKey(id), null);
});

test('A0 a bundle id that is the real one but whose path is signed by someone else is unreadable', async () => {
  // an app that calls itself com.apple.calculator, signed by a third party under another identifier
  const os = fakeOs({ dv: TEAM_DV, apple: 3 });
  const id = await readAppIdentity({ pid: 4242, execFile: os.execFile });
  assert.equal(id.status, 'unreadable');
});

test('A0 the adapter and the OS disagreeing on the bundle id is unreadable', async () => {
  const os = fakeOs();
  const id = await readAppIdentity({ pid: 9638, adapterBundleId: 'com.other.app', execFile: os.execFile });
  assert.equal(id.status, 'unreadable');
  assert.match(id.reason, /disagree/);
});

test('A0 a third-party app needs a team identifier and a strict verify; without either it is unreadable', async () => {
  const good = await readAppIdentity({ pid: 77, execFile: fakeOs({ bundleId: 'com.example.tool', appPath: '/Applications/Tool.app', dv: TEAM_DV, apple: 3 }).execFile });
  assert.deepEqual(good.signature, { kind: 'team', teamId: 'ABCDE12345' });
  const noTeam = await readAppIdentity({ pid: 77, execFile: fakeOs({ bundleId: 'com.example.tool', appPath: '/Applications/Tool.app', dv: 'Identifier=com.example.tool\nTeamIdentifier=not set', apple: 3 }).execFile });
  assert.equal(noTeam.status, 'unreadable');
  const badVerify = await readAppIdentity({ pid: 77, execFile: fakeOs({ bundleId: 'com.example.tool', appPath: '/Applications/Tool.app', dv: TEAM_DV, apple: 3, strict: 1 }).execFile });
  assert.equal(badVerify.status, 'unreadable');
});

test('A0 every OS read that fails makes the identity unreadable', async () => {
  for (const over of [{ idCode: 1 }, { pathCode: 1 }, { dvCode: 1 }, { bundleId: null }, { appPath: null }, { bundleId: 'bad id with spaces' }, { appPath: '/not/an/app' }, { appPath: '-rf.app' }]) {
    const id = await readAppIdentity({ pid: 9638, execFile: fakeOs(over).execFile });
    assert.equal(id.status, 'unreadable', JSON.stringify(over));
  }
  for (const pid of [undefined, null, 'x', 0, 1, -5, 1.5]) {
    assert.equal((await readAppIdentity({ pid, execFile: fakeOs().execFile })).status, 'unreadable', String(pid));
  }
});

test('A0 every call is execFile of a fixed program with an argument list: no shell, no model value', async () => {
  const os = fakeOs();
  await readAppIdentity({ pid: 9638, execFile: os.execFile });
  assert.ok(os.calls.length >= 4);
  for (const [file, args] of os.calls) {
    assert.ok([LSAPPINFO, CODESIGN].includes(file), file);
    assert.ok(Array.isArray(args) && args.every((a) => typeof a === 'string'));
    assert.ok(args.every((a) => !/[;&|`$<>\n]/.test(a)), 'no shell metacharacter in ' + JSON.stringify(args));
  }
  assert.deepEqual(os.calls[0], [LSAPPINFO, ['info', '-only', 'bundleid', '9638']]);
});

test('A0 the app list: one exact name gives pid and the adapter\'s bundle id; none or two is unreadable', () => {
  const list = { ok: true, data: { apps: [{ name: 'Calculator', pid: 9638, bundle_id: 'com.apple.calculator' }, { name: 'Chromium', pid: 5 }, { name: 'Claude', pid: 658, bundle_id: 'a' }, { name: 'Claude', pid: 659 }] } };
  assert.deepEqual(appFromList(list, 'Calculator'), { pid: 9638, adapterBundleId: 'com.apple.calculator' });
  assert.deepEqual(appFromList(list, 'Chromium'), { pid: 5, adapterBundleId: null });
  assert.equal(appFromList(list, 'Claude').status, 'unreadable');
  assert.equal(appFromList(list, 'calculator').status, 'unreadable');
  assert.equal(appFromList({ ok: true, data: {} }, 'Calculator').status, 'unreadable');
  assert.equal(appFromList(null, 'Calculator').status, 'unreadable');
});

test('A0 identityOfApp ties the list to the read; a list that throws is unreadable', async () => {
  const os = fakeOs();
  const list = { data: { apps: [{ name: 'Calculator', pid: 9638, bundle_id: 'com.apple.calculator' }] } };
  assert.equal((await identityOfApp({ appName: 'Calculator', listApps: async () => list, execFile: os.execFile })).status, 'read');
  assert.equal((await identityOfApp({ appName: 'Calculator', listApps: async () => { throw new Error('x'); }, execFile: os.execFile })).status, 'unreadable');
  assert.equal((await identityOfApp({ appName: 'Missing', listApps: async () => list, execFile: os.execFile })).status, 'unreadable');
});

test('A0 parsers: lsappinfo value and the codesign fields', () => {
  assert.equal(lsappinfoValue('"CFBundleIdentifier"="com.apple.calculator"\n', 'CFBundleIdentifier'), 'com.apple.calculator');
  assert.equal(lsappinfoValue('nonsense', 'CFBundleIdentifier'), null);
  assert.deepEqual(parseCodesign(APPLE_DV), { identifier: 'com.apple.calculator', teamId: null, authorities: ['Software Signing', 'Apple Code Signing Certification Authority', 'Apple Root CA'] });
  assert.equal(parseCodesign(TEAM_DV).teamId, 'ABCDE12345');
});
