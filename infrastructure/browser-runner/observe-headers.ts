/**
 * The ONLY two header lookups in the code base. This is the single file the static guard
 * (test/site-observe-guard.test.mjs) exempts.
 *
 *   hasHeader(response, name)  -> boolean: is a header of that name present (name compared case-insensitively).
 *   responseKind(response)     -> { media, declaredTooBig, hasLength }: the class of `content-type` and whether a
 *                                 usable `content-length` was declared (and whether it is over 2,097,152 bytes).
 *   hasHeaderAsync, responseKindAsync -> the same answers from the RAW header list (Playwright's async full list),
 *                                 falling back to the synchronous map when the raw list is missing, fails or is odd.
 *                                 The Observer uses these: Playwright's synchronous map never holds set-cookie, so
 *                                 the sync hasHeader would say "no cookie" for a response that sets one.
 *
 * All four read the header map INSIDE and return tokens and booleans only: never a value, never in a log or an error.
 * Any failure (a throwing or odd response) gives the neutral answer.
 *
 * Why so narrow: Playwright hands the runner every response's header map, and that map carries cookie and
 * authorization values. Keeping the one read of it here, behind two functions whose return types cannot hold a string
 * from the map, means a review of this file is a review of every header read makes. Nothing here logs, throws with a
 * message, or keeps a reference to the map after returning.
 *
 * Only the response's two header-map methods are touched (tests spy on the response object): no other accessor of the
 * response is read, so a future Playwright accessor that returns raw values cannot creep in through this file.
 */

/** What the helpers need of a Playwright Response (duck-typed so the tests can pass plain objects). */
export interface HeaderSource { headers(): unknown }

export type Media = 'json' | 'html' | 'text' | 'other' | 'none';

export interface ResponseKind { media: Media; declaredTooBig: boolean; hasLength: boolean }

/** The decoded-size bound of §3.4.1 (m5, DESIGN): a declared length over this is never read. */
const MAX_DECLARED = 2_097_152;

/**
 * The header map as a plain object, or null for anything odd. A throwing response, a non-object map, an array: null.
 * The catch swallows the error without looking at it, so a message that quotes a value cannot travel.
 */
