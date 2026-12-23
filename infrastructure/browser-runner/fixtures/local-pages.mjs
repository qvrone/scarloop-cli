// Pages the runner serves on https://fixture.scarloop.test with --fixtures, sent with its `fixture` op
// (packages/scarloop-cli/src/browser-local.mjs `fixtures`). A value is the page's HTML, or `{ redirect }` for a path
// that answers 302 (local mode only). The off-list hosts below exist nowhere: each test shows they are refused before
// any connection.
export const OFF_SCRIPT_HOST = 'script-off.example';
export const OFF_NAV_HOST = 'nav-off.example';
export const OFF_REDIRECT_HOST = 'redirect-off.example';
export const OFF_WS_HOST = 'ws-off.example';
/** Allowed by name; the test resolver maps it to 127.0.0.1 (S6d). */
export const REBIND_HOST = 'rebind.example';
export const FIXTURE_PASSWORD = 'fixture-Pa55word!';

const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

export const LOCAL_FIXTURE_PAGES = Object.freeze({
  // One plain email field (the agent's), one password field (the person's), a button.
  '/form': page('Create your account', `
    <form>
      <label>Email <input type="email" name="email"></label>
      <label>Password <input type="password" name="password"></label>
      <button type="button">Next</button>
    </form>`),
  // S6 / S6e: a script from a host that is not on the list.
  '/off-script': page('Off-list script', `
    <p>This page loads a script from an off-list host.</p>
    <script src="https://${OFF_SCRIPT_HOST}/x.js"></script>`),
  // The page itself leaves for a host that is not on the list.
  '/off-nav': page('Leaving', `
    <p>This page navigates off the list.</p>
    <script>setTimeout(() => { location.href = 'https://${OFF_NAV_HOST}/'; }, 100);</script>`),
  // An allowed URL that answers 302 to an off-list host.
  '/redirect-off': { redirect: `https://${OFF_REDIRECT_HOST}/landing` },
  // A WebSocket to an off-list host (Playwright's route never sees WebSockets).
  '/ws-off': page('WebSocket', `
    <p>This page opens a WebSocket to an off-list host.</p>
    <script>try { new WebSocket('wss://${OFF_WS_HOST}/socket'); } catch (e) {}</script>`),
  // A fetch to an allowed name that resolves to a loopback address.
  '/rebind': page('Rebind', `
    <p>This page fetches an allowed name.</p>
    <script>fetch('https://${REBIND_HOST}/probe').catch(() => {});</script>`),
  // plain-HTTP fetches to 127.0.0.1 ports given as ?ports=a,b (a test listener and the proxy itself).
  '/loopback': page('Loopback', `
    <p>This page fetches loopback ports.</p>
    <script>
      for (const p of (new URLSearchParams(location.search).get('ports') || '').split(',').filter(Boolean)) {
        fetch('http://127.0.0.1:' + p + '/probe', { mode: 'no-cors' }).catch(() => {});
      }
    </script>`),
  // A password typed into a real form and submitted (by the page's own script: the agent never types a password, and a
  // test has no person), plus a persistent cookie.
  '/password-login': page('Sign in', `
    <form id="f" method="post" action="/password-done">
      <label>Email <input type="email" name="email" id="email" autocomplete="username"></label>
      <label>Password <input type="password" name="password" id="pw" autocomplete="current-password"></label>
      <button type="submit">Sign in</button>
    </form>
    <script>
      addEventListener('load', () => {
        document.cookie = 'qv_fixture_session=1; Max-Age=3600; Secure; SameSite=Lax; Path=/';
        document.getElementById('email').value = 'priya@acme.com';
        document.getElementById('pw').value = ${JSON.stringify(FIXTURE_PASSWORD)};
        setTimeout(() => document.getElementById('f').requestSubmit(), 100);
      });
    </script>`),
  '/password-done': page('Signed in', '<p>Signed in.</p>'),
});

// Pages for the runner's `observe` op. A value is the page's HTML, or the test-only response form `{ status,
// contentType, body, headers }`, sent as `{ op: 'fixture', path, response }` (raw runner, local mode, --fixtures
// only). Each page sets its title when its own fetches have settled, so a test waits on `tree`. Every fetch carries
// one query parameter NAME of its own (`k_*`): names cross in a record, values never do, so that name is how a test
// finds the record. No canary below may appear in any reply (T5).
export const OBSERVE_CANARIES = Object.freeze({
  cookie: 'obsCanaryCookie9q',
  header: 'obsCanaryHeader7w',
  query: 'obsCanaryQuery5e',
  json: 'obsCanaryJson3r',
  setCookie: 'obsCanarySetCookie1t',
  notJson: 'obsCanaryNotJson8y',
  key: 'obs.canary.key@example.com',
});
const C = OBSERVE_CANARIES;
const json = (value, extra = {}) => Object.freeze({ status: 200, contentType: 'application/json', body: JSON.stringify(value), ...extra });
const OK_JSON = json({ ok: true, n: 1 });
/** A fetch that sets the page's title when it has settled, whatever its outcome. */
const fetchThenTitle = (url, title, init = '') =>
  `fetch(${JSON.stringify(url)}${init ? `, ${init}` : ''}).catch(() => {}).finally(() => { document.title = ${JSON.stringify(title)}; })`;

