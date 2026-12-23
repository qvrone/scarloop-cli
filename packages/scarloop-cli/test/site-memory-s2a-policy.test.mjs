// policy tests (tests first, step 2, m7): the AI must never call a page the site said no to, and never assume a yes it
// did not read. Pinned here:
//   (1) percent-encoding cannot slip a path past robots.txt: unreserved percent-escapes are decoded on both sides (the
//       rule and the path), the hex of any other escape is upper-cased, and '%2F' stays an escaped slash (it is not '/');
//   (2) an AI preference that was not read (aiDisallow null) withholds page_call ("ai preference not read"); [] or no
//       field at all means none was published;
//   (3) robotsFromResponse({status, body, failed}) turns the fetch of robots.txt into what decidePolicy reads: the body
//       (200, cut at 512 KiB), '' (404/410: none published, nothing disallowed) or null (anything else: not read).
// Zero model, zero network. The new function is reached through a guard, so its absence fails an assertion.
// Sabotage map: compare raw paths (no decoding), decode %2F to '/', treat null aiDisallow as [], treat 403/5xx/a
// network failure as "no robots.txt", refuse an oversized body instead of cutting it.
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import * as policy from '../src/site-memory/policy.mjs';

const { decidePolicy } = policy;
const MAX_ROBOTS_BODY = 512 * 1024;

/** robotsFromResponse, or an assertion failure naming it (never a TypeError). */
function robotsFromResponseOf() {
  assert.equal(typeof policy.robotsFromResponse, 'function', 'policy.robotsFromResponse({status, body, failed}) must exist (m7)');
  return policy.robotsFromResponse;
}
const pageCall = (robotsText, path, extra = {}) => decidePolicy({ robotsText, path, ...extra }).allowed.page_call;
const robots = (...rules) => ['User-agent: *', ...rules].join('\n');

describe('m7 (1) percent-decoding on both sides', () => {
  test('Disallow: /admin blocks the path /a%64min (%64 is "d", unreserved)', () => {
    assert.equal(pageCall(robots('Disallow: /admin'), '/a%64min'), false);
    assert.equal(pageCall(robots('Disallow: /admin'), '/%61dmin/users'), false);
  });

  test('a rule written percent-encoded (Disallow: /a%64min) blocks /admin', () => {
    assert.equal(pageCall(robots('Disallow: /a%64min'), '/admin'), false);
    assert.equal(pageCall(robots('Disallow: /a%64min'), '/admin/x'), false);
  });

  test('a tilde escape (%7E / %7e, unreserved) is decoded too', () => {
    assert.equal(pageCall(robots('Disallow: /~joe'), '/%7Ejoe'), false);
    assert.equal(pageCall(robots('Disallow: /%7ejoe'), '/~joe/x'), false);
  });

  test('the hex of a reserved escape is upper-cased: Disallow: /a%2fb blocks /a%2Fb, and the other way round', () => {
    assert.equal(pageCall(robots('Disallow: /a%2fb'), '/a%2Fb'), false);
    assert.equal(pageCall(robots('Disallow: /a%2Fb'), '/a%2fb'), false);
  });

  test('%2F stays an escaped slash: it does not match "/" either way', () => {
    assert.equal(pageCall(robots('Disallow: /a/b'), '/a%2Fb'), true);
    assert.equal(pageCall(robots('Disallow: /a%2Fb'), '/a/b'), true);
  });

  test('decoding does not over-match: Disallow: /admin still allows /adm and /a%64m', () => {
    assert.equal(pageCall(robots('Disallow: /admin'), '/adm'), true);
    assert.equal(pageCall(robots('Disallow: /admin'), '/a%64m'), true);
  });

  test('a decoded path still loses to a longer Allow (longest match after decoding)', () => {
    assert.equal(pageCall(robots('Disallow: /admin', 'Allow: /admin/public'), '/a%64min/%70ublic'), true);
  });
});

