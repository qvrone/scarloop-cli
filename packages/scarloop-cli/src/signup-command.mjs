// 2.3, 3.5 and 3.7: `scarloop signup <slug> [--email <e>] [--company|--personal]`, and the same flow for /signup in the
// chat. The email picker ranks the person's emails, the person confirms the account owner and the email with Enter,
// then one mini screen runs (src/signup-screen.mjs, through the manager in src/signup-screens.mjs). Every state change
// is one printed line; a hand-off also prints a one-line notice and rings the terminal bell once. There is no browser
// window: the page is a live tile at the link printed once (to a terminal only), which the person opens in their own
// browser; there they take over, click, and type their password or code. Before a press that cannot be undone, the
// person's Enter is asked for.
import { createInterface } from 'node:readline';
import { localBrowserSupport } from './browser-local.mjs';
import {
  AccountsError, KINDS, accountsStore, anotherEmailHasAccount, canonicalEmail, pickView, whichEmailLine, withArticle,
} from './signup-accounts.mjs';
import { RecipeError, reasonWords, recipeFor } from './signup-screen.mjs';
import { screenPoolOf } from './screen-slots.mjs';
import { createScreenManager, stateWords } from './signup-screens.mjs';
import { createLiveTiles } from './signup-viewer.mjs';

/** §11.5 m10: the one line that carries the tiles link (printed to a TTY only, never into a file). */
export const tilesLinkLine = (link) => `screens: open ${link} in your own browser (Scarloop never opens it; the link works once)`;

export const SIGNUP_USAGE = 'usage: scarloop signup <service> [--email <email>] [--company|--personal] [--name <your name>] [--company <company name>]';
const OWNER_FLAGS = { '--company': 'company', '--personal': 'personal' };
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const plain = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
/** The longest --name or --company value; it is typed only into the recipe's `name` / `company` field. */
export const MAX_VALUE_CHARS = 80;

/**
 * `<slug> [--email <e>] [--company|--personal] [--name <text>] [--company <text>]`, in any order after the slug.
 * A value runs to the next `--` option, so `/signup aws --name Priya Rao` (split on spaces in the chat) is one name.
 * `--company` with a value is the company's name and also says the account is the company's; alone it says only that.
 * Returns { slug, email, owner, values: { name?, company? } } or { error }.
 */
export function parseSignupArgs(args) {
  const [slug, ...rest] = args;
  if (typeof slug !== 'string' || slug.startsWith('--') || !slug) return { error: 'say which service, e.g. scarloop signup aws' };
  let email = null;
  let owner = null;
  const values = {};
  const setOwner = (o) => {
    if (owner !== null && owner !== o) return 'choose --company or --personal, not both';
    owner = o;
    return null;
  };
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === '--email') {
      if (email !== null || typeof rest[i + 1] !== 'string' || rest[i + 1].startsWith('--')) return { error: '--email takes one email address' };
      email = rest[i + 1];
      i += 1;
    } else if (a === '--name' || a === '--company') {
      const key = a.slice(2);
      const words = [];
      while (typeof rest[i + 1] === 'string' && !rest[i + 1].startsWith('--')) { words.push(rest[i + 1]); i += 1; }
      if (a === '--company') { const why = setOwner('company'); if (why) return { error: why }; }
      if (!words.length) {
        if (a === '--name') return { error: '--name takes your name, e.g. --name Priya Rao' };
        continue;
      }
      if (values[key] !== undefined) return { error: `--${key} is given twice` };
      if (words.some((w) => CONTROL.test(w))) return { error: `--${key} cannot hold control characters` };
      const value = words.join(' ').trim();
      if (!value || value.length > MAX_VALUE_CHARS) return { error: `--${key} must be 1 to ${MAX_VALUE_CHARS} characters` };
      values[key] = value;
    } else if (OWNER_FLAGS[a]) {
      const why = setOwner(OWNER_FLAGS[a]);
      if (why) return { error: why };
    } else {
      return { error: `unknown option ${JSON.stringify(plain(a).slice(0, 30))}` };
    }
  }
  return { slug, email, owner, values };
}

/** One printed line per screen event worth a line (null for the rest). Never a page value or a typed value. */
export function eventLine(e) {
  const who = `screen ${e.screen}`;
  if (e.type === 'state') {
    if (e.state.startsWith('your_turn:')) {
      return `${who}: your turn — ${reasonWords(e.state.slice(10))} (on its tile at the screens link: click the field, type in the box under the picture; Scarloop goes on by itself when it is done)`;
    }
    return `${who}: ${plain(e.service)} ${stateWords(e.state)}`;
  }
  if (e.type === 'act') {
    if (e.verb === 'navigate') return `${who}: opened ${plain(e.url).slice(0, 120)}`;
    if (e.verb === 'click') return `${who}: pressed "${plain(e.name).slice(0, 60)}"`;
    return `${who}: filled "${plain(e.name).slice(0, 60)}"`;
  }
  if (e.type === 'refused') return `${who}: not typed into "${plain(e.name).slice(0, 60)}" (it is yours: ${plain(e.reason).slice(0, 80)})`;
  if (e.type === 'recorded') return `${who}: recorded that ${plain(e.email)} has an account at ${plain(e.service)}`;
  return null;
}

