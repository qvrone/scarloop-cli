// `scarloop desktop` and the watch-window command handlers, with an injected post, IO and readLine. No harness and no
// model: nothing here can reach one (the post is a recorder, and the outside-window path is given a harnessRequest
// that records and fails the test if called). Not claimed here: the pseudo-terminal run of `enable` inside the real
// `scarloop desktop watch` (I33/I47, U7), and the route's own refusals (desktop-routes.test.mjs, U3c).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  desktopCommand, desktopDoctorLines, ENABLE_LINES, INSIDE_WATCH, parseAllow, REQUIRED_AGENT_DESKTOP, runWindowCommand, splitWords, WRITE_WORDS,
} from '../src/desktop-command.mjs';
import { main } from '../src/cli.mjs';

const EXIT = { OK: 0, USAGE: 2, NOT_RUNNING: 6, RUN_NOT_VERIFIED: 7 };
const SECRET = 'c'.repeat(64);

// A recording harness for the window: every POST is kept; the answer is 200 unless `answer` says otherwise.
function recorder(answer = () => ({ status: 200, body: { ok: true } })) {
  const posts = [];
  return { posts, post: async (path, body) => { posts.push({ path, body }); return answer(path, body); } };
}
function io() {
  const out = []; const err = [];
  return { out, err, io: { out: (s) => out.push(s), err: (s) => err.push(s) }, text: () => out.join('') + err.join('') };
}
// readLine answering from a queue; null is end of input. Records each prompt.
function lines(...answers) {
  const prompts = [];
  return { prompts, readLine: async (p) => { prompts.push(p); return answers.length ? answers.shift() : null; } };
}
const win = (line, extra = {}) => {
  const rec = extra.rec ?? recorder();
  const o = io();
  const r = lines(...(extra.answers ?? []));
  return runWindowCommand(line, { post: rec.post, io: o.io, secret: SECRET, readLine: r.readLine, hostApp: extra.hostApp ?? null, workspaceId: extra.workspaceId })
    .then((res) => ({ res, posts: rec.posts, out: o, prompts: r.prompts }));
};

// ---- outside the watch window: the writes post nothing ---------------------------------------------------------------

test('I33/2.7: each write command typed outside the watch window prints the inside-watch line, exits USAGE and calls the harness zero times', async () => {
  for (const argv of [['enable'], ['disable'], ['allow', 'Mail', '--element', 'Save'], ['allow', 'Mail', '--element', 'Send', '--allow-risky-name'], ['forget', 'Mail']]) {
    let calls = 0;
    const harnessRequest = async () => { calls += 1; return { status: 200, body: {} }; };
    const r = await desktopCommand(argv, {}, { socket: '/nonexistent.sock', harnessRequest, exit: EXIT });
    assert.equal(r.code, EXIT.USAGE, argv.join(' '));
    assert.ok(r.stderr.includes(INSIDE_WATCH), argv.join(' ') + ': ' + r.stderr);
    assert.equal(calls, 0, argv.join(' ') + ': nothing posted from outside the window');
  }
  assert.deepEqual([...WRITE_WORDS].sort(), ['allow', 'disable', 'enable', 'forget']);
});

test('the cli routes `scarloop desktop <write>` to the same refusal (no harness needed, nothing posted)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'scarloop-desktop-cmd-'));
  for (const argv of [['desktop', 'enable'], ['desktop', 'allow', 'Mail', '--element', 'Save']]) {
    const r = await main(argv, { scarloopHome: home, version: '0.0.0-test' });
    assert.equal(r.code, EXIT.USAGE, argv.join(' '));
    assert.ok(r.stderr.includes(INSIDE_WATCH), r.stderr);
  }
});

