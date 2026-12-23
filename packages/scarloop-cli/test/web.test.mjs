// The web tools (runtime/web-tools.ts): public addresses only (checked on every redirect), text out, results parsed.
import test from 'node:test';
import assert from 'node:assert/strict';

const rt = await import('../dist/runtime.mjs');
const page = (body, init = {}) => new Response(body, { status: 200, headers: { 'content-type': 'text/html' }, ...init });
const publicDns = async () => ['93.184.216.34'];

test('W-1: private, loopback, link-local, metadata and v6-local addresses are refused; public ones pass', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '224.0.0.1',
    '::ffff:7f00:1', '::ffff:a9fe:a9fe', '0:0:0:0:0:ffff:7f00:0001', '::127.0.0.1', '64:ff9b::7f00:1', '64:ff9b::a9fe:a9fe', '2002:7f00:1::', '::', 'not-an-ip', '::ffff:0:7f00:1', 'fec0::1'])
    assert.equal(rt.isPrivateAddress(ip), true, ip);
  for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700::1111']) assert.equal(rt.isPrivateAddress(ip), false, ip);
});

test('W-2: safeFetch refuses localhost, a host resolving to a private address, a redirect into one, and non-http schemes', async () => {
  const fetch = async () => page('x');
  await assert.rejects(rt.safeFetch('http://127.0.0.1:3001/health', { fetch, resolve: publicDns }), /PRIVATE_ADDRESS/);
  await assert.rejects(rt.safeFetch('https://evil.example/', { fetch, resolve: async () => ['192.168.0.10'] }), /PRIVATE_ADDRESS/);
  await assert.rejects(rt.safeFetch('file:///etc/passwd', { fetch, resolve: publicDns }), /BAD_URL/);
  await assert.rejects(rt.safeFetch('https://user:pw@example.com/', { fetch, resolve: publicDns }), /BAD_URL/);
  const redirecting = async (url) => (url.startsWith('https://example.com') ? new Response('', { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } }) : page('secret'));
  await assert.rejects(rt.safeFetch('https://example.com/', { fetch: redirecting, resolve: async (h) => (h === 'example.com' ? ['93.184.216.34'] : ['169.254.169.254']) }), /PRIVATE_ADDRESS/);
  await assert.rejects(rt.safeFetch('https://example.com/', { fetch: async () => new Response('no', { status: 403 }), resolve: publicDns }), /BLOCKED/);
  const ok = await rt.safeFetch('https://example.com/', { fetch, resolve: publicDns });
  assert.equal(ok.body, 'x');
});

test('W-3: HTML to text drops scripts and styles and keeps the words; DuckDuckGo results are parsed to their real targets', () => {
  const { title, text } = rt.htmlToText('<html><head><title>Hi &amp; bye</title><style>p{}</style><script>alert(1)</script></head><body><h1>Heading</h1><p>Para one.</p><ul><li>A</li><li>B</li></ul></body></html>');
  assert.equal(title, 'Hi & bye');
  assert.doesNotMatch(text, /alert|p\{\}/);
  assert.match(text, /Heading\nPara one\.\n\n?- A\n\n?- B/);
  const html = '<div class="result results_links"><div class="result__body"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage&amp;rut=x">Example <b>Page</b></a><a class="result__snippet" href="#">A snippet here.</a></div></div>';
  assert.deepEqual(rt.parseDuckResults(html), [{ title: 'Example Page', url: 'https://example.com/page', snippet: 'A snippet here.' }]);
});

test('W-4: the real fetcher checks the address at connect time (no DNS rebinding window)', async () => {
  const err = await new Promise((r) => rt.guardedLookup('localhost', {}, (e) => r(e)));
  assert.match(String(err), /PRIVATE_ADDRESS/);
  await assert.rejects(rt.safeFetch('http://localhost:9/', {}), /PRIVATE_ADDRESS/);
});
