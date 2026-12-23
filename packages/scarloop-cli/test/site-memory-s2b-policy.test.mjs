// policy tests (tests first, carried row m-b): non-ASCII paths and robots rules. A site that writes "Disallow: /café"
// means the same resource whether the request path arrives as /café, /caf%C3% or /caf%c3%a9, so the AI must read all
// three the same way. Pinned here:
//   (1) normalizePercent puts every non-ASCII character in its UTF-8 bytes, each byte as %XX with upper-case hex;
//       unreserved escapes are still decoded and every other escape keeps upper-case hex (the S2a m7 rule, unchanged);
//   (2) robots rules and the request path are normalised to that same form before matching, so a raw non-ASCII rule
//       matches the encoded path and the other way round, with '$' and '*' working on the encoded form;
//   (3) longest match is counted on the encoded form (bytes), so "Allow: /x/éé" (15 bytes encoded) is longer than
//       "Disallow: /*abcdefgh" (10) even though it is 5 characters raw;
//   (4) a path that cannot be encoded (a lone surrogate) never throws: page_call is withheld with a why;
//   (5) ASCII behaviour is unchanged. Zero model, zero network. Sabotage map: compare raw strings (no UTF-8 encoding),
// lower-case hex, count longest match in raw characters, let encodeURIComponent's URIError escape decidePolicy, decode
// %C3% back to "é" on one side only.
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import * as policy from '../src/site-memory/policy.mjs';

const { decidePolicy, normalizePercent } = policy;

const pageCall = (robotsText, path, extra = {}) => decidePolicy({ robotsText, path, ...extra }).allowed.page_call;
const robots = (...rules) => ['User-agent: *', ...rules].join('\n');
/** decidePolicy that turns a throw into an assertion failure (never an uncaught error). */
function decideNoThrow(input) {
  let d;
  assert.doesNotThrow(() => { d = decidePolicy(input); }, 'decidePolicy must not throw on this input');
  assert.ok(d && typeof d === 'object' && d.allowed && typeof d.allowed === 'object', `decidePolicy returned ${JSON.stringify(d)}`);
  return d;
}

describe('m-b (1) normalizePercent: non-ASCII as UTF-8 bytes, upper-case hex', () => {
  test('a raw non-ASCII character is encoded as its UTF-8 bytes', () => {
    assert.equal(normalizePercent('/café'), '/caf%C3%A9');
    assert.equal(normalizePercent('/über/straße'), '/%C3%BCber/stra%C3%9Fe');
    assert.equal(normalizePercent('/日本'), '/%E6%97%A5%E6%9C%AC');
  });

  test('a 4-byte character (emoji) is encoded as its four bytes, not as two surrogates', () => {
    assert.equal(normalizePercent('/😀'), '/%F0%9F%98%80');
  });

  test('an already-encoded non-ASCII escape keeps its escape with upper-case hex (it is not decoded to "é")', () => {
    assert.equal(normalizePercent('/caf%c3%a9'), '/caf%C3%A9');
    assert.equal(normalizePercent('/caf%C3%A9'), '/caf%C3%A9');
  });

  test('raw and encoded forms of the same path normalise to the same string', () => {
    for (const [a, b] of [['/café', '/caf%C3%A9'], ['/café', '/caf%c3%a9'], ['/😀/x', '/%f0%9F%98%80/x'], ['/a%64é', '/ad%C3%A9']]) {
      assert.equal(normalizePercent(a), normalizePercent(b), `${a} vs ${b}`);
    }
  });

  test('ASCII is unchanged: unreserved escapes decoded, reserved escapes upper-cased, plain ASCII kept as is', () => {
    assert.equal(normalizePercent('/a%64min'), '/admin');
    assert.equal(normalizePercent('/%7ejoe'), '/~joe');
    assert.equal(normalizePercent('/a%2fb'), '/a%2Fb');
    assert.equal(normalizePercent('/a/b?c=d&e=f'), '/a/b?c=d&e=f');
    assert.equal(normalizePercent('/*.pdf$'), '/*.pdf$');
  });
});