test('desktop status and rules <app> are plain GETs; an unknown sub-command is USAGE with no call', async () => {
  const seen = [];
  const harnessRequest = async (socket, method, path) => {
    seen.push([method, path]);
    if (path === '/v1/desktop/status') return { status: 200, body: { enabled: true, configSigned: true, hostApp: 'Notes', watcher: false } };
    if (path.startsWith('/v1/desktop/rules?app=')) return { status: 200, body: { allowedElementNames: ['Save: draft', 'Open'] } };
    return { status: 404, body: {} };
  };
  const ctx = { socket: '/x.sock', harnessRequest, exit: EXIT };
  const st = await desktopCommand(['status'], {}, ctx);
  assert.equal(st.code, EXIT.OK);
  assert.match(st.stdout, /desktop control: on/);
  assert.match(st.stdout, /"Notes"/);
  const ru = await desktopCommand(['rules', 'Microsoft Word'], {}, ctx);
  assert.equal(ru.code, EXIT.OK);
  assert.match(ru.stdout, /"Save: draft"/);
  assert.deepEqual(seen, [['GET', '/v1/desktop/status'], ['GET', '/v1/desktop/rules?app=Microsoft%20Word']]);
  const bad = await desktopCommand(['frobnicate'], {}, ctx);
  assert.equal(bad.code, EXIT.USAGE);
  assert.equal(seen.length, 2);
  // A refused read names the route's code; the harness not running is NOT_RUNNING.
  const refused = await desktopCommand(['rules', 'Mail'], {}, { ...ctx, harnessRequest: async () => ({ status: 409, body: { code: 'RULES_NOT_SIGNED', error: 'RULES_NOT_SIGNED: the file does not match' } }) });
  assert.equal(refused.code, EXIT.RUN_NOT_VERIFIED);
  assert.match(refused.stderr, /RULES_NOT_SIGNED/);
  const down = await desktopCommand(['status'], {}, { ...ctx, harnessRequest: async () => ({ status: 0, body: {} }) });
  assert.equal(down.code, EXIT.NOT_RUNNING);
});

// ---- enable inside the window: the consent ------------------------------------------------------------------------------

test('I33: enable prints the redaction limits and the driver-company line, and anything but a typed `yes` posts nothing', async () => {
  for (const answer of ['y', 'Y', 'YES', 'YES ', 'yes ', ' yes', 'no', '', null]) {
    const { res, posts, out, prompts } = await win('enable', { answers: [answer] });
    assert.equal(posts.length, 0, JSON.stringify(answer) + ': nothing posted');
    assert.equal(res.ok, false, JSON.stringify(answer));
    assert.equal(res.posted, 0);
    assert.equal(prompts.length, 1, 'the person was asked once');
    const text = out.text();
    assert.ok(text.includes('Anthropic for Claude, OpenAI for Codex'), 'the driver-company line');
    assert.ok(text.includes('English labels only'), 'the first redaction limit');
    assert.ok(text.includes('unlabelled field with no recognisable shape'), 'the second redaction limit');
  }
  // A readLine that throws (Ctrl-C) is a no too.
  const rec = recorder();
  const o = io();
  const r = await runWindowCommand('enable', { post: rec.post, io: o.io, secret: SECRET, readLine: async () => { throw new Error('interrupted'); } });
  assert.equal(r.ok, false);
  assert.equal(rec.posts.length, 0);
});

test('I33: a typed `yes` posts enable with consented:true and the secret; consented is never sent before the yes', async () => {
  const order = [];
  const rec = recorder();
  const o = io();
  const readLine = async () => { order.push('asked'); return 'yes'; };
  const post = async (path, body) => { order.push('posted'); return rec.post(path, body); };
  const r = await runWindowCommand('enable', { post, io: o.io, secret: SECRET, readLine, workspaceId: 'ws-1' });
  assert.equal(r.ok, true, o.text());
  assert.deepEqual(order, ['asked', 'posted']);
  assert.deepEqual(rec.posts, [{ path: '/v1/desktop/config', body: { op: 'enable', consented: true, workspaceId: 'ws-1', watcherSecret: SECRET } }]);
  assert.equal(o.text().includes(SECRET), false, 'the secret is never printed');
  for (const l of ENABLE_LINES) assert.ok(o.out.join('').includes(l));
  // `yes` with its newline still counts (the reader may hand the line back with it).
  const again = await win('enable', { answers: ['yes\n'] });
  assert.equal(again.posts.length, 1);
  assert.equal(again.posts[0].body.consented, true);
});

test('enable records the host app after the yes (a separate signed host change); a refused enable stops there', async () => {
  const ok = await win('enable', { answers: ['yes'], hostApp: 'Visual Studio Code' });
  assert.deepEqual(ok.posts.map((p) => p.body.op), ['enable', 'host']);
  assert.equal(ok.posts[1].body.hostApp, 'Visual Studio Code');
  assert.match(ok.out.text(), /"Visual Studio Code", is never read or pressed/);
  const rec = recorder(() => ({ status: 409, body: { code: 'DESKTOP_BINARY_MISSING', error: 'DESKTOP_BINARY_MISSING: agent-desktop was not found' } }));
  const bad = await win('enable', { answers: ['yes'], hostApp: 'Terminal', rec });
  assert.equal(bad.res.ok, false);
  assert.equal(bad.res.code, 'DESKTOP_BINARY_MISSING');
  assert.deepEqual(rec.posts.map((p) => p.body.op), ['enable'], 'no host change after a refused enable');
  assert.match(bad.out.text(), /agent-desktop was not found/);
});

