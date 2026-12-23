// The host-app walk with an injected `ps`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_HOST_WALK, findHostApp, outermostBundle } from '../src/desktop-host.mjs';
import { isDeniedApp } from '../src/desktop-deny.mjs';

/** An injected ps over a table pid -> [ppid, command]; counts calls; an unknown pid throws like a failed ps. */
function fakePs(table) {
  const calls = [];
  const ps = (pid) => {
    calls.push(pid);
    const row = table[pid];
    if (!row) throw new Error(`ps: no process ${pid}`);
    return `  ${row[0]} ${row[1]}\n`;
  };
  return { ps, calls };
}

const VSCODE_HELPER = '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin) --type=utility';

test('I35: a chain through a process whose command holds .app/Contents/ records that bundle name', () => {
  const { ps } = fakePs({
    500: [400, 'node /usr/local/bin/scarloop desktop enable'],
    400: [300, '-zsh'],
    300: [1, '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal'],
    1: [0, '/sbin/launchd'],
  });
  assert.equal(findHostApp({ pid: 500, ps }), 'Terminal');
});

test('I35 nested bundle (R5-m4): the outermost bundle is recorded, not the helper', () => {
  const { ps } = fakePs({
    700: [600, 'node scarloop desktop watch'],
    600: [550, '/bin/zsh -il'],
    550: [100, VSCODE_HELPER],
    100: [1, '/Applications/Visual Studio Code.app/Contents/MacOS/Electron'],
  });
  assert.equal(findHostApp({ pid: 700, ps }), 'Visual Studio Code');
  assert.equal(outermostBundle(VSCODE_HELPER), 'Visual Studio Code');
  assert.equal(outermostBundle('/Applications/iTerm.app/Contents/MacOS/iTerm2'), 'iTerm');
  assert.equal(outermostBundle('/usr/bin/login -fp me'), null);
});

test('I35: no such ancestor records null', () => {
  const { ps } = fakePs({
    500: [400, 'node scarloop desktop enable'],
    400: [1, 'sshd: me@ttys001'],
    1: [0, '/sbin/launchd'],
  });
  assert.equal(findHostApp({ pid: 500, ps }), null);
});

test('I35: a pid cycle ends with null in at most 32 steps', () => {
  const { ps, calls } = fakePs({ 10: [11, 'a'], 11: [12, 'b'], 12: [10, 'c'] });
  assert.equal(findHostApp({ pid: 10, ps }), null);
  assert.ok(calls.length <= MAX_HOST_WALK);
  assert.deepEqual(calls, [10, 11, 12]);
  const self = fakePs({ 5: [5, 'self parent'] });
  assert.equal(findHostApp({ pid: 5, ps: self.ps }), null);
  assert.equal(self.calls.length, 1);
});

test('I35: a long chain with no bundle stops at 32 steps with null', () => {
  const table = {};
  for (let pid = 1000; pid < 1100; pid += 1) table[pid] = [pid + 1, 'sh'];
  table[1050] = [1051, '/Applications/Far.app/Contents/MacOS/Far']; // beyond step 32
  const { ps, calls } = fakePs(table);
  assert.equal(MAX_HOST_WALK, 32);
  assert.equal(findHostApp({ pid: 1000, ps }), null);
  assert.equal(calls.length, MAX_HOST_WALK);
});

test('I35: a failing or unreadable ps ends the walk with null', () => {
  const failing = fakePs({ 500: [400, 'node scarloop'] }); // 400 is unknown: ps throws
  assert.equal(findHostApp({ pid: 500, ps: failing.ps }), null);
  assert.equal(findHostApp({ pid: 500, ps: () => '' }), null);
  assert.equal(findHostApp({ pid: 500, ps: () => 'garbage without a pid' }), null);
});

test('I35 + I9b: the recorded host name is denied by the deny-list check', () => {
  const { ps } = fakePs({ 9: [8, 'node scarloop'], 8: [1, '/Applications/Notes.app/Contents/MacOS/Notes'] });
  const host = findHostApp({ pid: 9, ps });
  assert.equal(host, 'Notes');
  assert.equal(isDeniedApp('Notes', host), true);
  assert.equal(isDeniedApp('Notes', null), false);
});