describe('m-b (2) raw and encoded non-ASCII match each other', () => {
  test('Disallow: /café blocks /caf%C3%A9, /café and /caf%c3%a9', () => {
    const r = robots('Disallow: /café');
    assert.equal(pageCall(r, '/caf%C3%A9'), false, '/caf%C3%A9');
    assert.equal(pageCall(r, '/café'), false, '/café');
    assert.equal(pageCall(r, '/caf%c3%a9'), false, '/caf%c3%a9');
    assert.equal(pageCall(r, '/caf%C3%A9/menu'), false, 'under it');
  });

  test('Disallow: /caf%C3%A9 (and lower-case hex) blocks /café', () => {
    assert.equal(pageCall(robots('Disallow: /caf%C3%A9'), '/café'), false);
    assert.equal(pageCall(robots('Disallow: /caf%c3%a9'), '/café/menu'), false);
  });

  test('a non-ASCII rule does not over-match: Disallow: /café allows /cafe and /caf%C3%A8 (è)', () => {
    assert.equal(pageCall(robots('Disallow: /café'), '/cafe'), true);
    assert.equal(pageCall(robots('Disallow: /café'), '/caf%C3%A8'), true);
    assert.equal(pageCall(robots('Disallow: /café'), '/cafè'), true);
  });

  test('the why names the rule in its encoded form', () => {
    const d = decidePolicy({ robotsText: robots('Disallow: /café'), path: '/caf%C3%A9' });
    assert.equal(d.allowed.page_call, false);
    assert.ok(d.why.some((w) => w.includes('/caf%C3%A9')), `why: ${JSON.stringify(d.why)}`);
  });

  test('a published AI preference prefix in raw non-ASCII withholds the encoded path too', () => {
    assert.equal(pageCall('', '/caf%C3%A9/x', { aiDisallow: ['/café'] }), false);
    assert.equal(pageCall('', '/café/x', { aiDisallow: ['/caf%c3%a9'] }), false);
    assert.equal(pageCall('', '/cafe/x', { aiDisallow: ['/café'] }), true);
  });
});

describe('m-b (2) "$" end anchor and "*" wildcard with non-ASCII', () => {
  test('Disallow: /café$ blocks exactly /café in either form, not /café/x or /cafés', () => {
    const r = robots('Disallow: /café$');
    assert.equal(pageCall(r, '/caf%C3%A9'), false, '/caf%C3%A9');
    assert.equal(pageCall(r, '/café'), false, '/café');
    assert.equal(pageCall(r, '/caf%C3%A9/x'), true, '/caf%C3%A9/x');
    assert.equal(pageCall(r, '/cafés'), true, '/cafés');
  });

  test('Disallow: /*é/edit blocks /docs/caf%C3%A9/edit and /docs/café/edit, not /docs/cafe/edit', () => {
    const r = robots('Disallow: /*é/edit');
    assert.equal(pageCall(r, '/docs/caf%C3%A9/edit'), false);
    assert.equal(pageCall(r, '/docs/café/edit'), false);
    assert.equal(pageCall(r, '/docs/cafe/edit'), true);
  });

  test('Disallow: /*%C3%A9$ (encoded rule, wildcard + anchor) blocks a raw path ending in é', () => {
    const r = robots('Disallow: /*%C3%A9$');
    assert.equal(pageCall(r, '/x/café'), false);
    assert.equal(pageCall(r, '/x/café/more'), true);
  });
});

describe('m-b (3) longest match counted in bytes of the encoded form', () => {
  test('Allow: /x/éé (5 chars raw, 15 encoded) beats Disallow: /*abcdefgh (10)', () => {
    const r = robots('Disallow: /*abcdefgh', 'Allow: /x/éé');
    assert.equal(pageCall(r, '/x/éé/abcdefgh'), true, 'raw path');
    assert.equal(pageCall(r, '/x/%C3%A9%C3%A9/abcdefgh'), true, 'encoded path');
  });

  test('written encoded or raw, the Allow measures the same: Allow: /x/%c3%a9%c3%a9 also wins', () => {
    const r = robots('Disallow: /*abcdefgh', 'Allow: /x/%c3%a9%c3%a9');
    assert.equal(pageCall(r, '/x/éé/abcdefgh'), true);
  });

  test('a Disallow longer than the encoded Allow still wins: Disallow: /*abcdefghijklmnop (18) over Allow: /x/éé (15)', () => {
    const r = robots('Disallow: /*abcdefghijklmnop', 'Allow: /x/éé');
    assert.equal(pageCall(r, '/x/éé/abcdefghijklmnop'), false);
  });

  test('a raw non-ASCII Disallow outranks a shorter ASCII Allow by its encoded length', () => {
    // Allow: /docs/caf (9) vs Disallow: /docs/café (10 raw, 15 encoded): the Disallow is longer either way.
    assert.equal(pageCall(robots('Allow: /docs/caf', 'Disallow: /docs/café'), '/docs/caf%C3%A9/x'), false);
    // Disallow: /*é (3 raw, 8 encoded) vs Allow: /docs/a (7): the Disallow is longer encoded, shorter raw.
    assert.equal(pageCall(robots('Allow: /docs/a', 'Disallow: /*é'), '/docs/aé'), false);
  });
});