// ---- allow / forget / disable inside the window -----------------------------------------------------------------------

test('I39: allow takes the name whole: quoted names with spaces and a colon, single quotes, and the app in quotes', async () => {
  const cases = [
    ['allow Mail --element "Save: draft"', 'Mail', 'Save: draft'],
    ["allow Mail --element 'Save: draft'", 'Mail', 'Save: draft'],
    ['allow "Microsoft Word" --element "Save As..."', 'Microsoft Word', 'Save As...'],
    ['allow Calculator --element 1', 'Calculator', '1'],
    ['allow Mail --element "--not-a-flag"', 'Mail', '--not-a-flag'],
    ['  allow   Mail   --element   "Two  spaces"  ', 'Mail', 'Two  spaces'],
  ];
  for (const [line, app, element] of cases) {
    const { res, posts } = await win(line);
    assert.equal(res.ok, true, line);
    assert.deepEqual(posts, [{ path: '/v1/desktop/rules', body: { op: 'allow', app, element, watcherSecret: SECRET } }], line);
    assert.equal('allowRiskyName' in posts[0].body, false, line + ': no risky flag unless typed');
  }
});

test('I39: an empty element name is refused before anything is posted', async () => {
  for (const line of ['allow Mail --element ""', "allow Mail --element ''", 'allow Mail --element "   "']) {
    const { res, posts, out } = await win(line);
    assert.equal(res.ok, false, line);
    assert.equal(res.code, 'EMPTY_NAME', line);
    assert.equal(posts.length, 0, line + ': nothing posted');
    assert.match(out.text(), /empty/);
  }
});

test('I39: usage errors post nothing: no --element, unquoted name with a space, --verb/--class, an unclosed quote, two --element', async () => {
  for (const line of [
    'allow Mail',
    'allow --element Save',
    'allow Mail --element',
    'allow Mail --element Save: draft',
    'allow Mail --element Save --verb click',
    'allow Mail --element Save --class terminal',
    'allow Mail --element "Save',
    'allow Mail --element Save --element Open',
    'allow Mail --element Save --allow-risky-name --allow-risky-name',
    'forget',
    'forget Mail Notes',
    'forget --all',
    'disable now',
    'enable please',
  ]) {
    const { res, posts } = await win(line);
    assert.equal(res.handled, true, line);
    assert.equal(res.ok, false, line);
    assert.equal(posts.length, 0, line + ': nothing posted');
  }
});

test('I39b: --allow-risky-name sends allowRiskyName:true; the route refusal text (RISKY_NAME, CONSENT_NAME) is printed', async () => {
  const risky = await win('allow Mail --element "Send" --allow-risky-name');
  assert.equal(risky.res.ok, true);
  assert.deepEqual(risky.posts[0].body, { op: 'allow', app: 'Mail', element: 'Send', allowRiskyName: true, watcherSecret: SECRET });
  const flagFirst = await win('allow --allow-risky-name Mail --element Send');
  assert.equal(flagFirst.posts[0].body.allowRiskyName, true);

  const said = 'RISKY_NAME: "Send" is a risky name';
  const rec = recorder(() => ({ status: 409, body: { code: 'RISKY_NAME', error: said } }));
  const refused = await win('allow Mail --element Send', { rec });
  assert.equal(refused.res.ok, false);
  assert.equal(refused.res.code, 'RISKY_NAME');
  assert.ok(refused.out.text().includes(said), refused.out.text());
  assert.match(refused.out.text(), /--allow-risky-name/);

  const rec2 = recorder(() => ({ status: 409, body: { code: 'CONSENT_NAME', error: 'CONSENT_NAME: consent words are never allowed' } }));
  const consent = await win('allow Mail --element Accept --allow-risky-name', { rec: rec2 });
  assert.equal(consent.res.code, 'CONSENT_NAME');
  assert.match(consent.out.text(), /consent words are never allowed/);
  // A harness that is not running.
  const down = await win('allow Mail --element Save', { rec: recorder(() => ({ status: 0, body: {} })) });
  assert.equal(down.res.code, 'NOT_RUNNING');
});

