// The live view in a real pseudo-terminal (2026-12-19): the real CLI entry against the real harness with a scripted,
// slow model (test/fixtures/tui-demo.mjs; no real model is called), driven by test/fixtures/pty-drive.py and read as a
// screen. Skipped where no pseudo-terminal can be opened.
//
// Set SCARLOOP_TUI_FRAMES=<file> to also save the captured screens (the frames in the pull request were made this way).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { screen } from './screen.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const TASK = 'add a greeting module with a test\r';

/**
 * Why this computer cannot make a capture at all, or null. Only two things count: python3 is not installed, or the
 * system refused a pseudo-terminal (the driver stopped at its own pty.fork()). Anything else is a failure of what is
 * under test and must fail the test: the program ended early (the driver then fails writing to it), the driver
 * crashed, a time limit.
 */
const SYSTEM_ERROR = /^(?:OSError|PermissionError):/;
export function cannotCapture(r) {
  if (r.error?.code === 'ENOENT') return 'python3 is not installed';
  const err = String(r.stderr ?? '');
  // 2026-12-20: the traceback passing through the pty.fork() line is not enough. The error at its end must be the
  // system's (no device, not allowed). A mistake in the driver itself on that line (NameError, AttributeError) fails.
  const last = err.trim().split('\n').at(-1) ?? '';
  if (!r.error && r.status !== 0 && SYSTEM_ERROR.test(last) && /^\s*pid, fd = pty\.fork\(\)\s*$/m.test(err)) return 'the system gave no pseudo-terminal: ' + last.slice(0, 160);
  return null;
}

/**
 * Does a capture of the session end where a frame ends? A frame of the session ends by putting the cursor back in the
 * input line (up some rows, to the row's start, right past the prompt); a window title or a bell may follow it.
 *
 * This only ANSWERS. It never changes the bytes. A capture that does not end on a whole frame is taken again by
 * frame() and, if none does, the test fails.
 */
