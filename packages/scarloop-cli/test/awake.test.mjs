// Keep the computer awake during a run; notice when it slept anyway.
import test from 'node:test';
import assert from 'node:assert/strict';
import { awakeCommand, keepAwake, sleepClock, SLEEP_GAP_MS, SLEEP_TICK_MS } from '../src/awake.mjs';

test('AW-1: the sleep clock counts a late tick as slept time, and normal ticks as nothing', () => {
  let t = 0;
  const c = sleepClock({ now: () => t, every: () => null, stopEvery: () => {} });
  t += SLEEP_TICK_MS; c.tick();
  t += SLEEP_TICK_MS + 500; c.tick();
  assert.equal(c.sleptMs(), 0, 'a slightly late tick is not sleep');
  t += SLEEP_TICK_MS + 60_000; c.tick();
  assert.equal(c.sleptMs(), 60_000);
  assert.equal(c.sleeps(), 1);
  t += SLEEP_TICK_MS + SLEEP_GAP_MS - 1; c.tick();
  assert.equal(c.sleptMs(), 60_000, 'under the gap is not sleep');
});

test('AW-2: a hold starts the keep-awake command with the cap; release stops it, twice is safe', () => {
  const started = [];
  const killed = [];
  const spawn = (bin, args) => { const p = { kill: () => killed.push(bin), unref: () => {}, on: () => {} }; started.push([bin, args]); return p; };
  const a = keepAwake({ command: awakeCommand('darwin', () => true), spawn });
  assert.equal(a.supported, true);
  const release = a.hold(90_500);
  assert.deepEqual(started, [['/usr/bin/caffeinate', ['-i', '-t', '91']]]);
  release(); release();
  assert.deepEqual(killed, ['/usr/bin/caffeinate']);
});

test('AW-3: macOS caffeinate, Linux systemd-inhibit, elsewhere nothing (a run simply proceeds)', () => {
  assert.equal(awakeCommand('darwin', () => true)(5)[0], '/usr/bin/caffeinate');
  assert.match(awakeCommand('linux', (p) => p === '/usr/bin/systemd-inhibit')(5)[1].join(' '), /--what=idle .*\/bin\/sleep 5/);
  assert.equal(awakeCommand('win32', () => true), null);
  const none = keepAwake({ command: null, spawn: () => { throw new Error('never'); } });
  assert.equal(none.supported, false);
  none.hold(1000)();
});
