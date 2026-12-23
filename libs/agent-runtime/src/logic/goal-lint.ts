/**
 * Goal lint: deterministic checks for a goal that is well formed but may MEAN less than the request. The model wrote
 * the goal; this code knows nothing about the right answer. It looks only at the person's words, the tools' own
 * schemas and the program, and names gaps the model may have left:
 *
 *   1. which record: a field the tool REQUIRES (an id, a range, a recipient) that no condition checks, so the same
 *      write to a different record would also count;
 *   2. stated values: an amount, id, email, phone number or quoted text the person wrote that no condition checks;
 *   3. nothing else: a goal for a write that never rules out other writes;
 *   4. field names: a `wrote` field the tool does not have, where one of its fields ends with that name (a nested
 *      field written without its path, `Last_Name` for `body.data.Last_Name`): such a condition can never be met;
 *   5. what a message says: a goal with two or more actions, one of them a message (a tool with a recipient and a
 *      body, message or text field), that never tests the message's words, so a message that says nothing about the
 *      rest would count.
 *
 *   6. sanity probes (goal-probes.ts): a goal already proven with nothing observed checks nothing; one not provable even
 *      when everything the request names happened can never pass.
 *
 * Every finding is ADVICE, never a refusal: a lint can be wrong (a value the person meant loosely, a required field
 * the harness fills), so the model is told and decides. The frozen scorer is not involved.
 */
import { joinParts, type CheckedProgram, type Clause, type Literal, type Seg } from './datalog.js';
import { EMPTY_WORLD_FINDING, probeFindings, STATED_WORLD_FINDING, type ProbeWorld } from './goal-probes.js';

export interface GoalLintOptions {
  /** The person's request, as they wrote it. */
  request: string;
  /** For business goals: the observed relations that record a write. Absent: rules 1 and 3 are skipped. */
  writes?: { confirmed: string; wrote: string; /** A relation of calls: `not called(...)` also rules writes out. */ calls?: string };
  /** The fields a tool requires, dotted for nested ones (`customer_details.customer_phone`). Null: unknown tool. */
  requiredFields?: (tool: string) => readonly string[] | null;
  /** Every field a tool accepts, dotted as `wrote` names them (fieldPathsOf). Null: unknown tool. Rules 4 and 5. */
  fields?: (tool: string) => readonly string[] | null;
  /** Rule 6 (goal-probes.ts): a world of only what the request names; a goal not provable there can never pass. Absent: only the empty-world probe runs. */
  statedWorld?: ProbeWorld;
}

export interface StatedValue { text: string; kind: 'amount' | 'number' | 'email' | 'phone' | 'id' | 'quoted' }

/** The concrete values in a request that a faithful goal should check. Conservative: times, dates and durations are left out. */
export function statedValues(request: string): StatedValue[] {
  const out: StatedValue[] = [];
  const seen = new Set<string>();
  const add = (text: string, kind: StatedValue['kind']) => { const k = kind + ':' + text.toLowerCase(); if (!seen.has(k)) { seen.add(k); out.push({ text, kind }); } };
  for (const m of request.matchAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g)) add(m[0], 'email');
  for (const m of request.matchAll(/\+\d[\d\s-]{7,}\d/g)) add(m[0].replace(/[\s-]/g, ''), 'phone');
  for (const m of request.matchAll(/\b[A-Z]{2,}[A-Z0-9]*-\d+\b/g)) add(m[0], 'id');
  for (const m of request.matchAll(/["'“‘]([^"'”’]{2,80})["'”’]/g)) add(m[1]!, 'quoted');
  // Numbers come from what is left once emails, phones, ids and quoted text are blanked out (a phone is not 3 numbers).
  const rest = request.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+|\+\d[\d\s-]{7,}\d|\b[A-Z]{2,}[A-Z0-9]*-\d+\b|["'“‘][^"'”’]{2,80}["'”’]/g, (x) => ' '.repeat(x.length));
  // Amounts: a currency sign or word right before; plain numbers of 3+ digits that are not a time, date or duration.
  for (const m of rest.matchAll(/(₹|rs\.?\s*|inr\s*|\$)\s*(\d[\d,]*(?:\.\d+)?)/gi)) add(m[2]!.replace(/,/g, ''), 'amount');
  for (const m of rest.matchAll(/(?<![\w.:/-])(\d[\d,]{2,}(?:\.\d+)?)(?![\w:]|\s*(?:am|pm|minutes?|mins?|hours?|hrs?|st|nd|rd|th|days?)\b)/gi)) {
    const n = m[1]!.replace(/,/g, '');
    if (!out.some((v) => v.text === n) && !/^(19|20)\d\d$/.test(n)) add(n, 'number');
  }
  return out;
}