function headerMap(response: HeaderSource | null | undefined): Record<string, unknown> | null {
  try {
    if (response === null || typeof response !== 'object') return null;
    if (typeof response.headers !== 'function') return null;
    // The one header-map read of the code base (the guard looks for exactly this call shape in this file only).
    const map: unknown = response.headers();
    if (map === null || typeof map !== 'object' || Array.isArray(map)) return null;
    return map as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** A header map only when it is a plain object (not null, not an array, not a primitive). */
function asMap(map: unknown): Record<string, unknown> | null {
  return map !== null && typeof map === 'object' && !Array.isArray(map) ? map as Record<string, unknown> : null;
}

/**
 * The RAW header map (Playwright's asynchronous full list) when the response has one, else the synchronous map.
 *
 * Why: Playwright's synchronous map leaves out security-related headers, set-cookie among them; only the async raw
 * list holds them. Reading the sync map alone would say "no set-cookie" for a response that sets one, and that
 * response could then pass as a read candidate. A missing, throwing, rejecting or odd raw list falls back to the sync
 * map (a fake with only the sync map, or an older Playwright). Errors are swallowed unseen: a message could quote a value.
 */
async function rawHeaderMap(response: unknown): Promise<Record<string, unknown> | null> {
  try {
    if (response === null || typeof response !== 'object') return null;
    const r = response as { allHeaders?: unknown };
    if (typeof r.allHeaders === 'function') {
      // The one raw header-map read of the code base (the guard allows this call shape in this file only).
      const map = asMap(await (r as { allHeaders(): unknown }).allHeaders());
      if (map !== null) return map;
    }
  } catch {
    // fall through to the synchronous map
  }
  return headerMap(response as HeaderSource);
}

/** Presence of `name` in a map, compared case-insensitively. */
function mapHas(map: Record<string, unknown> | null, name: unknown): boolean {
  if (typeof name !== 'string' || name === '' || map === null) return false;
  try {
    // Playwright lower-cases names, but a fake (or a future change) may not: compare every own name case-insensitively.
    const want = name.toLowerCase();
    for (const key of Object.keys(map)) if (key.toLowerCase() === want) return true;
    return false;
  } catch {
    return false;
  }
}

/** Like hasHeader, from the raw header map (so set-cookie is seen on a real Playwright response). Never rejects. */
export async function hasHeaderAsync(response: unknown, name: string): Promise<boolean> {
  if (typeof name !== 'string' || name === '') return false;
  try {
    return mapHas(await rawHeaderMap(response), name);
  } catch {
    return false;
  }
}

/** Like responseKind, from the raw header map. Never rejects. */
export async function responseKindAsync(response: unknown): Promise<ResponseKind> {
  try {
    return kindOf(await rawHeaderMap(response));
  } catch {
    return { media: 'none', declaredTooBig: false, hasLength: false };
  }
}

/**
 * Whether the response's headers can be read at all (allHeaders() resolves to a map, or headers() returns one).
 *
 * Why: when neither map can be read, "no set-cookie header" is unknown, not known. hasHeaderAsync would answer false
 * there (its neutral answer), and a response that does set a cookie could then pass as a read candidate. The Observer
 * asks this first and treats an unreadable response as one that sets a cookie (fail closed). It reuses rawHeaderMap,
 * so the same two reads are made and no new call shape enters the file. Returns a boolean only; never rejects.
 */
export async function headersReadable(response: unknown): Promise<boolean> {
  try {
    return (await rawHeaderMap(response)) !== null;
  } catch {
    return false;
  }
}

export function hasHeader(response: HeaderSource | null | undefined, name: string): boolean {
  if (typeof name !== 'string' || name === '') return false;
  return mapHas(headerMap(response), name);
}

/**
 * The media class of a content-type value. Parameters (after ';') and case are ignored. `json` is only the JSON
 * types themselves and the `+json` structured suffix: look-alikes such as JSONP or JSON5 are `other`, because the
 * observer must never treat a non-JSON body as a JSON candidate.
 */
function mediaOf(value: unknown): Media {
  if (value === undefined) return 'none';
  if (typeof value !== 'string') return 'other';
  const semi = value.indexOf(';');
  const essence = (semi === -1 ? value : value.slice(0, semi)).trim().toLowerCase();
  if (essence === 'application/json' || essence === 'text/json') return 'json';
  if (essence.startsWith('application/') && essence.endsWith('+json') && essence.length > 'application/+json'.length) {
    return 'json';
  }
  if (essence === 'text/html' || essence === 'application/xhtml+xml') return 'html';
  if (essence.startsWith('text/') && essence.length > 'text/'.length) return 'text';
  return 'other';
}

/** True only for a non-empty run of ASCII digits: no sign, space, decimal point, exponent, hex or list. */
function isDigits(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

export function responseKind(response: HeaderSource | null | undefined): ResponseKind {
  return kindOf(headerMap(response));
}

/** The kind of a header map; the neutral answer for no map or anything odd. */
function kindOf(map: Record<string, unknown> | null): ResponseKind {
  const neutral: ResponseKind = { media: 'none', declaredTooBig: false, hasLength: false };
  if (map === null) return neutral;
  try {
    let type: unknown;
    let length: unknown;
    let seenType = false;
    let seenLength = false;
    for (const key of Object.keys(map)) {
      const lower = key.toLowerCase();
      if (!seenType && lower === 'content-type') { type = map[key]; seenType = true; }
      else if (!seenLength && lower === 'content-length') { length = map[key]; seenLength = true; }
    }
    const media = seenType ? mediaOf(type) : 'none';
    // A length counts only as a plain digit string: anything else is "no length", and the body is then not read
    // (fail closed, m5). Number() of a long digit run is a large float, still correctly over the bound.
    const hasLength = typeof length === 'string' && isDigits(length);
    const declaredTooBig = hasLength && Number(length) > MAX_DECLARED;
    return { media, declaredTooBig, hasLength };
  } catch {
    return neutral;
  }
}
