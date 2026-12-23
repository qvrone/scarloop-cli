// r3 (rows S3a..S14): the pages of the `fixture` sign-up recipe (packages/scarloop-cli/src/signup-recipes.json), served
// by the runner on https://fixture.scarloop.test with --fixtures. The person's part in the tests (a password typed, a
// form submitted) is simulated by the fixture changing the page (`swap` or `goto`), never by the agent typing. A
// button that leaves the page does so 200 ms after the press, so the runner's press check reads the same document.
export const FIXTURE = 'https://fixture.scarloop.test';

const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

/**
 * A counter of every key and input the password field gets (S3a, S3b, S3c read it: it must stay "0"). Named with
 * plain words so no redaction rule hides its value.
 */
export const COUNTER_NAME = 'Presses seen';
const KEYS_TYPED = `
  <label>${COUNTER_NAME} <input id="keys" value="0" readonly></label>
  <script>
    (() => {
      const pw = document.getElementById('pw'); const out = document.getElementById('keys'); let n = 0;
      const bump = () => { n += 1; out.value = String(n); };
      pw.addEventListener('keydown', bump); pw.addEventListener('input', bump);
    })();
  </script>`;

/**
 * §11 (rows V6, V6b, V11): controls at fixed page pixels (the local page is 1280x800 at scale 1), so a click on a
 * tile can be aimed in frame pixels. Each box is { x, y, w, h }; aim at its centre.
 */
export const LIVE_BOXES = Object.freeze({
  pressMe: Object.freeze({ x: 600, y: 400, w: 160, h: 60 }),
  words: Object.freeze({ x: 100, y: 300, w: 400, h: 40 }),
  password: Object.freeze({ x: 100, y: 300, w: 400, h: 40 }),
});
export const centre = (b) => ({ x: b.x + Math.floor(b.w / 2), y: b.y + Math.floor(b.h / 2) });
const at = (b) => `position:absolute;left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px;margin:0;box-sizing:border-box`;
/** The plain, read-only fields the live pages write what happened into (the test reads them from the tree). */
export const CLICKED_NAME = 'Clicked';
export const ECHO_NAME = 'Echo';

export const SIGNUP_FIXTURE_PAGES = Object.freeze({
  // The recipe's start: the agent's plain fields, then "Next".
  '/signup': page('Create your account', `
    <form onsubmit="return false">
      <label>Email <input type="email" name="email"></label>
      <label>Full name <input type="text" name="name"></label>
      <button type="button" onclick="setTimeout(() => { location.href = '/signup/password'; }, 200)">Next</button>
    </form>`),
  // S4b, S4d, S5: a password page (the person's).
  '/signup/password': page('Choose a password', `
    <form onsubmit="return false">
      <label>Password <input type="password" id="pw" name="password" autocomplete="new-password"></label>
      <button type="button">Create account</button>
    </form>`),
  // S3b, S3c, S4c: the email (the agent's) AND a password (the person's) on one page.
  '/signup/both': page('Create your account', `
    <form onsubmit="return false">
      <label>Email <input type="email" name="email"></label>
      <label>Password <input type="password" id="pw" name="password"></label>
    </form>${KEYS_TYPED}`),
  // A page with nothing of the person's left (no field, no button).
  '/signup/clean': page('Almost there', '<p>Almost there.</p>'),
  // After the password; the path still says "signup", and nothing on it is the person's.
  '/signup/step2': page('Your company', `
    <form onsubmit="return false">
      <label>Company <input type="text" name="company"></label>
      <button type="button" onclick="setTimeout(() => { location.href = '/welcome'; }, 200)">Submit</button>
    </form>`),
  // A 5-second blank interlude, then a code field.
  '/signup/interlude': page('One moment', `
    <script>
      setTimeout(() => {
        document.body.innerHTML = '<form onsubmit="return false"><label>Verification code <input type="text" name="code"></label></form>';
      }, 5000);
    </script>`),
  // A reCAPTCHA iframe (its title is what the tree carries; the frame itself is local srcdoc).
  '/signup/captcha': page('Check', `
    <iframe title="reCAPTCHA" srcdoc="<p>challenge</p>" width="304" height="78" style="border:1px solid #000"></iframe>
    <button type="button">Next</button>`),
  // S4b: signed in, with the marker (a sign-out control).
  '/welcome': page('Welcome', '<h1>Welcome</h1><a href="/welcome">Sign out</a>'),
  // Under the signed-in prefix, but the marker never shows.
  '/welcome-pending': page('Welcome', '<h1>Welcome</h1><p>Your account is being set up.</p>'),
  // V11, V12: a button at a fixed place (not one the recipe presses); pressing it writes "yes" into Clicked.
  '/live/press': page('Press test', `
    <label>${CLICKED_NAME} <input id="clicked" value="" readonly></label>
    <button type="button" id="press" style="${at(LIVE_BOXES.pressMe)}"
      onclick="document.getElementById('clicked').value = 'yes'">Press me</button>`),
  // V6: a plain field at a fixed place whose text is echoed into Echo; "Next" (confirmPress in V6) holds the agent
  // on a pending confirm, so the state stays "agent".
  '/live/echo': page('Echo test', `
    <label>${ECHO_NAME} <input id="echo" value="" readonly></label>
    <input type="text" id="words" aria-label="Your words" style="${at(LIVE_BOXES.words)}">
    <button type="button" style="position:absolute;left:100px;top:500px">Next</button>
    <script>
      (() => {
        const w = document.getElementById('words'); const e = document.getElementById('echo');
        w.addEventListener('input', () => { e.value = w.value; });
      })();
    </script>`),
  // V6b: the person's password page, with its field at a fixed place and a count of what reached it. No <form>
  // around the field: a form whose only child is absolutely placed is 0 px tall, and the runner's walk skips a
  // zero-size element with everything inside it, so the password field would never reach the tree.
  '/live/password': page('Choose a password', `
    <input type="password" id="pw" aria-label="Password" autocomplete="new-password" style="${at(LIVE_BOXES.password)}">
    ${KEYS_TYPED}`),
  // V7d: one field the agent fills, then nothing left to do (no button, nothing of the person's).
  '/live/email-only': page('Your email', `
    <form onsubmit="return false"><label>Email <input type="email" name="email"></label></form>`),
});
