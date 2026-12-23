/**
 * Type errors first.
 *
 * The repair prompt carries at most MAX_FAILURE_TEXT_BYTES of a failing check's
 * output. tsc can print a code frame under every error, so a few dozen errors
 * fill that budget and push the rest out of the model's sight; it then repairs
 * the first screen of errors and meets the rest one attempt at a time. This
 * parses the diagnostics, groups them by message, and lists every location
 * first. The raw output follows in whatever room is left. When even the list
 * does not fit, it says exactly how many locations were left out, so a short
 * list is never mistaken for a complete one.
 */

const ANSI = /\u001b\[[0-9;]*m/g;
/** `src/a.ts(12,5): error TS2322: message` — tsc without --pretty. */
const PLAIN = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;
/** `src/a.ts:12:5 - error TS2322: message` — tsc --pretty. */
const PRETTY = /^(.+?):(\d+):(\d+) - error (TS\d+): (.*)$/;
/** `error TS6053: message` — a diagnostic with no location (missing file, bad config). */
const GLOBAL = /^error (TS\d+): (.*)$/;
const MAX_MESSAGE_CHARS = 300;

/** Terminal colour codes removed, so text matching sees what a person sees. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI, '');
}

export interface TypeDiagnostic {
  /** `file:line:column`, or null for a diagnostic with no location. */
  location: string | null;
  code: string;
  message: string;
}

export function parseTypeDiagnostics(output: string): TypeDiagnostic[] {
  const diagnostics: TypeDiagnostic[] = [];
  for (const raw of output.replace(ANSI, '').split(/\r?\n/)) {
    const line = raw.trimEnd();
    const located = PLAIN.exec(line) ?? PRETTY.exec(line);
    if (located) {
      diagnostics.push({ location: `${located[1]}:${located[2]}:${located[3]}`, code: located[4], message: located[5] });
      continue;
    }
    const global = GLOBAL.exec(line);
    if (global) diagnostics.push({ location: null, code: global[1], message: global[2] });
  }
  return diagnostics;
}

/**
 * The grouped list, at most `budget` characters, or null when the output holds
 * no type errors (a crash, a config failure in another format): the caller
 * then keeps the raw output exactly as before.
 */
export function typeErrorDigest(output: string, budget: number): string | null {
  const diagnostics = parseTypeDiagnostics(output);
  if (diagnostics.length === 0) return null;

  const groups = new Map<string, { heading: string; locations: string[] }>();
  for (const diagnostic of diagnostics) {
    const message = diagnostic.message.length > MAX_MESSAGE_CHARS
      ? `${diagnostic.message.slice(0, MAX_MESSAGE_CHARS)}…`
      : diagnostic.message;
    const key = `${diagnostic.code} ${message}`;
    const group = groups.get(key) ?? { heading: key, locations: [] };
    if (diagnostic.location) group.locations.push(diagnostic.location);
    groups.set(key, group);
  }

  const total = diagnostics.length;
  const lines = [`Type errors (${total}):`];
  // Room kept back for the omission line, so the count always fits.
  const reserve = 64;
  let used = lines[0].length;
  let shown = 0;
  const fits = (text: string) => used + 1 + text.length <= budget - reserve;
  for (const group of groups.values()) {
    if (!fits(group.heading)) continue;
    lines.push(group.heading);
    used += 1 + group.heading.length;
    if (group.locations.length === 0) {
      shown += 1;
      continue;
    }
    for (const location of group.locations) {
      const entry = `  ${location}`;
      if (!fits(entry)) break;
      lines.push(entry);
      used += 1 + entry.length;
      shown += 1;
    }
  }
  const omitted = total - shown;
  if (omitted > 0) lines.push(`… ${omitted} more not shown.`);
  return lines.join('\n');
}