/** The one-line notice of a hand-off (printed with one bell). */
export const handoffNotice = (e) => `▶ screen ${e.screen} (${plain(e.service)}) needs you: ${reasonWords(e.reason)}. Its tile at the screens link shows the page.`;

/**
 * The picker, asked on the terminal: the account owner, then the email (Enter takes the marked row). Returns
 * { email, action } or { cancelled: true }. `io.ask(question)` resolves with the typed line ('' for a bare Enter)
 * or null when the person cancels; `io.say(line)` prints one line.
 */
export async function chooseEmail({ store, chain, service, owner: ownerFlag, email: emailFlag, io }) {
  let owner = ownerFlag;
  if (owner === null) {
    const a = await io.ask(`whose ${service} account is it? Enter: company · or type personal`);
    if (a === null) return { cancelled: true };
    if (/^\s*p(ersonal)?\s*$/i.test(a)) owner = 'personal';
    else if (/^\s*(c(ompany)?)?\s*$/i.test(a)) owner = 'company';
    else { io.say('not an answer: company or personal'); return { cancelled: true }; }
  }
  io.say(`account owner: ${owner}`);
  const askKind = async (e) => {
    const k = await io.ask(`is ${e} a work, personal or shared email?`);
    if (k === null) return null;
    const kind = k.trim().toLowerCase();
    if (!KINDS.includes(kind)) { io.say(`the kind must be one of ${KINDS.join(', ')}`); return null; }
    return kind;
  };
  let preset = emailFlag === null ? null : canonicalEmail(emailFlag);
  for (let round = 0; round < 8; round += 1) {
    let view = pickView(chain, store.load(), service, owner);
    if (!view.complete) { io.say(view.ask); return { cancelled: true }; }
    if (preset !== null && !store.load().emails.some((x) => x.email === preset)) {
      const kind = await askKind(preset);
      if (kind === null) return { cancelled: true };
      store.addEmail(preset, kind);
      continue;
    }
    if (!view.rows.length) {
      const e = await io.ask(whichEmailLine(service));
      if (e === null || !e.trim()) return { cancelled: true };
      const typed = canonicalEmail(e);
      const kind = await askKind(typed);
      if (kind === null) return { cancelled: true };
      store.addEmail(typed, kind);
      continue;
    }
    if (view.ask) io.say(view.ask);
    let at = preset !== null ? view.rows.findIndex((r) => r.email === preset) : 0;
    if (at < 0) {
      // The preset email already has an account elsewhere in the list, or is not offered: say why, take the first.
      io.say(`${preset} is not offered for a new ${service} sign-up`);
      at = 0;
    }
    view.rows.forEach((r, i) => io.say(`${i === at ? '›' : ' '} ${String(i + 1).padStart(2)}  ${r.action === 'sign_in' ? 'sign in' : 'sign up'}  ${r.email} (${r.kind})  ${r.why}`));
    io.say(`  ${String(view.rows.length + 1).padStart(2)}  ${view.last}`);
    const a = await io.ask(`Enter uses ${view.rows[at].email} · or type a number · q stops`);
    if (a === null || /^\s*q\s*$/i.test(a)) return { cancelled: true };
    const n = a.trim() === '' ? at + 1 : Number(a.trim());
    if (!Number.isInteger(n) || n < 1 || n > view.rows.length + 1) { io.say('not a row number'); continue; }
    if (n <= view.rows.length) return { email: view.rows[n - 1].email, action: view.rows[n - 1].action, owner };
    // "someone already has a/an <service> account (another email)": record it, rank again (it is the sign-in row now).
    const other = await io.ask(`which email already has the ${service} account?`);
    if (other === null || !other.trim()) return { cancelled: true };
    const e = canonicalEmail(other);
    const saved = store.load().emails.some((x) => x.email === e);
    const kind = saved ? null : await askKind(e);
    if (!saved && kind === null) return { cancelled: true };
    view = anotherEmailHasAccount(store, chain, { email: e, service, owner, kind });
    preset = e;
  }
  io.say('too many rounds: nothing was started');
  return { cancelled: true };
}

/**
 * The whole flow up to a started screen. Returns { started: { n, queued, result } } or { lines: [why it did not] }.
 *   home <scarloop home> (accounts.json) manager createScreenManager(...) io { ask, say, confirm(text) ->
 *   Promise<boolean> } loadRuntime -> the runtime bundle (createSignupChain)
 */