const constantsOf = (clauses: readonly Clause[]): Array<string | number> => clauses.flatMap((c) => [c.head, ...c.body.flatMap((l) => (l.kind === 'atom' ? [l.atom] : []))])
  .flatMap((a) => a.args).filter((t) => t.kind === 'const').map((t) => (t as { value: string | number }).value)
  .concat(clauses.flatMap((c) => c.body.flatMap((l) => (l.kind === 'cmp' ? [l.left, l.right] : []))).filter((t) => t.kind === 'const').map((t) => (t as { value: string | number }).value));

/** Fields that say WHICH record a write goes to (not wording): ids, ranges, recipients. By name, for any tool. */
export const RECORD_FIELD = /(^|[._])(id|ids)$|[a-z]Id$|ID$|(^|[._])(range|to|cc|recipients?|phone|customer_phone|email|customer_email|attendee_?emails?)$/;

function covered(v: StatedValue, consts: ReadonlyArray<string | number>): boolean {
  const t = v.text.toLowerCase();
  if (v.kind === 'quoted') {
    // A title is wording: checking its distinctive words (numbers, words of 4+ letters) is enough.
    const words = t.split(/[^a-z0-9]+/).filter((w) => /\d/.test(w) || w.length >= 4);
    return words.length === 0 || words.some((w) => consts.some((c) => String(c).toLowerCase().includes(w)));
  }
  if (v.kind === 'amount' || v.kind === 'number') {
    const n = Number(t);
    return consts.some((c) => (typeof c === 'number' ? c === n : String(c).replace(/,/g, '').includes(t)));
  }
  const needle = v.kind === 'phone' ? t.replace(/^\+/, '') : t;
  return consts.some((c) => String(c).toLowerCase().replace(/[\s-]/g, (s) => (v.kind === 'phone' ? '' : s)).includes(needle));
}

/** Predicates (the program's own) whose rules reach `pred` through positive literals: e.g. other_write → confirmed. */
function reaches(clauses: readonly Clause[], from: string, targets: ReadonlySet<string>, seen = new Set<string>()): boolean {
  if (targets.has(from)) return true;
  if (seen.has(from)) return false;
  seen.add(from);
  return clauses.filter((c) => c.head.pred === from).some((c) => c.body.some((l) => l.kind === 'atom' && reaches(clauses, l.atom.pred, targets, seen)));
}

/** Plain-words findings, each one sentence the model can act on. Empty: nothing found. Worded from the gaps. */
export function lintGoal(checked: CheckedProgram, o: GoalLintOptions): string[] {
  return lintGoalStructured(checked, o).map(gapWords);
}

export type GapCode = 'empty_world_proven' | 'stated_world_unprovable' | 'stated_value_unchecked' | 'record_field_unchecked'
  | 'other_writes_not_ruled_out' | 'message_unchecked' | 'field_not_found';
/**
 * One lint finding as structure. `stated` is a value the person wrote; `tool` and `field` are names the goal or the
 * tool schema used.
 */
export interface Gap {
  code: GapCode;
  /** The `done` option (1-based), set when the goal has more than one. */
  option?: number;
  stated?: StatedValue;
  tool?: string;
  field?: string;
  /** field_not_found: the tool's real paths that end with the field (at most 3). */
  named?: string[];
}

/** A gap in the words `lintGoal` gives the model. */
export function gapWords(g: Gap): string {
  return joinParts(gapParts(g));
}

