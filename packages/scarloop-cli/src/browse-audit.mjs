// The reason a browse call's signed audit line carries: code tokens only.
//
// The gateway's audit entry has no result, so the driver leaves the call's tokens here, keyed by the tool and the address (or
// link) the model passed, and the audit sink takes them when it writes that call's line. A token is `name=value` from a closed
// shape: lowercase letters and underscores, then lowercase letters, digits and underscores; no address, no page text, no name
// can pass that shape's length and character limits as content (an address has a dot and a slash; text has spaces). The line
// is READ for a call that ran and DENIED for one the driver refused (ungrounded address, a bound, a link not followed).
const TOKEN = /^[a-z][a-z_]{1,19}=[a-z0-9][a-z0-9_]{0,23}$/;
const MAX_TOKENS = 6;
const MAX_WAITING = 64;
export const BROWSE_REASON_TOOLS = Object.freeze(['browse.read', 'browse.navigate', 'browse.follow', 'web.read']);

/** The tokens that pass the shape, joined; null when none do. */
export function reasonLine(tokens) {
  const kept = (Array.isArray(tokens) ? tokens : []).filter((t) => typeof t === 'string' && TOKEN.test(t)).slice(0, MAX_TOKENS);
  return kept.length > 0 ? kept.join(' ') : null;
}

/** `ground=person outcome=arrived status=2xx rung=direct`: what one browse reply says, as tokens (code words only). */
export function tokensOf(reply, how) {
  const r = reply !== null && typeof reply === 'object' ? reply : {};
  const word = (s) => (typeof s === 'string' && /^[a-z][a-z0-9_]{0,23}$/.test(s) ? s : 'other');
  const status = typeof r.status === 'number' && r.status >= 100 && r.status < 600 ? `${Math.floor(r.status / 100)}xx` : 'none';
  const refused = r.ok !== true && typeof r.refused === 'string';
  const outcome = refused ? 'refused'
    : r.ok !== true ? 'failed'
      : typeof r.person === 'string' ? 'person'
        : r.arrived === true ? 'arrived'
          : r.moved ? 'moved'
            : r.arrived === false ? 'not_arrived'
              : 'read';
  return [`ground=${word(how ?? 'none')}`, `outcome=${outcome}`, ...(refused ? [`bound=${word(r.bound)}`] : [`status=${status}`]), 'rung=direct'];
}

export function createBrowseReasons() {
  /** key -> [{ line, denied }] in the order the calls finished */
  const waiting = new Map();
  const keyOf = (tool, arg) => `${tool}\u0000${typeof arg === 'string' ? arg.slice(0, 2000) : ''}`;
  return {
    /** Leaves the tokens of one finished call. `denied`: the driver refused it. */
    put(tool, arg, tokens, denied = false) {
      const line = reasonLine(tokens);
      if (line === null) return;
      const k = keyOf(tool, arg);
      const list = waiting.get(k) ?? [];
      list.push({ line, denied: denied === true });
      waiting.set(k, list.slice(-8));
      if (waiting.size > MAX_WAITING) waiting.delete(waiting.keys().next().value);
    },
    /** The audit sink's read of one entry's tokens (taken once), or null. */
    take(entry) {
      if (!entry || !BROWSE_REASON_TOOLS.includes(entry.toolName)) return null;
      const a = entry.args ?? {};
      const k = keyOf(entry.toolName, a.url ?? a.link ?? '');
      const list = waiting.get(k);
      if (!list || list.length === 0) return null;
      const one = list.shift();
      if (list.length === 0) waiting.delete(k);
      return one;
    },
    size: () => waiting.size,
  };
}
