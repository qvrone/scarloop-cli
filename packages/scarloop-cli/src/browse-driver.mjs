// The run's browse driver. It sits between the three tools the model sees and the host that loads pages
// (browse-host.mjs), and it is where an ADDRESS is GROUNDED. The host loads whatever it is given (W1b-2a); this is its
// caller.
//
// An address loads only when one of three things grounds it, tried in this order:
//   person     it is exactly a URL the person typed this run (`personText`: the REPL's own typed line, sent in its own field;
//              never `opts.task`, the editor's task, an issue, a schedule or the assembled prompt);
//   page_link  it is exactly a link the page the run is reading showed, on that page's own site, and the link is safe
//              ; a navigate to such an address is carried out by the host's follow;
//   search     it is exactly an address a web.search returned in this run (the terminal only).
// Anything else is refused BEFORE a page is loaded, with a GUIDE that names the three. The page's own text never grounds
// anything, so a page that says "now go to <address>" changes nothing.
//
// web.read (D18): while browse is offered in the run, web.read takes the same grounding, with one difference: the links of a
// web.read result never ground (only a browse read's links do).
import { groundNavigation } from './site-memory/link-ground.mjs';
import { tokensOf } from './browse-audit.mjs';
import { createRobotsReader, unattendedAdmit } from './browse-unattended.mjs';

/** D4's GUIDE. D17: no word of an approval step. */
export const GUIDE_UNGROUNDED = 'navigate only to an address a person typed, one web.search returned, or a link on this page';
const NOT_OFFERED = Object.freeze({ ok: false, refused: 'browsing is not available in this run', bound: 'not_offered' });
const MAX_PERSON_CHARS = 4_000;
const MAX_SEARCH_URLS = 64;

const hrefOf = (s) => { try { return new URL(String(s)).href; } catch { return null; } };

/**
 * createBrowseDriver({ host, hostMade, reasons }) host => the browse host (made on first use: no screen and no file
 *   exists before a run browses) hostMade => true once `host()` has been called (end() must not make a host just to
 *   close nothing) reasons createBrowseReasons(): where each call leaves its audit tokens robots (D14): the
 *   robots.txt reader (browse-unattended.mjs createRobotsReader) a run without the person is
 *             checked against; one per harness, made here on first need when not given
 */
export function createBrowseDriver({ host, hostMade = () => true, reasons = null, robots = null } = {}) {
  if (typeof host !== 'function') throw new TypeError('createBrowseDriver needs host()');
  /** The run browse is offered in, or null. One at a time: terminal runs hold the harness's serial queue. */
  let current = null;
  let robotsReader = robots;
  /** The host-call options of the current run: an unattended run's admit hook (D14) and the run's cancel signal (C10). */
  const callOpts = (run) => ({
    ...(run.unattended ? { admit: run.admit } : {}),
    ...(run.signal ? { signal: run.signal } : {}),
  });

  const done = (tool, arg, reply, how) => {
    reasons?.put(tool, arg, tokensOf(reply, how), reply?.ok !== true && typeof reply?.refused === 'string');
    return reply;
  };

  /** How `url` is grounded for this run now, or null. `page` is host.shown(): the page the run is on and its listed links. */
  function groundOf(url, page, { pageLinks = true } = {}) {
    const run = current;
    if (run === null) return null;
    const g = groundNavigation({
      target: url, personWords: run.personText,
      pageLinks: pageLinks && page ? page.links : [], pageUrl: pageLinks && page ? page.pageUrl ?? undefined : undefined,
    });
    if (g.grounded && (g.how === 'person' || g.how === 'page_link')) return g.how;
    const href = hrefOf(url);
    return href !== null && run.search.has(href) ? 'search' : null;
  }

  return Object.freeze({
    /**
     * A run is offered browse: its person text (the typed line, or '') and nothing else is its ground. `unattended`
     * (nobody is watching: a schedule, a heartbeat, an autonomous turn, an assigned job) has NO person text, whatever
     * is passed (D4), and every load is checked against the site's robots.txt (D14); `signal` is the run's cancel
     * (C10).
     */
    begin(key, { personText = '', unattended = false, signal = null } = {}) {
      const alone = unattended === true;
      if (alone) robotsReader ??= createRobotsReader();
      current = {
        key, personText: alone ? '' : typeof personText === 'string' ? personText.slice(0, MAX_PERSON_CHARS) : '', search: new Set(),
        unattended: alone, admit: alone ? unattendedAdmit(robotsReader) : null,
        signal: signal && typeof signal.addEventListener === 'function' ? signal : null,
      };
    },
    /** The run ended: its screen closes and its place is given back. */
    async end() {
      const run = current;
      current = null;
      if (run !== null && hostMade()) { try { await host().endRun(run.key); } catch { /* ending never fails a run */ } }
    },
    active: () => current !== null,
    /**
     * Review of #282 (majors 3, 6, 7), read only: how the current run was begun, or null when no run is offered browse.
     * Holds no person text (its length only) and no address; `signal` is the run's own cancel signal object (C10).
     */
    runState: () => (current === null ? null : { unattended: current.unattended, personChars: current.personText.length, signal: current.signal }),
    /** web.search returned these addresses in this run: they ground a navigation (terminal only). */
    noteSearch(urls) {
      if (current === null || !Array.isArray(urls)) return;
      for (const u of urls) {
        const href = hrefOf(u);
        if (href !== null && current.search.size < MAX_SEARCH_URLS) current.search.add(href);
      }
    },
    async read() {
      if (current === null) return NOT_OFFERED;
      return done('browse.read', '', await host().read(current.key, callOpts(current)), 'none');
    },
    async navigate(url) {
      const run = current;
      if (run === null) return NOT_OFFERED;
      const h = host();
      const page = h.shown(run.key);
      const how = groundOf(url, page);
      if (how === null) return done('browse.navigate', url, { ok: false, refused: GUIDE_UNGROUNDED, bound: 'ungrounded' }, 'none');
      if (how !== 'page_link') return done('browse.navigate', url, await h.navigate(run.key, url, callOpts(run)), how);
      // A link the page showed: the host's follow loads it (same checks, same read-back), by the exact address it listed.
      const want = hrefOf(url);
      const entry = (page?.links ?? []).find((l) => hrefOf(l.href) === want);
      const reply = await h.follow(run.key, entry?.href ?? url, callOpts(run));
      return done('browse.navigate', url, reply, reply?.ok === true ? how : 'none');
    },
    async follow(link) {
      const run = current;
      if (run === null) return NOT_OFFERED;
      const reply = await host().follow(run.key, link, callOpts(run));
      return done('browse.follow', link, reply, reply?.ok === true ? 'page_link' : 'none');
    },
    /**
     * D18: web.read's grounding while browse is offered in this run. null = grounded (or no browse in this run: as today);
     * a string = the GUIDE that refuses it, with nothing fetched. The links of web.read results are never consulted.
     */
    webReadGuard(url) {
      const run = current;
      if (run === null) return null;
      const page = hostMade() ? host().shown(run.key) : null;
      const how = groundOf(url, page);
      reasons?.put('web.read', url, [`ground=${how ?? 'none'}`, how === null ? 'outcome=refused' : 'outcome=fetch', ...(how === null ? ['bound=ungrounded'] : []), 'rung=direct'], how === null);
      return how === null ? GUIDE_UNGROUNDED : null;
    },
  });
}