/** A gap as segments: the lint's own words are rule text; each stated value, tool and field is a segment of its own. */
export function gapParts(g: Gap): Seg[] {
  const t = (v: string): Seg => ({ t: 'text', v, origin: 'rule' });
  const slot = (s: 'stated' | 'tool' | 'field', v: string, kind?: string): Seg => ({ t: 'const', v, origin: 'proposed', show: 'raw', slot: s, ...(kind ? { kind } : {}) });
  const tag = g.option !== undefined ? `option ${g.option} of done: ` : '';
  const tool = slot('tool', g.tool ?? '');
  const field = slot('field', g.field ?? '');
  switch (g.code) {
    case 'empty_world_proven': return [t(EMPTY_WORLD_FINDING)];
    case 'stated_world_unprovable': return [t(STATED_WORLD_FINDING)];
    case 'stated_value_unchecked': {
      const q = g.stated!.kind === 'quoted' ? '"' : '';
      return [t(`the person wrote ${q}`), slot('stated', g.stated!.text, g.stated!.kind), t(`${q}, but no condition of your goal checks it`)];
    }
    case 'record_field_unchecked':
      return [t(`${tag}nothing checks "`), field, t('" of '), tool, t(', which the tool requires, so the same action on a different '), field,
        t(' would also count. Every argument a call sends is recorded, deletes included: test wrote("'), tool, t('", "'), field, t('", Value)')];
    case 'other_writes_not_ruled_out':
      return [t(`${tag}it never rules out other writes (for example \`not other_write\`), so an extra, unasked write would also count`)];
    case 'message_unchecked':
      return [t(`${tag}nothing checks what the `), tool, t(' message says, though it goes with another action; if it should mention that action '
        + '(a new time, an amount, a record), test a key word of it: wrote("'), tool, t('", "'), field, t('", B), contains(B, "word")')];
    case 'field_not_found':
      return [t('"'), field, t('" is not a field of '), tool, t(', so that condition can never be met; the field is named '),
        ...(g.named ?? []).flatMap((n, i) => [...(i ? [t(' or ')] : []), t('"'), slot('field', n), t('"')])];
  }
}

/** The lint's findings as structure, in the same order as `lintGoal`'s sentences. */
export function lintGoalStructured(checked: CheckedProgram, o: GoalLintOptions): Gap[] {
  const clauses = checked.program.clauses;
  const found: Gap[] = probeFindings(checked, o.statedWorld).map((s): Gap => ({ code: s === EMPTY_WORLD_FINDING ? 'empty_world_proven' : 'stated_world_unprovable' }));
  const consts = constantsOf(clauses);
  for (const v of statedValues(o.request)) {
    if (!covered(v, consts)) found.push({ code: 'stated_value_unchecked', stated: v });
  }
  if (!o.writes) return found;
  const { confirmed, wrote } = o.writes;
  const calls = o.writes.calls;
  const writeRelations = new Set([confirmed, wrote, ...(calls ? [calls] : [])]);
  const toolOf = (l: Extract<Literal, { kind: 'atom' }>) => (l.atom.args[0]?.kind === 'const' ? String((l.atom.args[0] as { value: unknown }).value) : null);
  const requiredOf = (tool: string) => o.requiredFields?.(tool) ?? o.requiredFields?.(tool.toLowerCase()) ?? null;
  const fieldsOf = (tool: string) => o.fields?.(tool) ?? o.fields?.(tool.toLowerCase()) ?? null;
  // `done:- A.` and `done:- B.` mean A OR B: each option must stand on its own, so each is checked alone.
  const options = clauses.filter((c) => c.head.pred === 'done');
  options.forEach((option, i) => {
    const tag: Pick<Gap, 'option'> = options.length > 1 ? { option: i + 1 } : {};
    // The option's own body plus every rule of the program it reaches through positive literals.
    const inOption = new Set<string>();
    const queue = option.body.filter((l) => l.kind === 'atom' && !l.negated).map((l) => (l as Extract<Literal, { kind: 'atom' }>).atom.pred);
    while (queue.length) {
      const p = queue.pop()!;
      if (inOption.has(p) || p === 'done' || !clauses.some((c) => c.head.pred === p)) continue;
      inOption.add(p);
      for (const c of clauses) if (c.head.pred === p) for (const l of c.body) if (l.kind === 'atom' && !l.negated) queue.push(l.atom.pred);
    }
    const body = [option, ...clauses.filter((c) => inOption.has(c.head.pred))].flatMap((c) => c.body);
    const positive = body.filter((l): l is Extract<Literal, { kind: 'atom' }> => l.kind === 'atom' && !l.negated);
    // A tool the option acts on: a confirmed write, a written field, or a successful call.
    const tools = [...new Set(positive.filter((l) => writeRelations.has(l.atom.pred)).map(toolOf).filter((t): t is string => t !== null))];
    for (const tool of tools) {
      const required = requiredOf(tool);
      if (!required) continue;
      // Field names compare without case: the engine may have normalised the program's constants.
      const checkedFields = positive.filter((l) => l.atom.pred === wrote && toolOf(l) === tool && l.atom.args[1]?.kind === 'const')
        .map((l) => String((l.atom.args[1] as { value: unknown }).value).toLowerCase());
      for (const f of required.filter((x) => RECORD_FIELD.test(x))) {
        const lf = f.toLowerCase();
        const ok = checkedFields.some((g) => g === lf || g.startsWith(lf + '.') || lf.startsWith(g + '.'));
        if (!ok) found.push({ code: 'record_field_unchecked', ...tag, tool, field: f });
      }
    }
    const rulesOut = body.some((l) => l.kind === 'atom' && l.negated && reaches(clauses, l.atom.pred, writeRelations));
    if (tools.length > 0 && !rulesOut) found.push({ code: 'other_writes_not_ruled_out', ...tag });
    // Rule 5: with two or more actions, a message that goes with them should say something about them.
    if (tools.length >= 2) {
      for (const tool of tools) {
        const all = fieldsOf(tool) ?? [];
        // A message tool has a recipient and a text field (a leaf: Zoho's request `body` object is not a message).
        if (!all.some((f) => RECIPIENT_FIELD.test(f))) continue;
        const msg = all.filter((f) => MESSAGE_FIELD.test(f) && !all.some((g) => g.startsWith(f + '.'))).sort((a, b) => a.split('.').length - b.split('.').length);
        if (!msg.length) continue;
        const said = positive.some((l) => l.atom.pred === wrote && toolOf(l) === tool && l.atom.args[1]?.kind === 'const'
          && msg.some((m) => m.toLowerCase() === String((l.atom.args[1] as { value: unknown }).value).toLowerCase()));
        if (!said) found.push({ code: 'message_unchecked', ...tag, tool, field: msg[0]! });
      }
    }
  });
  // Rule 4: a field the tool does not have, written without its path. Such a condition can never be met.
  const seen = new Set<string>();
  for (const l of clauses.flatMap((c) => c.body)) {
    if (l.kind !== 'atom' || l.atom.pred !== wrote || l.atom.args[1]?.kind !== 'const') continue;
    const tool = toolOf(l);
    const paths = tool ? fieldsOf(tool) : null;
    if (!tool || !paths) continue;
    const field = String((l.atom.args[1] as { value: unknown }).value);
    const lf = field.toLowerCase();
    if (paths.some((p) => p.toLowerCase() === lf)) continue;
    const named = paths.filter((p) => p.toLowerCase().endsWith('.' + lf));
    const k = tool.toLowerCase() + '|' + lf;
    if (named.length && !seen.has(k)) {
      seen.add(k);
      found.push({ code: 'field_not_found', tool, field, named: named.slice(0, 3) });
    }
  }
  return found;
}