test('forget and disable post one change each, with the secret', async () => {
  const f = await win('forget "Microsoft Word"');
  assert.deepEqual(f.posts, [{ path: '/v1/desktop/rules', body: { op: 'forget', app: 'Microsoft Word', watcherSecret: SECRET } }]);
  const d = await win('disable');
  assert.deepEqual(d.posts, [{ path: '/v1/desktop/config', body: { op: 'disable', watcherSecret: SECRET } }]);
});

test('a line that is not a window command is handed back untouched (the watch window answers cards with y)', async () => {
  for (const line of ['y', 'n', '', 'status', '"enable"']) {
    const { res, posts, out } = await win(line);
    assert.equal(res.handled, false, JSON.stringify(line));
    assert.equal(posts.length, 0);
    assert.equal(out.text(), '');
  }
});

test('route text with control and bidi characters is printed with them replaced', async () => {
  const ESC = String.fromCodePoint(0x1b);
  const RLO = String.fromCodePoint(0x202e);
  const CR = String.fromCodePoint(0x0d);
  const nasty = 'RISKY_NAME: ' + ESC + '[2J' + RLO + 'bad' + CR;
  const rec = recorder(() => ({ status: 409, body: { code: 'RISKY_NAME', error: nasty } }));
  const r = await win('allow Mail --element Send', { rec });
  const text = r.out.err.join('');
  for (const ch of [ESC, RLO, CR]) assert.equal(text.includes(ch), false, JSON.stringify(text));
  assert.match(text, /\?\[2J\?bad\?/);
});

test('splitWords keeps quoted text whole and marks quoted words', () => {
  assert.deepEqual(splitWords('allow "A B" x').words, [{ text: 'allow', quoted: false }, { text: 'A B', quoted: true }, { text: 'x', quoted: false }]);
  assert.deepEqual(splitWords('a ""').words, [{ text: 'a', quoted: false }, { text: '', quoted: true }]);
  assert.equal(splitWords('a "b').error, 'a quote is not closed');
  assert.deepEqual(parseAllow(splitWords('Mail --element "Save: draft"').words), { app: 'Mail', element: 'Save: draft', allowRiskyName: false });
});

// ---- doctor ------------------------------------------------------------------------------------------------------------

test('2.8 doctor lines: 1.2.0 found; another version or none says what is required; Accessibility not checked without a preflight', async () => {
  const req = async () => ({ status: 200, body: { enabled: true } });
  const good = await desktopDoctorLines({ desktopFindBinary: () => ({ binPath: '/opt/homebrew/bin/agent-desktop', binSha256: 'a'.repeat(64) }), desktopProbeVersion: async () => REQUIRED_AGENT_DESKTOP },
    { socket: '/x', harnessRequest: req, harnessRunning: true });
  assert.deepEqual(good, ['desktop control: on', 'agent-desktop 1.2.0 found at /opt/homebrew/bin/agent-desktop', 'Accessibility: not checked (this build has no permission check yet)']);
  const newer = await desktopDoctorLines({ desktopFindBinary: () => ({ binPath: '/opt/homebrew/bin/agent-desktop', binSha256: 'a'.repeat(64) }), desktopProbeVersion: async () => '1.3.1' },
    { socket: '/x', harnessRequest: req, harnessRunning: false });
  assert.equal(newer[0], 'desktop control: unknown (the harness is not running or did not answer)');
  assert.match(newer[1], /^agent-desktop 1\.2\.0 is required; found 1\.3\.1 at /);
  const none = await desktopDoctorLines({ desktopFindBinary: () => { const e = new Error('DESKTOP_BINARY_MISSING'); e.code = 'DESKTOP_BINARY_MISSING'; throw e; } },
    { socket: '/x', harnessRequest: req, harnessRunning: true });
  assert.match(none[1], /required; found none at /);
  const ax = await desktopDoctorLines({ desktopFindBinary: () => { throw new Error('x'); } },
    { socket: '/x', harnessRequest: async () => ({ status: 200, body: { enabled: false, accessibility: 'granted' } }), harnessRunning: true });
  assert.equal(ax[0], 'desktop control: off');
  assert.equal(ax[2], 'Accessibility: granted');
});