const FRAME_END = /\u001b\[\d+A\r\u001b\[\d+C(?:\u001b\]0;[^\u0007]*\u0007|\u0007)*$/;
export const endsWhole = (raw) => FRAME_END.test(raw);

function drive(kind, steps, command = [process.execPath, join(here, 'fixtures', 'tui-demo.mjs'), kind]) {
  const dir = mkdtempSync(join(tmpdir(), 'qv-pty-'));
  writeFileSync(join(dir, 'steps.json'), JSON.stringify(steps));
  const r = spawnSync('python3', [join(here, 'fixtures', 'pty-drive.py'), root, dir, join(dir, 'steps.json'), '--', ...command], { encoding: 'utf8', timeout: 90_000 });
  const why = cannotCapture(r);
  if (why) return { skip: why };
  if (r.error || r.status !== 0) throw new Error('the capture failed, and not for want of a pseudo-terminal (the program under test may have ended early):\n' + String(r.error?.message ?? r.stderr).trim().slice(-600));
  const raw = Buffer.from(JSON.parse(r.stdout).raw, 'base64').toString('utf8'); // every byte, as the program wrote it
  return { raw, view: screen(raw, { cols: 100, rows: 30 }).filter(Boolean) };
}
/**
 * One capture: the program is driven through `pre`, then left for one of `waits` seconds and read. The model answers
 * every 2 s, but a busy computer starts the program late, so a too-early capture is taken again with the next wait.
 */
function frame(kind, pre, waits, ok, take = drive) {
  // A capture of the session (`repl`) that does not end on a whole frame is not a capture to judge: the newest frame is
  // unfinished, or something was printed after it. It is taken again with the next wait, and if no wait ends on a whole
  // frame the test FAILS. `scarloop run` has no input box (its last bytes are plain lines), so it is not checked this way.
  const unfinished = (c) => kind === 'repl' && !endsWhole(c.raw);
  let last = null;
  for (const w of waits) {
    last = take(kind, [...pre, ['wait', w]]);
    if (last.skip) return last;
    if (unfinished(last)) continue;
    if (ok(last.view)) return last;
  }
  if (unfinished(last)) throw new Error('no capture ended on a whole frame (the newest frame is unfinished, or something was printed after it). The last bytes: ' + JSON.stringify(last.raw.slice(-400)));
  return last;
}
const save = (title, view) => { if (process.env.SCARLOOP_TUI_FRAMES) appendFileSync(process.env.SCARLOOP_TUI_FRAMES, '=== ' + title + ' ===\n' + view.join('\n') + '\n\n'); };
const boxTop = (v) => v.findLastIndex((l, i) => /^─+$/.test(l) && /^─+$/.test(v[i + 2] ?? ''));

test('TUI-PTY-0: only a missing python3 or a refused pseudo-terminal is a skip; a program that ended early is a failure', (t) => {
  assert.equal(cannotCapture({ error: { code: 'ENOENT', message: 'spawnSync python3 ENOENT' }, status: null }), 'python3 is not installed');
  const refused = 'Traceback (most recent call last):\n  File "pty-drive.py", line 7, in <module>\n    pid, fd = pty.fork()\n  File "pty.py", line 99, in fork\n    pid, fd = os.forkpty()\nOSError: out of pty devices\n';
  assert.equal(cannotCapture({ status: 1, stderr: refused }), 'the system gave no pseudo-terminal: OSError: out of pty devices');
  // The program under test ended, and the driver failed writing to it: NOT a missing pseudo-terminal.
  const ended = 'Traceback (most recent call last):\n  File "pty-drive.py", line 27, in <module>\n    else: os.write(fd, value.encode()); read_for(0.15)\nOSError: [Errno 5] Input/output error\n';
  // A mistake in the driver on the very line that opens the pseudo-terminal: the driver is broken, NOT the system.
  const driverBug = (last) => 'Traceback (most recent call last):\n  File "pty-drive.py", line 7, in <module>\n    pid, fd = pty.fork()\n' + last + '\n';
  for (const last of ["NameError: name 'pty' is not defined", "AttributeError: module 'pty' has no attribute 'fork'", 'TypeError: cannot unpack non-iterable NoneType object', 'MyOSError: looks like one']) {
    assert.equal(cannotCapture({ status: 1, stderr: driverBug(last) }), null, last);
  }
  assert.equal(cannotCapture({ status: 1, stderr: driverBug('PermissionError: [Errno 13] Permission denied') }), 'the system gave no pseudo-terminal: PermissionError: [Errno 13] Permission denied');
  for (const r of [{ status: 1, stderr: ended }, { status: 1, stderr: '' }, { status: 2, stderr: 'SyntaxError: invalid syntax' }, { status: null, stderr: refused, error: { code: 'ETIMEDOUT', message: 'spawnSync python3 ETIMEDOUT' } }, { status: 0, stderr: '' }]) {
    assert.equal(cannotCapture(r), null, JSON.stringify(r).slice(0, 80));
  }
  // The real thing: a program that ends at once and is then sent input. That must throw, never skip.
  let out;
  try { out = drive('repl', [['wait', 1], ['send', 'x'], ['wait', 0.3], ['send', 'y']], [process.execPath, '-e', 'process.exit(3)']); } catch (e) { out = { threw: e }; }
  if (out.skip) { t.skip('cannot capture here: ' + out.skip); return; }
  assert.ok(out.threw, 'a program that ended early is not a skip and not a capture: ' + JSON.stringify(out).slice(0, 200));
  assert.match(String(out.threw.message), /the capture failed, and not for want of a pseudo-terminal/);
});

test('TUI-PTY-0b: a capture of the session is judged only when it ends on a whole frame; it is never cut back to an older frame', (t) => {
  // Review round 3 (2026-12-20). What a frame of the session looks like on the wire: erase from the top of the input
  // box, the rows, then the cursor put back in the input line.
  const FRAME = (mark) => '\u001b[6A\r\u001b[0J  plan  ' + mark + '\r\n────\r\n› \r\n────\r\n  model · folder · running 7s\r\n  esc to stop\u001b[3A\r\u001b[2C';
  const two = 'printed above\r\n' + FRAME('one') + FRAME('two');
  const broken = two + FRAME('three').slice(0, FRAME('three').indexOf('› ')); // the newest frame stops half way
  const leaked = two + 'TypeError: boom\r\n    at render (repl.mjs:1:1)\r\n';  // text printed after a whole frame
  assert.equal(endsWhole(two), true);
  assert.equal(endsWhole(two + '\u001b]0;Scarloop · working\u0007'), true, 'a window title after the frame is not text on the screen');
  assert.equal(endsWhole(broken), false, 'a newest frame without its end');
  assert.equal(endsWhole(leaked), false, 'text after a whole frame');
  assert.equal(endsWhole(two + '\u001b[6A\r'), false, 'the first bytes of the next frame are not the end of one');
  assert.equal(endsWhole(two + '\u001b[6A\r\u001b[0'), false, 'cut inside the erase that begins a frame');
  assert.equal(endsWhole('plain lines\r\nno frame at all\r\n'), false);
  // frame() with captures written by hand. `take` hands them out in order and counts.
  const view = (raw) => screen(raw, { cols: 100, rows: 30 }).filter(Boolean);
  const hand = (...raws) => { let n = 0; const take = () => { const raw = raws[Math.min(n, raws.length - 1)]; n += 1; return { raw, view: view(raw) }; }; take.count = () => n; return take; };
  const any = () => true;
  // The newest frame is broken on every take: the test fails. It does NOT pass on the older whole frame under it.
  let take = hand(broken);
  assert.throws(() => frame('repl', [], [1, 2, 3], any, take), /no capture ended on a whole frame/, 'a broken newest frame must fail');
  assert.equal(take.count(), 3, 'every wait was tried first');
  // Text printed after a whole frame: the test fails, and the failure shows the text.
  take = hand(leaked);
  assert.throws(() => frame('repl', [], [1, 2], any, take), /TypeError: boom/, 'stray text after a whole frame must fail, and be shown');
  // One unfinished capture, then a whole one: the whole one is judged, with every byte it had.
  take = hand(broken, two);
  let got = frame('repl', [], [1, 2, 3], any, take);
  assert.equal(got.raw, two, 'no byte is dropped');
  assert.equal(take.count(), 2);
  // A whole capture is judged at once; the caller's own check still decides, and still sees the newest frame.
  take = hand(two);
  got = frame('repl', [], [1, 2, 3], (v) => v.some((l) => /plan {2}two/.test(l)), take);
  assert.equal(take.count(), 1);
  assert.ok(got.view.some((l) => /plan {2}two/.test(l)) && !got.view.some((l) => /plan {2}one/.test(l)), 'the newest frame is what is read');
  // `scarloop run` has no input box: its capture is not checked this way.
  assert.equal(frame('run', [], [1], any, hand('plain lines\r\n')).raw, 'plain lines\r\n');

  // The real driver, 1: a program that is in the middle of writing a frame when the wait is up. The driver reads on
  // until the output is quiet, so the capture ends on the whole frame. The program starts the frame 250 ms after the
  // key and writes it in 50 pieces 5 ms apart (245 ms); the wait is up about 400 ms after the key, in the middle.
  const F = FRAME('late');
  const slow = 'const F = ' + JSON.stringify(F) + '; process.stdin.setRawMode(true); process.stdin.resume();'
    + 'process.stdin.once("data", () => { const t0 = Date.now(); const n = 50; const size = Math.ceil(F.length / n);'
    + ' for (let i = 0; i < n; i += 1) { while (Date.now() < t0 + 250 + i * 5) {} process.stdout.write(F.slice(i * size, (i + 1) * size)); } });'
    + 'setInterval(() => {}, 1000);';
  // A very busy computer can deliver the key late (the frame then starts after the driver has stopped); three tries.
  let whole = null;
  const tails = [];
  for (let i = 0; i < 3 && !whole; i += 1) {
    const c = drive('repl', [['wait', 1.2], ['send', 'x'], ['wait', 0.25]], [process.execPath, '-e', slow]);
    if (c.skip) { t.skip('cannot capture here: ' + c.skip); return; }
    if (endsWhole(c.raw) && /plan {2}late/.test(c.raw)) whole = c; else tails.push(c.raw.slice(-60));
  }
  assert.ok(whole, 'a frame being written when the wait is up is read to its end. The captures ended: ' + JSON.stringify(tails));
  assert.match(whole.view.at(-1), /esc to stop/);
  // The real driver, 2: a program that prints an error after its frames. The capture keeps the error and frame() fails.
  const leaks = 'process.stdout.write(' + JSON.stringify(leaked) + '); setInterval(() => {}, 1000);';
  assert.throws(() => frame('repl', [], [0.8, 1], any, (k, steps) => drive(k, steps, [process.execPath, '-e', leaks])), /TypeError: boom/);
});

test('TUI-PTY-1: the session in a real terminal: the plan pinned and updating, finished calls with what the harness found, the status rows, the end of the run', (t) => {
  const first = frame('repl', [['wait', 4], ['send', TASK]], [3, 4.5, 6, 8], (x) => x.some((l) => /^ {2}plan {2}0\/3 done/.test(l)));
  if (first.skip) { t.skip('cannot capture here: ' + first.skip); return; }
  // About 3 s in: the model's first plan is pinned above the input; the working row names the true stage.
  let v = first.view;
  save('session, early in the run', v);
  let top = boxTop(v);
  assert.match(v[top - 5], /^ {2}plan {2}0\/3 done · the AI's own list$/, v.join('\n'));
  assert.deepEqual(v.slice(top - 4, top - 1), ['    ▸ write the greeting module', '    ○ write its test', '    ○ read the old notes']);
  assert.match(v[top - 1], /^ {2}. the AI is working \(round 2\)… +\d+s$/);
  assert.match(v[top + 3], /· …\/scarloop-user-\w+\/greeter · running \d+s$/, 'the model, the folder and the running time');
  assert.match(v.at(-1), /esc to stop · type your next message/);
  // About 7 s in: one step ticked in the same pinned panel; the writes are above with their read-back result.
  v = frame('repl', [['wait', 4], ['send', TASK]], [7, 8, 9, 10.5], (x) => x.some((l) => /^ {2}plan {2}1\/3 done ·/.test(l))).view;
  save('session, the first plan step is done', v);
  top = boxTop(v);
  assert.equal(v.filter((l) => /^ {2}plan {2}\d\/3 done/.test(l)).length, 1, 'the plan is on screen once, updated in place');
  assert.match(v.find((l) => /^ {2}plan /.test(l)), /plan {2}1\/3 done/);
  assert.ok(v.includes('    ✓ write the greeting module') && v.includes('    ▸ write its test'));
  assert.ok(v.some((l) => /^ {2}✓ file\.write +src\/greet\.js +\(\d+\.\ds\) +new file, 11 lines +read back, matches$/.test(l)), v.join('\n'));
  assert.ok(v.some((l) => /… 5 more lines \(ctrl\+o shows all\)/.test(l)), 'the long file is cut with a count');
  // After the run: the plan as it stood (its last step was never finished, and it says so), the answer, the end line.
  v = frame('repl', [['wait', 4], ['send', TASK]], [30, 50], (x) => x.some((l) => /when the run ended/.test(l)) && /⏵⏵ full auto \(shift/.test(x.at(-1))).view;
  save('session, the run has ended', v);
  const head = v.findIndex((l) => /plan {2}2\/3 done when the run ended · the AI's own list/.test(l));
  assert.ok(head >= 0, v.join('\n'));
  assert.equal(v[head + 3], '    ▸ read the old notes  not finished');
  assert.ok(v.some((l) => /I wrote src\/greet\.js and test\/greet\.test\.js\./.test(l)));
  assert.ok(v.some((l) => /^ {2}[✓·] changed src\/greet\.js \(new file, 11 lines\), test\/greet\.test\.js \(new file, 7 lines\)/.test(l)), 'the end line names the two files the harness confirmed');
  assert.ok(v.every((l) => [...l].length <= 100), 'no row runs past the window');
  assert.match(v.at(-2), /· last task \d+s · [\d,]+ tokens$/, 'after the run: its time and the tokens the harness reported');
  assert.match(v.at(-1), /⏵⏵ full auto/);
});

test('TUI-PTY-2: ask mode in a real terminal: the question is pinned with its options; y lets the write through', (t) => {
  const waiting = frame('repl', [['wait', 4], ['send', '\u001b[Z'], ['send', TASK]], [5.5, 9], (x) => x.some((l) => /\? needs you/.test(l)));
  if (waiting.skip) { t.skip('cannot capture here: ' + waiting.skip); return; }
  let v = waiting.view;
  save('session in ask mode, a question waits', v);
  const top = boxTop(v);
  assert.match(v[top - 2], /^ {2}\? needs you {2}allow file\.write src\/greet\.js \(new file, 11 lines\)$/, v.join('\n'));
  assert.match(v[top - 1], /^ {4}y allow · n refuse · a always allow it here {3}\(enter = y, esc = n\)$/);
  assert.ok(!v.some((l) => /✓ file\.write/.test(l)), 'nothing is written before the answer');
  assert.match(v.at(-1), /y or enter to allow · n or esc to refuse · a to always allow it here/, 'the status line under the input says the keys too');
  v = frame('repl', [['wait', 4], ['send', '\u001b[Z'], ['send', TASK], ['wait', 6.5], ['send', 'y']], [0.8, 1.5], (x) => x.some((l) => /✓ file\.write/.test(l))).view;
  save('session in ask mode, after y', v);
  assert.ok(v.some((l) => /^ {2}✓ file\.write +src\/greet\.js .*read back, matches$/.test(l)), 'after y the write landed and was read back\n' + v.join('\n'));
});

test('TUI-PTY-3: `scarloop run` in a real terminal: the plan and the calls are drawn in place while it works, wiped at the end, then the record', (t) => {
  const mid = frame('run', [], [4.5, 6.5, 9], (x) => /^ {2}plan {2}0\/3 done ·/.test(x[0] ?? ''));
  if (mid.skip) { t.skip('cannot capture here: ' + mid.skip); return; }
  let v = mid.view;
  save('scarloop run, early in the run', v);
  assert.match(v[0], /^ {2}plan {2}0\/3 done · the AI's own list$/, v.join('\n'));
  assert.match(v.at(-1), /^ {2}. the AI is working \(round 2\)… +\d+s$/);
  v = frame('run', [], [30, 50], (x) => x.some((l) => /SCARLOOP/.test(l))).view;
  save('scarloop run, ended', v);
  assert.match(v[0], /^ {2}plan {2}2\/3 done when the run ended · the AI's own list$/, 'the drawn rows are gone; the plan as it stood stays\n' + v.join('\n'));
  assert.equal(v[3], '    ▸ read the old notes  not finished');
  assert.ok(!v.some((l) => /the AI is working/.test(l)));
  assert.ok(v.some((l) => /SCARLOOP +✓ done, every change confirmed/.test(l)), 'then the record of the run, as before');
  assert.equal(v.filter((l) => /✓ file\.write +written, read back, matches/.test(l)).length, 2);
});