export const OBSERVE_FIXTURE_PAGES = Object.freeze({
  // T11 / T5: the page fetches its own data on load; the cookie and the query value are canaries.
  '/obs/tickets': page('Tickets loading', `
    <p id="out">loading</p>
    <script>
      document.cookie = 'qv_obs=${C.cookie}; Path=/; Secure; SameSite=Lax';
      fetch('/obs/api/tickets?q=${C.query}&page=2').then((r) => r.json())
        .then((d) => { document.getElementById('out').textContent = 'rows ' + d.tickets.length; })
        .catch(() => {}).finally(() => { document.title = 'Tickets ready'; });
    </script>`),
  '/obs/api/tickets': json({
    tickets: [{ id: 101, subject: C.json, status: 'open' }, { id: 102, subject: 'Printer jam', status: 'closed' }],
    total: 2,
    // A map keyed by emails collapses to one map node; no key crosses.
    watchers: { [C.key]: { seen: true }, 'someone@example.org': { seen: false } },
  }, { headers: { 'x-trace': C.header } }),

  // Each response the page fires, one of each kind.
  '/obs/mix': page('Mix loading', `
    <script>
      Promise.allSettled([
        fetch('/obs/mark-read?k_mark=1'),
        fetch('/obs/api/session?k_cookie=1'),
        fetch('/obs/api/broken?k_broken=1'),
        fetch('/obs/api/page?k_html=1'),
        fetch('/obs/api/created?k_201=1'),
        fetch('/obs/api/missing?k_404=1'),
        fetch('/obs/api/items?k_post=1', { method: 'POST', body: '{"n":1}', headers: { 'content-type': 'application/json' } }),
        fetch('/obs/api/good?k_good=1'),
      ]).finally(() => { document.title = 'Mix ready'; });
    </script>`),
  '/obs/mark-read': OK_JSON,
  '/obs/api/session': json({ ok: true }, { headers: { 'set-cookie': `sid=${C.setCookie}; Path=/; Secure; HttpOnly` } }),
  '/obs/api/broken': Object.freeze({ status: 200, contentType: 'application/json', body: `not json ${C.notJson} {` }),
  '/obs/api/page': Object.freeze({ status: 200, contentType: 'text/html; charset=utf-8', body: '<p>a fragment</p>' }),
  '/obs/api/created': json({ id: 7 }, { status: 201 }),
  '/obs/api/missing': json({ error: 'none' }, { status: 404 }),
  '/obs/api/items': OK_JSON,
  '/obs/api/good': json({ items: [{ id: 1, name: 'alpha' }, { id: 2, name: 'beta' }] }),

  // Action stamps (M3, M4, R1): the list page and where its links lead.
  '/obs/a': page('A loading', `
    <a href="/obs/b">Open B</a>
    <a href="/obs/b" onclick="fetch('/obs/api/late?k_late=1', { keepalive: true });">Open B late</a>
    <a href="/obs/b" onclick="event.preventDefault(); location.href = '/obs/c';">Open B divert</a>
    <a href="/obs/b" onclick="event.preventDefault(); history.pushState({}, '', '/obs/b'); ${fetchThenTitle('/obs/api/spa?k_spa=1', 'App ready').replace(/"/g, '&quot;')};">Open B app</a>
    <button type="button" onclick="${fetchThenTitle('/obs/api/p?k_p1=1', 'P1 ready').replace(/"/g, '&quot;')}">Refresh</button>
    <button type="button" onclick="${fetchThenTitle('/obs/api/p?k_p2=1', 'P2 ready').replace(/"/g, '&quot;')}">Reload list</button>
    <label>Search <input type="text" name="search" oninput="${fetchThenTitle('/obs/api/p?k_type=1', 'Typed').replace(/"/g, '&quot;')}"></label>
    <script>${fetchThenTitle('/obs/api/p?k_load=1', 'A ready')};</script>`),
  '/obs/b': page('B loading', `<p>B</p><script>${fetchThenTitle('/obs/api/after?k_after=1', 'B ready')};</script>`),
  '/obs/c': page('C loading', `<p>C</p><script>${fetchThenTitle('/obs/api/c?k_c=1', 'C ready')};</script>`),
  '/obs/api/p': OK_JSON,
  '/obs/api/late': OK_JSON,
  '/obs/api/after': OK_JSON,
  '/obs/api/c': OK_JSON,
  '/obs/api/spa': OK_JSON,
});

// adapter rows: HTML only, so `launchLocalBrowser`'s `fixtures` takes them as they are. A fetch of an HTML fixture is
// still a record with a stamp (media html), which is all these rows read.
export const OBSERVE_SCREEN_PAGES = Object.freeze({
  '/sa': page('SA loading', `
    <a href="/sb">Open B</a>
    <a href="/sc">Open C</a>
    <script>document.title = 'SA ready';</script>`),
  '/sb': page('SB loading', `<p>B</p><script>${fetchThenTitle('/sdata?k_b=1', 'SB ready')};</script>`),
  '/sc': page('SC loading', `<p>C</p><script>${fetchThenTitle('/sdata?k_c=1', 'SC ready')};</script>`),
  '/sdata': page('Data', '<p>data</p>'),
});
