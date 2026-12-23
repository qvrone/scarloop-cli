/**
 * §2.3 (c) and (d), §9 M6 and §10.6, pure: the cross-extractor check, both directions.
 *
 * (c) quote -> pypdf: every stored quote slice and every check behaviour, whitespace removed, must occur in pypdf's text of the
 *     SAME page (the page's pypdf lines joined with nothing between them). Otherwise `hb.quote_cross_extractor`. A quote holding a
 *     private-use character is `hb.quote_private_use`. (d) pypdf -> kept text, on the in-kind pages: every pypdf line
 * must occur in the page's kept text with whitespace removed, OR in
 *     the page's dropped furniture lines joined in page order, whitespace removed, OR be listed in the reverse-misses file. A miss on
 *     a page that holds a Phase Gate heading is refused (`hb.extractor_omission`), listed or not. Honest limit:
 * agreement means "the same characters two independent programs read from the PDF's text layer"; nobody compared it
 * with the rendered page.
 */
import { PRIVATE_USE_RE, stripWs, type PdfRefusal } from './config.js';
import { PAGE_MARKER_RE, type FurnitureLine } from './furniture.js';

/** The committed `S.<slug>.<page>.pypdf.json` (written by `HB/tools/pypdf-pages.py`). */
export interface PypdfPages {
  extractor: 'pypdf';
  version: string;
  mode: 'plain';
  pageCount: number;
  pages: { page: number; lines: string[] }[];
}

export const PINNED_PYPDF_VERSION = '6.15.0';

export function parsePypdf(json: string): PypdfPages {
  const v = JSON.parse(json) as PypdfPages;
  if (v.extractor !== 'pypdf' || v.version !== PINNED_PYPDF_VERSION || v.mode !== 'plain' || !Array.isArray(v.pages)) throw new Error('pypdf json: not the pinned pypdf 6.15.0 plain output');
  return v;
}

/** pypdf's page text for check (c): its lines joined with nothing between them. */
export function pypdfPageText(p: PypdfPages, page: number): string | null {
  const pg = p.pages.find((x) => x.page === page);
  return pg === undefined ? null : pg.lines.join('');
}

/** Check (c) on one quote or behaviour. `page` is the PDF page of the unit. Returns the refusal, or null. */
export function crossCheckQuote(quote: string, page: number, p: PypdfPages): PdfRefusal | null {
  if (PRIVATE_USE_RE.test(quote)) return { id: 'hb.quote_private_use', page, detail: `the quote holds a private-use character: "${quote.slice(0, 60)}"` };
  const pageText = pypdfPageText(p, page);
  const q = stripWs(quote);
  if (pageText === null || q === '' || !pageText.includes(q)) return { id: 'hb.quote_cross_extractor', page, detail: `pypdf does not have this on page ${page}: "${quote.slice(0, 60)}"` };
  return null;
}

/** The kept text of each page, the marker line excluded, by page number. */
export function keptPageTexts(kept: string): Map<number, string> {
  const out = new Map<number, string>();
  let page = 0;
  let buf: string[] = [];
  const flush = (): void => { if (page > 0) out.set(page, buf.join('\n')); };
  for (const line of kept.split('\n')) {
    const m = PAGE_MARKER_RE.exec(line);
    if (m !== null) { flush(); page = Number(m[1]); buf = []; continue; }
    buf.push(line);
  }
  flush();
  return out;
}

export interface ReverseMiss { page: number; line: string }

/** Check (d): the pypdf lines of `pages` not found in the kept page text nor in the page's dropped furniture. */
export function reverseMisses(kept: string, furniture: readonly FurnitureLine[], p: PypdfPages, pages: Iterable<number>): ReverseMiss[] {
  const keptBy = keptPageTexts(kept);
  const out: ReverseMiss[] = [];
  for (const page of [...pages].sort((a, b) => a - b)) {
    const k = stripWs(keptBy.get(page) ?? '');
    const f = stripWs(furniture.filter((x) => x.page === page).sort((a, b) => a.rawLine - b.rawLine).map((x) => x.text).join(''));
    const pg = p.pages.find((x) => x.page === page);
    for (const line of pg?.lines ?? []) if (!k.includes(line) && !f.includes(line)) out.push({ page, line });
  }
  return out;
}

/** The (d) verdict: a miss must be listed; a miss on a gate page is refused; a listed line that is no longer a miss is stale. */
export function reverseRefusals(misses: readonly ReverseMiss[], listed: readonly ReverseMiss[], gatePages: ReadonlySet<number>): PdfRefusal[] {
  const key = (m: ReverseMiss): string => `${m.page}\u0000${m.line}`;
  const have = new Set(listed.map(key));
  const seen = new Set(misses.map(key));
  const out: PdfRefusal[] = [];
  for (const m of misses) {
    if (gatePages.has(m.page)) out.push({ id: 'hb.extractor_omission', page: m.page, detail: `pypdf line missing from the kept text on a Phase Gate page: "${m.line.slice(0, 60)}"` });
    else if (!have.has(key(m))) out.push({ id: 'hb.extractor_omission', page: m.page, detail: `pypdf line missing from the kept text and not listed: "${m.line.slice(0, 60)}"` });
  }
  for (const l of listed) if (!seen.has(key(l))) out.push({ id: 'hb.reverse_miss_stale', page: l.page, detail: `listed reverse miss is found now: "${l.line.slice(0, 60)}"` });
  return out;
}

/** The committed `S.<slug>.<page>.reverse-misses.json` (stable JSON, a final newline). */
export const reverseMissesJson = (m: readonly ReverseMiss[]): string => `${JSON.stringify({ misses: m }, null, 1)}\n`;
