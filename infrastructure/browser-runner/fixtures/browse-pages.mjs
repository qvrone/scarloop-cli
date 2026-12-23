// Pages the runner serves on https://fixture.scarloop.test with --fixtures, for a screen launched with `purpose:
// 'browse'` and, to show it is unchanged, a sign-up screen. A value is the page's HTML or `{ response }` for the
// test-only response form (status, contentType, body, headers, delayMs). No other host is ever reached.

const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

/** A JWT-shaped value (redact.ts `jwt`): a link that carries it keeps its exact href for the host, marked hidden. */
export const LINK_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJxdnJvbmUtZml4dHVyZSJ9.Zml4dHVyZS1zaWduYXR1cmUtb25seQ';
/** An API-key-shaped id (redact.ts `prefixed_api_key`): never sent. */
export const SECRET_ID = 'sk-test-Fixture0nlyKey0123456789';
/** 600 characters: over the 512-character attribute cap. */
export const LONG_QUERY = 'x'.repeat(600);
/** A 500-character id that is not credential-shaped (lower case and hyphens only). */
const LONG_ID = 'section-heading-'.repeat(32).slice(0, 500);

export const MANY_LINKS = 2_500;
export const FIVE_HUNDRED = 500;
export const HEAVY_ROWS = 9_000;
export const HUGE_SPANS = 21_000;
/** Review M1: one textarea holding 20 MiB, and a page whose walk alone passes 8 MiB (19,000 rows with 500-character ids). */
export const BIG_VALUE_CHARS = 20 * 1024 * 1024;
export const TOO_BIG_ROWS = 19_000;
export const LATE_DATA_MS = 1_000;

const links = (n) => Array.from({ length: n }, (_, i) => `<div><a href="/docs/a?i=${i + 1}">item ${i + 1}</a></div>`).join('');

export const BROWSE_FIXTURE_PAGES = Object.freeze({
  // D7 (a): what a link and an element carry. Relative, query, non-https, credential-bearing and over-long addresses.
  '/links': page('Links', `
    <nav>
      <a href="docs/a" id="nav-a" data-testid="go-a">Plain</a>
      <a href="/docs/b?topic=x&amp;lang=en">With query</a>
      <a href="http://fixture.scarloop.test/plain-http">Plain http</a>
      <a href="javascript:void(0)">Script link</a>
      <a href="mailto:someone@example.com">Mail</a>
      <a href="data:text/html,hi">Data link</a>
      <a href="https://user:pass@fixture.scarloop.test/userinfo">Userinfo</a>
      <a href="/reset?token=${LINK_TOKEN}">Reset</a>
      <a href="/long?q=${LONG_QUERY}">Long</a>
      <a href="/items/1" data-method="delete">Delete</a>
      <a href="/items/2" data-turbo-method="post">Turbo</a>
      <a href="/reset/${LINK_TOKEN}">Reset path</a>
      <a href="/cb#access_token=${LINK_TOKEN}">Callback</a>
      <a href="/q?token=abc123">Query one</a>
      <a href="/q?password=hunter2">Query two</a>
    </nav>
    <form><label for="q">Search</label><input id="q" name="q"></form>
    <div id="${SECRET_ID}">Box</div>
    <div id="${LONG_ID}">Long id</div>`),
  '/docs/a': page('Doc A', '<h1>Doc A</h1><p id="part">Part</p><a href="/links">Back</a>'),
  // D7 (b): over 2,000 elements, cut in document order.
  '/many': page('Many', links(MANY_LINKS)),
  // Over the 400 a sign-up screen allows, under the 2,000 cut: a browse screen reads it whole.
  '/five-hundred': page('Five hundred', links(FIVE_HUNDRED)),
  // D7 (b): few elements, but over 4 MiB of serialized tree (each row carries a 500-character id).
  '/heavy': page('Heavy', `<p>Heavy</p><script>
    const f = document.createDocumentFragment();
    for (let i = 0; i < ${HEAVY_ROWS}; i += 1) { const d = document.createElement('div'); d.id = ${JSON.stringify(LONG_ID)}; d.textContent = 'row ' + i; f.append(d); }
    document.body.append(f);
  </script>`),
  // D7 (d): over 20,000 visible nodes.
  '/huge': page('Huge', `<p>Huge</p><script>
    const f = document.createDocumentFragment();
    for (let i = 0; i < ${HUGE_SPANS}; i += 1) { const s = document.createElement('span'); s.textContent = 'n' + i; f.append(s); }
    document.body.append(f);
  </script>`),
  // Review M1: a value far over the browse cap (set by script, so the fixture line stays small).
  '/big-value': page('Big value', `<label>Notes <textarea id="notes"></textarea></label><script>
    document.getElementById('notes').value = 'x'.repeat(${20 * 1024 * 1024});
  </script>`),
  // Review M1: under 20,000 nodes, but the walk itself passes 8 MiB before anything is cut.
  '/too-big': page('Too big', `<p>Too big</p><script>
    const f = document.createDocumentFragment();
    for (let i = 0; i < ${19_000}; i += 1) { const d = document.createElement('div'); d.id = ${JSON.stringify(LONG_ID)}; d.textContent = 'row ' + i; f.append(d); }
    document.body.append(f);
  </script>`),
  // Review m3: a request the route layer aborts must leave the in-flight count (requestfailed).
  '/blocked': page('Blocked', `<p id="state">waiting</p><script>
    fetch('https://blocked.example/x').catch(() => { document.getElementById('state').textContent = 'blocked'; });
  </script>`),
  // D2, I1: a press would change the page; on a browse screen no press reaches the runner.
  '/press': page('Press', `<p id="state">not pressed</p>
    <button type="button" onclick="document.title = 'Pressed'; document.getElementById('state').textContent = 'pressed';">Change</button>`),
  // D7 (e): a skeleton whose data request lands after LATE_DATA_MS.
  '/skeleton': page('Skeleton', `<p id="data">Loading</p><script>
    fetch('/late-data').then((r) => r.text()).then((t) => { document.getElementById('data').textContent = t; });
  </script>`),
  '/late-data': { response: { status: 200, contentType: 'text/plain', body: 'the data landed', delayMs: LATE_DATA_MS } },
});