export async function runSignup({ args, home, manager, io, loadRuntime }) {
  const p = parseSignupArgs(args);
  if (p.error) return { lines: [p.error, SIGNUP_USAGE] };
  let recipe;
  try { recipe = recipeFor(p.slug); } catch (e) {
    if (e instanceof RecipeError) return { lines: [e.message] };
    throw e;
  }
  const support = localBrowserSupport();
  if (!support.ok) return { lines: [support.reason] };
  const rt = await loadRuntime();
  if (typeof rt?.createSignupChain !== 'function') return { lines: ['the email rule is not built (run the build)'] };
  const store = accountsStore(home);
  let pick;
  try {
    pick = await chooseEmail({ store, chain: rt.createSignupChain(), service: recipe.slug, owner: p.owner, email: p.email, io });
  } catch (e) {
    if (e instanceof AccountsError) return { lines: [e.message] };
    throw e;
  }
  if (pick.cancelled) return { lines: ['nothing was started'] };
  if (pick.action === 'sign_in') io.say(`${pick.email} already has ${withArticle(recipe.slug)} account: sign in on the page yourself when it asks`);
  io.say(`opening a mini screen for ${recipe.label} with ${pick.email} (${support.chromium})`);
  const started = manager.start({
    recipe, email: pick.email,
    // Only the name and the company: the screen types each into the recipe's field of that key, and nowhere else.
    values: { ...(p.values.name !== undefined ? { name: p.values.name } : {}), ...(p.values.company !== undefined ? { company: p.values.company } : {}) },
    confirm: (text, o) => io.confirm(text, o),
    recordAccount: (email, service) => accountsStore(home).recordAccount(email, service),
  });
  if (started.queued) io.say(`screen ${started.n} waits: ${manager.running()} screens already run (at most 2 at once)`);
  return { started };
}

/** One line typed on the terminal ('' for a bare Enter), or null at end of input or when `signal` aborts. */
function terminalAsk(terminal) {
  return (question, { signal } = {}) => new Promise((done) => {
    const rl = createInterface({ input: terminal.input, output: terminal.output });
    let answered = false;
    rl.question(`  ${question} › `, (a) => { answered = true; done(a); rl.close(); });
    rl.once('close', () => { if (!answered) done(null); });
    // A take over refused this question: drop it.
    signal?.addEventListener('abort', () => { if (!answered) rl.close(); }, { once: true });
  });
}

/** `scarloop signup …` on a terminal. Returns {code, stdout, stderr} like every command in cli.mjs. */
export async function signupCommand(args, deps, EXIT) {
  const fail = (code, msg) => ({ code, stdout: '', stderr: `scarloop signup: ${msg}\n` });
  if (!deps.terminal) return fail(EXIT.USAGE, 'needs a terminal: you confirm the email and every irreversible press with Enter');
  const print = (t) => deps.print?.(t);
  const ask = deps.askLine ?? terminalAsk(deps.terminal);
  const io = {
    ask,
    say: (line) => print(`  ${plain(line)}\n`),
    confirm: async (text, o) => (await ask(`${text} (Enter submits, n refuses)`, o)) === '',
  };
  // §11: the live tiles, only on a terminal (the link is printed there once, to a TTY only, never to a file).
  const tty = deps.terminal?.output?.isTTY === true;
  const tiles = tty ? (deps.createLiveTiles ?? createLiveTiles)({
    onLink: (link) => { deps.terminal.output.write(`  ${tilesLinkLine(link)}\n`); },
  }) : null;
  const manager = createScreenManager({
    ...(tiles ? { liveView: tiles } : {}),
    // The places come from the pool every process of this Scarloop home shares.
    ...(deps.scarloopHome ? { slots: screenPoolOf(deps.scarloopHome) } : {}),
    onEvent: (e) => {
      const line = eventLine(e);
      if (line) print(`  ${line}\n`);
      // A hand-off: one notice and ONE bell, so the person notices without anything taking their keyboard.
      if (e.type === 'handoff') print(`${handoffNotice(e)}\u0007\n`);
    },
  });
  const off = (deps.onInterrupt ?? ((fn) => { process.once('SIGINT', fn); return () => process.removeListener('SIGINT', fn); }))(() => {
    print('\n  stopping the screen…\n');
    manager.stopAll('by_person');
  });
  try {
    let r;
    try {
      r = await runSignup({ args, home: deps.scarloopHome, manager, io, loadRuntime: deps.loadRuntime ?? (() => import('../dist/runtime.mjs')) });
    } catch (e) {
      if (e instanceof AccountsError || e instanceof RecipeError) return fail(EXIT.USAGE, e.message);
      throw e;
    }
    if (!r.started) return fail(EXIT.USAGE, r.lines.map(plain).join('\n  '));
    const result = await r.started.result;
    const ok = result.state === 'done';
    return { code: ok ? EXIT.OK : EXIT.RUN_NOT_VERIFIED, stdout: `${result.service}: ${stateWords(result.state)} (${result.email})\n`, stderr: '' };
  } finally {
    off();
    await tiles?.close().catch(() => undefined);
  }
}