describe('m-b emoji (4-byte) paths', () => {
  test('Disallow: /😀 blocks /%F0%9F%98%80 and /😀; Disallow: /%f0%9f%98%80 blocks /😀/x', () => {
    assert.equal(pageCall(robots('Disallow: /😀'), '/%F0%9F%98%80'), false);
    assert.equal(pageCall(robots('Disallow: /😀'), '/😀'), false);
    assert.equal(pageCall(robots('Disallow: /%f0%9f%98%80'), '/😀/x'), false);
    assert.equal(pageCall(robots('Disallow: /😀'), '/😁'), true, 'a different emoji is not blocked');
  });

  test('Allow: /x/😀 (5 UTF-16 units raw, 15 bytes encoded) beats Disallow: /*abcdefghij (12)', () => {
    const r = robots('Disallow: /*abcdefghij', 'Allow: /x/😀');
    assert.equal(pageCall(r, '/x/😀/abcdefghij'), true);
    assert.equal(pageCall(r, '/x/%F0%9F%98%80/abcdefghij'), true);
  });
});

describe('m-b (4) a path that cannot be encoded never throws', () => {
  for (const [label, path] of [['lone high surrogate', '/caf\uD800'], ['lone low surrogate', '/\uDC00/x'], ['reversed pair', '/\uDE00\uD83D']]) {
    test(`${label}: no throw, page_call withheld with a why about the path`, () => {
      const d = decideNoThrow({ robotsText: '', path });
      assert.equal(d.allowed.page_call, false, 'a path that cannot be encoded is not called');
      assert.ok(Array.isArray(d.why), 'why is a list');
      assert.ok(
        d.why.some((w) => /path/i.test(w) && /(invalid|not valid|malformed|cannot be encoded|could not be encoded|not encodable)/i.test(w)),
        `why must say the path could not be encoded: ${JSON.stringify(d.why)}`,
      );
    });
  }

  test('a lone surrogate in a robots rule does not throw and does not block a normal path', () => {
    const d = decideNoThrow({ robotsText: robots('Disallow: /x\uD800'), path: '/y' });
    assert.equal(d.allowed.page_call, true);
  });

  test('an escape of a byte that is not valid UTF-8 on its own (%E9) does not throw and is kept escaped', () => {
    assert.doesNotThrow(() => normalizePercent('/caf%e9'));
    assert.equal(normalizePercent('/caf%e9'), '/caf%E9');
    const d = decideNoThrow({ robotsText: robots('Disallow: /café'), path: '/caf%E9' });
    assert.equal(d.allowed.page_call, true, '%E9 (Latin-1 é) is not the UTF-8 é the rule names');
  });
});

describe('m-b (5) ASCII behaviour unchanged', () => {
  test('plain prefix, longest match, Allow wins a tie, $ and *', () => {
    assert.equal(pageCall(robots('Disallow: /admin'), '/admin/x'), false);
    assert.equal(pageCall(robots('Disallow: /admin'), '/adm'), true);
    assert.equal(pageCall(robots('Disallow: /admin', 'Allow: /admin/public'), '/admin/public/a'), true);
    assert.equal(pageCall(robots('Disallow: /page', 'Allow: /page'), '/page'), true);
    assert.equal(pageCall(robots('Disallow: /*.pdf$'), '/a/b.pdf'), false);
    assert.equal(pageCall(robots('Disallow: /*.pdf$'), '/a/b.pdf?x=1'), true);
  });

  test('percent rules from S2a still hold', () => {
    assert.equal(pageCall(robots('Disallow: /admin'), '/a%64min'), false);
    assert.equal(pageCall(robots('Disallow: /a%2fb'), '/a%2Fb'), false);
    assert.equal(pageCall(robots('Disallow: /a/b'), '/a%2Fb'), true);
  });

  test('unread robots and an empty file are unchanged', () => {
    assert.equal(pageCall(null, '/x'), false);
    assert.equal(pageCall('', '/x'), true);
  });
});