/** Fields that carry a message's words (any tool). */
const MESSAGE_FIELD = /(^|\.)(body|htmlbody|message|text|content)$/i;
/** Fields that name who a message goes to: a tool with one of these and a MESSAGE_FIELD sends a message. */
const RECIPIENT_FIELD = /^(to|recipients?|recipient_(email|phone)s?)$/i;

/** Every field a JSON schema accepts, dotted for nested objects; a list's items under the list's own name (as `wrote`). */
export function fieldPathsOf(schema: Record<string, unknown>): string[] {
  const out = new Set<string>();
  const defs = { ...((schema.$defs ?? {}) as Record<string, unknown>), ...((schema.definitions ?? {}) as Record<string, unknown>) };
  const walk = (node: unknown, path: string, depth: number): void => {
    if (!node || typeof node !== 'object' || depth > 8) return;
    const n = node as Record<string, unknown>;
    if (typeof n.$ref === 'string') { const name = n.$ref.split('/').pop()!; walk(defs[name], path, depth + 1); return; }
    for (const k of ['anyOf', 'oneOf', 'allOf'] as const) if (Array.isArray(n[k])) for (const x of n[k] as unknown[]) walk(x, path, depth + 1);
    if (n.items) walk(n.items, path, depth + 1);
    const props = (n.properties ?? {}) as Record<string, unknown>;
    for (const [name, p] of Object.entries(props)) {
      const full = path ? `${path}.${name}` : name;
      out.add(full);
      walk(p, full, depth + 1);
    }
  };
  walk(schema, '', 0);
  return [...out];
}

/** The fields a JSON schema requires, dotted for nested objects; a list counts under its own name. */
export function requiredFieldsOf(schema: Record<string, unknown>, prefix = ''): string[] {
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const req = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  return req.filter((n) => n !== 'workspaceId' && n !== 'workspace_id').flatMap((name) => {
    const p = props[name];
    const path = prefix ? `${prefix}.${name}` : name;
    return p && p.type === 'object' && p.properties ? [path, ...requiredFieldsOf(p, path)] : [path];
  });
}