describe('m7 (2) an unread AI preference is not "none published"', () => {
  test('aiDisallow null: page_call withheld, why says the ai preference was not read', () => {
    const d = decidePolicy({ robotsText: '', path: '/x', aiDisallow: null });
    assert.equal(d.allowed.page_call, false);
    assert.equal(d.allowed.screen, true, 'the screen is still the person\'s own');
    assert.ok(d.why.some((w) => w.includes('ai preference not read')), `why: ${JSON.stringify(d.why)}`);
  });

  test('aiDisallow [] and aiDisallow omitted: allowed (none published)', () => {
    assert.equal(pageCall('', '/x', { aiDisallow: [] }), true);
    assert.equal(pageCall('', '/x'), true);
  });

  test('a published prefix still withholds only under it', () => {
    assert.equal(pageCall('', '/private/a', { aiDisallow: ['/private'] }), false);
    assert.equal(pageCall('', '/public/a', { aiDisallow: ['/private'] }), true);
  });
});

describe('m7 (3) robotsFromResponse', () => {
  const BODY = 'User-agent: *\nDisallow: /x';

  test('200 with a text body: the body', () => {
    const rfr = robotsFromResponseOf();
    assert.equal(rfr({ status: 200, body: BODY }), BODY);
    assert.equal(rfr({ status: 200, body: '' }), '');
  });

  test('200 with a body over 512 KiB: cut at 512 KiB, not refused', () => {
    const rfr = robotsFromResponseOf();
    const big = 'a'.repeat(MAX_ROBOTS_BODY + 100);
    const got = rfr({ status: 200, body: big });
    assert.equal(typeof got, 'string');
    assert.equal(got.length, MAX_ROBOTS_BODY);
    assert.equal(got, big.slice(0, MAX_ROBOTS_BODY));
    const exact = 'b'.repeat(MAX_ROBOTS_BODY);
    assert.equal(rfr({ status: 200, body: exact }), exact, 'exactly 512 KiB is kept whole');
  });

  test('404 and 410: "" (no robots.txt published, nothing disallowed)', () => {
    const rfr = robotsFromResponseOf();
    assert.equal(rfr({ status: 404, body: 'Not found' }), '');
    assert.equal(rfr({ status: 410, body: null }), '');
  });

  for (const status of [401, 403, 429, 500, 502, 503, 599, 204, 301, 302, 418, 0]) {
    test(`status ${status}: null (not read)`, () => {
      const rfr = robotsFromResponseOf();
      assert.equal(rfr({ status, body: BODY }), null);
    });
  }

  test('failed: true (network error, timeout): null', () => {
    const rfr = robotsFromResponseOf();
    assert.equal(rfr({ failed: true }), null);
    assert.equal(rfr({ status: 200, body: BODY, failed: true }), null, 'a failed fetch is never read as a body');
  });

  test('200 with a non-string body: null', () => {
    const rfr = robotsFromResponseOf();
    for (const body of [null, undefined, Buffer.from(BODY), 42, { text: BODY }]) {
      assert.equal(rfr({ status: 200, body }), null, `body ${typeof body}`);
    }
  });

  test('decidePolicy fed each result: null -> withheld with "robots not read"; "" -> allowed; a body -> its rules', () => {
    const rfr = robotsFromResponseOf();
    const notRead = decidePolicy({ robotsText: rfr({ status: 503, body: BODY }), path: '/y' });
    assert.equal(notRead.allowed.page_call, false);
    assert.ok(notRead.why.some((w) => w.includes('robots not read')), `why: ${JSON.stringify(notRead.why)}`);
    assert.equal(decidePolicy({ robotsText: rfr({ failed: true }), path: '/y' }).allowed.page_call, false);
    assert.equal(decidePolicy({ robotsText: rfr({ status: 404, body: '' }), path: '/y' }).allowed.page_call, true);
    assert.equal(decidePolicy({ robotsText: rfr({ status: 200, body: BODY }), path: '/x/1' }).allowed.page_call, false);
    assert.equal(decidePolicy({ robotsText: rfr({ status: 200, body: BODY }), path: '/y' }).allowed.page_call, true);
  });
});
