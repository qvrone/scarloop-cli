/**
 * The task texts of the model turns, built by code, and the read-back of an answer. This module builds strings only:
 * the orchestrator runs every ACP turn.
 *
 * - `formalizerTask(page)`: ONE page. A header block prints each heading (`H<n>`) and lead-in line (`L<n>`) once; each unit is
 *   `[n] {H<n> L<n>} <span>` and is cited only as `<page>#<n>`. The closed pointer schema (checks, edges, needs, makes, unsure),
 *   the four phase ids, and one worked example on a MADE-UP text. A task over 19,000 characters is never sent: the page is split
 *   at its `## ` headings into parts that each fit, and a part that cannot fit is refused `hb.task_long`.
 * - `repairTask(page, failures)`: only the failing pointers, their refusal ids and their unit texts.
 * - `readerTasks(items)`: the blind reader's batches. Rows and decoys are shuffled with a seeded deterministic shuffle (the seed
 *   is a constant and is returned), given ids `r001…`, and packed into batches under 19,000 characters. The reader never sees
 *   the pointer object, and nothing in a row says whether it is a decoy.
 * - `lastJsonBlock(text)`: the LAST fenced json block of a printed ACP log, or `hb.parse`.
 *
 * A `checksOnly` source gets `SCHEMA_CHECKS_ONLY`, `WORKED_EXAMPLE_CHECKS_ONLY` and a checks-only repair body; the
 * phase-count word is "four" for a four-phase source (GOV.UK, PM²: bytes unchanged) and the number in digits
 * otherwise; a source with `origins` names the page's origin `short` in its tasks and has the fixed reader head
 * `ORIGINS_READER_HEAD`; `readerTasksSeedStep` is the §13 M1 seed step.
 */
import type { HbRefusal, PointerFailure, Rel } from './compile.js';
import { BOUNDS } from './compile.js';
import { phaseId, phaseIdsFor, srcOf, type PageDoc, type PageUnit } from './pages.js';
import type { Phase } from './spans.js';
import { phaseIdOf, type HandbookSource } from './source.js';

/**
 * §3.1: the handbook's name, the page's phase id and the phase-id list come from the page's source config. For
 * `govuk-sm` the task texts are byte for byte (their sha256 values are in `replay/govuk-sm/MANIFEST.json`, checked by
 * `govuk-unchanged.spec.ts`). The phase-count word "four" and the reader's head line are still text: the NASA step
 * changes them with its reader rows.
 */
// §6: a multi-origin source names the page's own origin (`origins[page].short`); every other source its `short`
const handbookOf = (page: PageDoc): string => srcOf(page).origins?.[page.page]?.short ?? srcOf(page).short;
const phaseIdOfPage = (page: PageDoc): string => phaseId(page.page, srcOf(page));
const phaseIdsOfPage = (page: PageDoc): string => phaseIdsFor(srcOf(page)).join(', ');
/** "four" for a source with four phases (GOV.UK, PM²: bytes unchanged), else the number in digits. */
export const phaseCountWord = (src: Pick<HandbookSource, 'phases'>): string => (src.phases.length === 4 ? 'four' : String(src.phases.length));
const phaseCountOfPage = (page: PageDoc): string => phaseCountWord(srcOf(page));
/** §3, §13 M4: does the page's source answer with `checks` and `unsure` only? */
const checksOnlyPage = (page: PageDoc): boolean => srcOf(page).checksOnly === true;

/** §11 minor 1: the pre-check limit of one task (ACP's own limit is 20,000). */
export const TASK_MAX = 19_000;

// ---------------------------------------------------------------------------------------------------------------------------
// the formalizer

const SCHEMA = [
  'Answer with ONE JSON object with exactly these keys (each a list; an empty list is fine):',
  '  "checks":  [ { "span": "<page>#<n>", "phase": "<phase id>" } ]',
  '      the unit is a done-check of the phase: something that must be true before that phase is finished. A check is always',
  "      of THIS page's phase.",
  '  "edges":   [ { "span": "<page>#<n>", "after": "<phase id>", "before": "<phase id>" } ]',
  '      the unit says the `after` phase comes after the `before` phase. The unit\'s OWN text (not its lead-in, not its heading)',
  '      must name both phases, at most 15 words apart.',
  '  "needs":   [ { "span": "<page>#<n>", "phase": "<phase id>", "quote": "<3 to 15 words>" } ]',
  '      the phase needs a thing; the quote names it, copied word for word from the unit (its line or its lead-in). Under a',
  '      lead-in whose last sentence names one other phase ("…move on to beta…"), the need is that phase\'s.',
  '  "makes":   [ { "span": "<page>#<n>", "phase": "<phase id>", "quote": "<3 to 15 words>" } ]',
  "      THIS page's phase produces a thing; the quote names it, copied word for word from the unit.",
  '  "unsure":  [ { "span": "<page>#<n>", "about": "<at most 100 characters>" } ]',
  '      you cannot decide what the unit is.',
  `Limits: at most ${BOUNDS.checks} checks, ${BOUNDS.edges} edges, ${BOUNDS.needs} needs, ${BOUNDS.makes} makes, ${BOUNDS.unsure} unsure.`,
  '',
  'Rules:',
  '- You only point. Never write rule text: code copies the words from the page.',
  '- Cite a unit ONLY as <page>#<n>, with a number from the list below. Headings and lead-in lines are not cited by their H or L id.',
  '- Copy every quote exactly as printed, including curly apostrophes (’); only the spaces may differ.',
  '- Every list item under a lead-in that says when a phase is finished, or what you need before moving on, must appear in',
  '  checks, needs or unsure.',
  '- An optional example ("could", "for example", "things like") is not a check.',
].join('\n');

/** A made-up page (never a real page sentence): its phase ids `ex.sketch` and `ex.paint` exist only in the example. */
export const WORKED_EXAMPLE = [
  'Worked example (a MADE-UP page about painting a mural, not the handbook; its phase ids ex.sketch and ex.paint are for the',
  'example only):',
  '  H1 ## When the sketch is finished',
  '  L2 = [2] (a lead-in line)',
  '  L5 = [5] (a lead-in line)',
  '  [2] {H1} The mural sketch is finished when:',
  '  [3] {H1 L2} the client has agreed the colours',
  '  [4] {H1} Paint the wall only after the sketch phase is signed off.',
  '  [5] {H1} To move on to paint you’ll need:',
  '  [6] {H1 L5} enough paint for every panel',
  '  [7] {H1} The sketch phase gives you a scale drawing of the wall.',
  '  [8] {H1} You could also show the client some photos.',
  'Its answer:',
  '```json',
  '{ "checks": [ { "span": "sketch#3", "phase": "ex.sketch" } ],',
  '  "edges":  [ { "span": "sketch#4", "after": "ex.paint", "before": "ex.sketch" } ],',
  '  "needs":  [ { "span": "sketch#6", "phase": "ex.paint", "quote": "enough paint for every panel" } ],',
  '  "makes":  [ { "span": "sketch#7", "phase": "ex.sketch", "quote": "a scale drawing of the wall" } ],',
  '  "unsure": [ { "span": "sketch#8", "about": "an optional suggestion, not a requirement" } ] }',
  '```',
].join('\n');

/** §3.1 (pre-registered, fixed before P1): what a check is for a checks-only source, verbatim. */
export const CHECK_DEFINITION =
  'A check is a sentence that tells the builder what the service must or should do or have (must, should, shall, required, an imperative such as "Store ...", "Use ...", "Do not ...", or "we recommend"). A definition, a description of how a product works, an example, a benefit and a product advert are not checks.';

/**
 * §3, §13 M4: the schema of a `checksOnly` source: the keys "checks" and "unsure" only, the §3.1 definition verbatim,
 * and a check is always of THIS page's phase. It names no other key (the GOV.UK and PM² `SCHEMA` is unchanged).
 */
export const SCHEMA_CHECKS_ONLY = [
  'Answer with ONE JSON object with exactly these keys (each a list; an empty list is fine):',
  '  "checks":  [ { "span": "<page>#<n>", "phase": "<phase id>" } ]',
  "      the unit is a check of this page's phase. A check is always of THIS page's phase.",
  '  "unsure":  [ { "span": "<page>#<n>", "about": "<at most 100 characters>" } ]',
  '      you weighed the unit as a check and cannot decide.',
  'There is no other key.',
  `Limits: at most ${BOUNDS.checks} checks, ${BOUNDS.unsure} unsure.`,
  '',
  CHECK_DEFINITION,
  '',
  'Rules:',
  '- You only point. Never write rule text: code copies the words from the page.',
  '- Cite a unit ONLY as <page>#<n>, with a number from the list below. Headings and lead-in lines are not cited by their H or L id.',
  '- An optional example ("could", "for example", "things like") is not a check.',
  '- Never list a unit in "unsure" only because it is not a check: a unit that is plainly not a check is left out.',
].join('\n');

/** §13 M4: a made-up page (never a real page sentence) whose answer has "checks" and "unsure" only. */
export const WORKED_EXAMPLE_CHECKS_ONLY = [
  'Worked example (a MADE-UP page about a bicycle-hire service, not a reference page; its phase id ex.bikes is for the example',
  'only):',
  '  H1 ## Looking after the hire bikes',
  '  L4 = [4] (a lead-in line)',
  '  [2] {H1} A hire bike is a bicycle that a member unlocks with a code.',
  '  [3] {H1} Check the brakes of every hire bike before it goes back on the street.',
  '  [4] {H1} For each hire bike the service must keep:',
  '  [5] {H1 L4} the date of its last repair',
  '  [6] {H1} Riders tell us the new saddles feel far softer.',
  '  [7] {H1} A hire bike could, for example, carry a small basket.',
  '  [8] {H1} Bikes are sometimes painted in seasonal colours by the depot team.',
  'Its answer:',
  '```json',
  '{ "checks": [ { "span": "bikes#3", "phase": "ex.bikes" }, { "span": "bikes#5", "phase": "ex.bikes" } ],',
  '  "unsure": [ { "span": "bikes#8", "about": "it may be a rule of the depot or only a description" } ] }',
  '```',
].join('\n');

const ANSWER_RULE = 'End your reply with ONE fenced ```json block holding the object: it must be the LAST thing in your reply. Use no file and no tool.';

/** One unit line: `[n] {H<n> L<n>} <span>`. */
export const unitLine = (u: PageUnit): string => `[${u.n}] {${[u.sectionId === null ? '' : `H${u.sectionId}`, u.leadInId === null ? '' : `L${u.leadInId}`].filter((x) => x !== '').join(' ')}} ${u.span}`;

function taskText(page: PageDoc, units: readonly PageUnit[], part: { i: number; of: number }): string {
  const headIds = [...new Set(units.map((u) => u.sectionId).filter((x): x is number => x !== null))].sort((a, b) => a - b);
  const leadIds = [...new Set(units.map((u) => u.leadInId).filter((x): x is number => x !== null))].sort((a, b) => a - b);
  const header = [
    ...headIds.map((h) => `H${h} ## ${page.headings.get(h) ?? ''}`),
    // a lead-in line is itself made of units, so its words are printed once, in those units; the header only names them
    ...leadIds.map((l) => `L${l} = ${(page.leadIns.get(l)?.spans ?? [l]).map((n) => `[${n}]`).join(' ')} (a lead-in line; its list items name it)`),
  ];
  return [
    `You point at units of ONE page of the ${handbookOf(page)}: "${page.title}" (page "${page.page}", its phase id "${phaseIdOfPage(page)}")${part.of > 1 ? `, part ${part.i} of ${part.of}` : ''}.`,
    `The ${phaseCountOfPage(page)} phase ids: ${phaseIdsOfPage(page)}.`,
    '',
    checksOnlyPage(page) ? SCHEMA_CHECKS_ONLY : SCHEMA,
    '',
    checksOnlyPage(page) ? WORKED_EXAMPLE_CHECKS_ONLY : WORKED_EXAMPLE,
    '',
    `Headings and lead-in lines of this page (printed once; the units below refer to them by id):`,
    ...header,
    '',
    `Units (cite as ${page.page}#<n>):`,
    ...units.map(unitLine),
    '',
    ANSWER_RULE,
  ].join('\n') + '\n';
}

export type FormalizerTasks =
  | { status: 'ok'; page: Phase; tasks: string[]; sizes: number[] }
  | { status: 'refused'; page: Phase; refusals: HbRefusal[]; sizes: number[] };

/**
 * The split rule: one part when the whole fits; else the units are cut at their section headings (units before the
 * first heading are group 0, then one group per section) and packed greedily, a group joining the current part while
 * the part's text (measured as "part 9 of 9") stays under the limit.
 */
function splitAtHeadings(units: readonly PageUnit[], text: (us: readonly PageUnit[], part: { i: number; of: number }) => string, max: number): PageUnit[][] {
  if (text(units, { i: 1, of: 1 }).length <= max) return [[...units]];
  const groups: PageUnit[][] = [];
  let cur: PageUnit[] = [];
  let sec: number | null | undefined;
  for (const u of units) {
    if (sec !== undefined && u.sectionId !== sec && u.kind !== 'heading') { groups.push(cur); cur = []; }
    sec = u.sectionId;
    cur.push(u);
  }
  if (cur.length) groups.push(cur);
  const parts: PageUnit[][] = [];
  let acc: PageUnit[] = [];
  for (const g of groups) {
    const tryAcc = [...acc, ...g];
    if (acc.length && text(tryAcc, { i: 9, of: 9 }).length > max) { parts.push(acc); acc = [...g]; } else acc = tryAcc;
  }
  if (acc.length) parts.push(acc);
  return parts;
}

/** The formalizer task(s) of one page: one task when it fits, else parts split at `## ` headings; `hb.task_long` when a part cannot fit. */
export function formalizerTask(page: PageDoc, max: number = TASK_MAX): FormalizerTasks {
  const whole = taskText(page, page.units, { i: 1, of: 1 });
  if (whole.length <= max) return { status: 'ok', page: page.page, tasks: [whole], sizes: [whole.length] };
  const parts = splitAtHeadings(page.units, (us, part) => taskText(page, us, part), max);
  const tasks = parts.map((p, i) => taskText(page, p, { i: i + 1, of: parts.length }));
  const sizes = tasks.map((t) => t.length);
  const long = tasks.map((t, i) => ({ t, i })).filter((x) => x.t.length > max);
  if (long.length) return { status: 'refused', page: page.page, sizes, refusals: long.map((x) => ({ id: 'hb.task_long', where: `${page.page} part ${x.i + 1}`, detail: `the task is ${x.t.length} characters, over ${max}, and one heading's units cannot be split further` })) };
  return { status: 'ok', page: page.page, tasks, sizes };
}

// ---------------------------------------------------------------------------------------------------------------------------
// §12.4 / §12.8: the formalizer parts of a PDF source (one page doc; turns are 3.2, then each phase chapter)

/** One formalizer part of a PDF source: its number i (1..N over all turns, in turn order), its turn and its units. */
export interface PdfPart {
  i: number;
  /** The turn: `edges` (section range 3.2) or the phase name of a chapter. */
  turn: string;
  /** The turn's heading line ("3.2 The PM² Lifecycle", "6 Planning Phase"). */
  title: string;
  /** The chapter's phase id; null for the edges-only turn. */
  phase: PhaseIdStr | null;
  /** The part within its turn. */
  part: { i: number; of: number };
  units: PageUnit[];
  task: string;
  size: number;
}
type PhaseIdStr = string;

export type PdfFormalizerParts =
  | { status: 'ok'; parts: PdfPart[]; sizes: number[] }
  | { status: 'refused'; parts: PdfPart[]; refusals: HbRefusal[]; sizes: number[] };

/** §12.8: the schema with "this chapter's phase" (never "this page's phase"); the GOV.UK `SCHEMA` is unchanged. */
const SCHEMA_PDF = SCHEMA.replace(/THIS page's phase/g, "THIS chapter's phase");

/** §12.8: what is new for a PDF source, said in the task text. */
const PDF_RULES_EDGES = [
  '- This section is for edges only: cite its units in "edges" (or "unsure"), never as a check, a need or a make. A unit here has',
  '  no phase of its own.',
];
const PDF_RULES_CHAPTER = [
  '- Every sentence of a Phase Gate section (a heading that starts "Phase Gate") must appear in checks, needs or unsure.',
  '- An item under a short label (such as "Inputs" or "Outputs") may be quoted whole when it is 2 words. Copy only its words:',
  '  never copy a tick or any symbol after them.',
  '- A list item under a short label (such as "Inputs" or "Outputs") that names two artefacts joined by "and" is unsure as a',
  '  need or make. This is about list items only: a sentence that names two artefacts can still be a check.',
];
const PDF_RULE_UNSURE = `- "unsure" is for a unit you weighed as a rule and could not decide, at most ${BOUNDS.unsure} per answer; never list a unit only because it is not a rule.`;

function pdfTaskText(doc: PageDoc, turn: { title: string; phase: string | null }, units: readonly PageUnit[], part: { i: number; of: number }): string {
  const headIds = [...new Set(units.map((u) => u.sectionId).filter((x): x is number => x !== null))].sort((a, b) => a - b);
  const leadIds = [...new Set(units.map((u) => u.leadInId).filter((x): x is number => x !== null))].sort((a, b) => a - b);
  const partNote = part.of > 1 ? `, part ${part.i} of ${part.of}` : '';
  const head = turn.phase === null
    ? `You point at units of ONE section of the ${handbookOf(doc)}: "${turn.title}" (page "${doc.page}"; this section is for edges only)${partNote}.`
    : `You point at units of ONE chapter of the ${handbookOf(doc)}: "${turn.title}" (page "${doc.page}", this chapter's phase id "${turn.phase}")${partNote}.`;
  return [
    head,
    `The ${phaseCountOfPage(doc)} phase ids: ${phaseIdsOfPage(doc)}.`,
    '',
    SCHEMA_PDF,
    ...(turn.phase === null ? PDF_RULES_EDGES : PDF_RULES_CHAPTER),
    PDF_RULE_UNSURE,
    '',
    WORKED_EXAMPLE,
    '',
    `Headings and lead-in lines of this ${turn.phase === null ? 'section' : 'chapter'} (printed once; the units below refer to them by id):`,
    ...headIds.map((h) => `H${h} ## ${doc.headings.get(h) ?? ''}`),
    ...leadIds.map((l) => `L${l} = ${(doc.leadIns.get(l)?.spans ?? [l]).map((n) => `[${n}]`).join(' ')} (a lead-in line; its list items name it)`),
    '',
    `Units (cite as ${doc.page}#<n>):`,
    ...units.map(unitLine),
    '',
    ANSWER_RULE,
  ].join('\n') + '\n';
}

/** §12.4: the turns of a PDF source, in order: section range 3.2 (its `edgeOnly` units), then each phase chapter's in-kind non-table units. */
export function pdfTurns(doc: PageDoc): Array<{ turn: string; title: string; phase: string | null; units: PageUnit[] }> {
  const src = srcOf(doc);
  const cfg = src.pdf;
  if (cfg === undefined || doc.pdf === undefined) throw new Error(`pdfTurns: ${src.id} is not a PDF source`);
  const range = cfg.edgeOnlyRange;
  const rangeHead = [...doc.headings.values()].find((h) => h.startsWith(`${range} `)) ?? range;
  const edges = doc.units.filter((u) => u.pdf !== undefined && u.pdf.edgeOnly && !u.pdf.table);
  const out = [{ turn: 'edges', title: rangeHead.trim(), phase: null as string | null, units: edges }];
  doc.pdf.chapters.forEach((c) => {
    const units = doc.units.filter((u) => u.pdf !== undefined && u.pdf.phase === c.phase && !u.pdf.table && !u.pdf.edgeOnly);
    out.push({ turn: c.phase, title: doc.text.slice(c.span.start, c.span.end).trim(), phase: phaseIdOf(src, c.phase), units });
  });
  return out;
}

/**
 * §12.4: the N formalizer parts of a PDF source, numbered 1..N in turn order, each split by the rule under the limit.
 * A part over the limit (one section's units cannot be split further) is refused `hb.task_long`; nothing is sent
 * then.
 */
export function pdfFormalizerParts(doc: PageDoc, max: number = TASK_MAX): PdfFormalizerParts {
  const parts: PdfPart[] = [];
  for (const t of pdfTurns(doc)) {
    if (t.units.length === 0) continue;
    const text = (us: readonly PageUnit[], part: { i: number; of: number }): string => pdfTaskText(doc, t, us, part);
    const split = splitAtHeadings(t.units, text, max);
    split.forEach((us, j) => {
      const part = { i: j + 1, of: split.length };
      const task = text(us, part);
      parts.push({ i: parts.length + 1, turn: t.turn, title: t.title, phase: t.phase, part, units: us, task, size: task.length });
    });
  }
  const sizes = parts.map((p) => p.size);
  const long = parts.filter((p) => p.size > max);
  if (long.length) return { status: 'refused', parts, sizes, refusals: long.map((p) => ({ id: 'hb.task_long', where: `${doc.page} part ${p.i}`, detail: `the task is ${p.size} characters, over ${max}, and one heading's units cannot be split further` })) };
  return { status: 'ok', parts, sizes };
}

/** The body of a repair task. */
function repairBody(page: PageDoc, head: string, failures: readonly PointerFailure[]): string {
  // §13 M4: a checks-only source's repair lists only checks and unsure (the GOV.UK and PM² body is unchanged)
  const only = checksOnlyPage(page);
  const lines: string[] = only ? [
    head,
    'Code refused the pointers below. Replace ONLY these pointers (leave one out to drop it), with the same schema:',
    'checks {span, phase}; unsure {span, about}. This source has no other list: a pointer in any other list is dropped by leaving it out.',
    `The ${phaseCountOfPage(page)} phase ids: ${phaseIdsOfPage(page)}. Cite a unit only as ${page.page}#<n>.`,
    CHECK_DEFINITION,
    '',
  ] : [
    head,
    'Code refused the pointers below. Replace ONLY these pointers (leave one out to drop it), with the same schema:',
    'checks {span, phase}; edges {span, after, before}; needs {span, phase, quote}; makes {span, phase, quote}; unsure {span, about}.',
    `The ${phaseCountOfPage(page)} phase ids: ${phaseIdsOfPage(page)}. Cite a unit only as ${page.page}#<n>. Copy quotes word for word.`,
    '',
  ];
  failures.forEach((f, i) => {
    lines.push(`Refused pointer ${i + 1}, in "${f.list}": ${JSON.stringify(f.pointer)}`);
    for (const r of f.refusals) lines.push(`  refused: ${r.id}: ${r.detail}`);
    const n = typeof f.pointer === 'object' && f.pointer !== null ? (f.pointer as Record<string, unknown>).span : undefined;
    const m = typeof n === 'string' ? /#([1-9][0-9]*)$/.exec(n) : null;
    const u = m === null ? undefined : page.unitByN.get(Number(m[1]));
    if (u !== undefined) {
      if (u.section !== null) lines.push(`  section: ${u.section}`);
      if (u.leadIn !== null) lines.push(`  lead-in: ${u.leadIn}`);
      lines.push(`  unit ${page.page}#${u.n}: ${u.span}`);
    } else lines.push('  (the span names no unit of this page)');
    lines.push('');
  });
  lines.push(only ? 'Answer with ONE JSON object with the keys checks, unsure, holding only the replacements.' : 'Answer with ONE JSON object with the keys checks, edges, needs, makes, unsure, holding only the replacements.');
  lines.push(ANSWER_RULE);
  return lines.join('\n') + '\n';
}

/** §3.6: a repair turn gets ONLY the failing pointers, their refusal ids and the unit texts, and returns replacements for those. */
export const repairTask = (page: PageDoc, failures: readonly PointerFailure[]): string =>
  repairBody(page, `A repair of your earlier answer for the page "${page.title}" (page "${page.page}", phase id "${phaseIdOfPage(page)}").`, failures);

/** §12.4: the repair task of part i of a PDF source. */
export const pdfRepairTask = (doc: PageDoc, part: Pick<PdfPart, 'i' | 'title' | 'phase'>, failures: readonly PointerFailure[]): string =>
  repairBody(doc, part.phase === null
    ? `A repair of your earlier answer for part ${part.i}, the section "${part.title}" of the ${handbookOf(doc)} (page "${doc.page}"; edges only).`
    : `A repair of your earlier answer for part ${part.i}, the chapter "${part.title}" of the ${handbookOf(doc)} (page "${doc.page}", this chapter's phase id "${part.phase}").`, failures);

// ---------------------------------------------------------------------------------------------------------------------------
// the open-end pointer turn

/** §12.1 E3: the question of the open-end turn, word for word, for the page's own phase. */
export const openEndQuestion = (page: Phase): string =>
  `Point at the ONE unit of this page that says work on the service continues during the ${page} phase, or answer none.`;

export type OpenEndTask = { status: 'ok'; page: Phase; task: string; size: number } | { status: 'refused'; page: Phase; refusals: HbRefusal[]; size: number };

/**
 * ONE small turn on one page (the orchestrator gives it the last page, live, in a fresh folder). The units are
 * printed as in the formalizer task; the answer is `{ "open_end": "<page>#<n>" }` or `{ "open_end": null }`, in one
 * fenced json block, the last thing in the reply. A task over the limit is never sent (`hb.task_long`).
 */
export function openEndTask(page: PageDoc, max: number = TASK_MAX): OpenEndTask {
  const headIds = [...new Set(page.units.map((u) => u.sectionId).filter((x): x is number => x !== null))].sort((a, b) => a - b);
  const leadIds = [...new Set(page.units.map((u) => u.leadInId).filter((x): x is number => x !== null))].sort((a, b) => a - b);
  const task = [
    `You point at ONE unit of ONE page of the ${handbookOf(page)}: "${page.title}" (page "${page.page}", its phase id "${phaseIdOfPage(page)}").`,
    '',
    openEndQuestion(page.page),
    '',
    'Answer with ONE JSON object with exactly one key, "open_end":',
    `  { "open_end": "${page.page}#<n>" }   the unit that says it, with a number from the list below;`,
    '  { "open_end": null }   when no unit of this page says it.',
    '',
    'Rules:',
    '- You only point. Never write rule text: code copies the words from the page.',
    `- Cite a unit ONLY as ${page.page}#<n>. Headings and lead-in lines are not cited by their H or L id.`,
    '- Point at a unit only when its own words say the work continues during this phase; otherwise answer null.',
    '',
    'Headings and lead-in lines of this page (printed once; the units below refer to them by id):',
    ...headIds.map((h) => `H${h} ## ${page.headings.get(h) ?? ''}`),
    ...leadIds.map((l) => `L${l} = ${(page.leadIns.get(l)?.spans ?? [l]).map((n) => `[${n}]`).join(' ')} (a lead-in line; its list items name it)`),
    '',
    `Units (cite as ${page.page}#<n>):`,
    ...page.units.map(unitLine),
    '',
    ANSWER_RULE,
  ].join('\n') + '\n';
  if (task.length > max) return { status: 'refused', page: page.page, size: task.length, refusals: [{ id: 'hb.task_long', where: `${page.page} open-end`, detail: `the open-end task is ${task.length} characters, over ${max}` }] };
  return { status: 'ok', page: page.page, task, size: task.length };
}

// ---------------------------------------------------------------------------------------------------------------------------
// the blind reader

/** One reader row before it is numbered: a compiled row (`role: 'row'`) or a decoy made by code that must get "no". */
export interface ReaderItem {
  /** A stable key (the compiled row's ref, or the decoy's own key); the shuffle sorts by it first. */
  key: string;
  role: 'row' | 'decoy';
  /** For a decoy: which kind (`edge_reversed`, `must_not_check`, `need_wrong_phase`); '' for a row. */
  why: string;
  rel: Rel;
  page: Phase;
  n: number;
  /** The whole row as the reader sees it: "On the page '<title>': <template>". */
  text: string;
  /** The compiled row's ref, or null for a decoy. */
  ref: string | null;
}
export interface ReaderBatchRow extends ReaderItem { rowId: string }
export interface ReaderBatch { k: number; task: string; rows: ReaderBatchRow[] }
/**
 * `seed` is the seed the plan was shuffled with. §13 M1: a plan built with the seed step (`readerSeedStep`) also has
 * `refusals` (empty when every batch has a decoy; `hb.reader_batch_no_decoy` when no seed in the range works). A plan
 * without the step has no `refusals` key, so the GOV.UK and PM² plans are the objects.
 */
export interface ReaderPlan { seed: number; batches: ReaderBatch[]; refusals?: HbRefusal[] }

/** The recorded seed of the reader shuffle (a constant, so a replay rebuilds the same rows, ids and batches). */
export const READER_SEED = 20261124;

/** mulberry32: a small deterministic generator. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seededShuffle<T>(xs: readonly T[], seed: number): T[] {
  const out = [...xs];
  const rand = seededRandom(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const t = out[i]!; out[i] = out[j]!; out[j] = t;
  }
  return out;
}

const READER_HEAD = [
  'You are a careful, independent reader of the GOV.UK Service Manual.',
  'Each row below names a page, then states one rule and quotes the handbook text the rule is said to come from. The page is',
  'given: do not judge which page the text is on. Judge only whether the quoted text says the relation the rule states.',
  'For each row answer:',
  '- "yes": the quoted text itself says this, as a requirement or a plain statement (not an optional example or a possibility);',
  '- "no": the text does not say it, says something else, or says it the other way round;',
  '- "unclear": you cannot tell from the quoted text alone.',
  'Use no file, no tool and no other page: the rows are all you need.',
].join('\n');
const READER_TAIL = [
  'End your reply with ONE fenced ```json block, the LAST thing in your reply, mapping EVERY row id above to "yes", "no" or',
  '"unclear", for example { "r001": "yes", "r002": "no" }.',
].join('\n');

/** §12.5: the reader head of a PDF source names its `short`, and each row names a section (the GOV.UK head is unchanged). */
export const pdfReaderHead = (short: string): string => [
  `You are a careful, independent reader of the ${short}.`,
  'Each row below names a section, then states one rule and quotes the handbook text the rule is said to come from. The section',
  'is given: do not judge which section the text is in. Judge only whether the quoted text says the relation the rule states.',
  'For each row answer:',
  '- "yes": the quoted text itself says this, as a requirement or a plain statement (not an optional example or a possibility);',
  '- "no": the text does not say it, says something else, or says it the other way round;',
  '- "unclear": you cannot tell from the quoted text alone.',
  'Use no file, no tool and no other text: the rows are all you need.',
].join('\n');

/**
 * §6: the reader head of a multi-origin source (`origins`). The rows of one batch come from several origins, so the
 * head names none; each row names its origin's short. Fixed text: it never says "GOV.UK Service Manual".
 */
export const ORIGINS_READER_HEAD = [
  'You are a careful, independent reader of the reference pages named in each row.',
  'Each row below names a reference source and a section or page of it, then quotes its text and states what the text is said to',
  'tell the builder. The source is given: do not judge where the text comes from. Judge only whether the quoted text itself says',
  'what the row states.',
  'For each row answer:',
  '- "yes": the quoted text itself says this, as a requirement or a recommendation (not an optional example, a definition, a',
  '  description of how a product works, a benefit or an advert);',
  '- "no": the text does not say it, or says something else;',
  '- "unclear": you cannot tell from the quoted text alone.',
  'Use no file, no tool and no other text: the rows are all you need.',
].join('\n');

const readerTask = (rows: readonly ReaderBatchRow[], k: number, of: number, head: string = READER_HEAD): string =>
  [head, '', `Rows (batch ${k} of ${of}):`, ...rows.map((r) => `${r.rowId}: ${r.text}`), '', READER_TAIL].join('\n') + '\n';

/** The reader batches: sorted by key, shuffled with the seed, numbered, packed under the task limit. `head` absent: head. */
export function readerTasks(items: readonly ReaderItem[], seed: number = READER_SEED, max: number = TASK_MAX, head: string = READER_HEAD): ReaderPlan {
  const sorted = [...items].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const rows: ReaderBatchRow[] = seededShuffle(sorted, seed).map((x, i) => ({ ...x, rowId: `r${String(i + 1).padStart(3, '0')}` }));
  const packs: ReaderBatchRow[][] = [];
  let acc: ReaderBatchRow[] = [];
  for (const r of rows) {
    if (acc.length && readerTask([...acc, r], 99, 99, head).length > max) { packs.push(acc); acc = []; }
    acc.push(r);
  }
  if (acc.length) packs.push(acc);
  return { seed, batches: packs.map((p, i) => ({ k: i + 1, rows: p, task: readerTask(p, i + 1, packs.length, head) })) };
}

/** §12.5: a batch that holds no decoy is refused `hb.reader_batch_no_decoy` (a harness fault: report it, never reshuffle by hand). */
export function readerBatchNoDecoy(plan: ReaderPlan): HbRefusal[] {
  return plan.batches.filter((b) => !b.rows.some((r) => r.role === 'decoy')).map((b) => ({ id: 'hb.reader_batch_no_decoy', where: `reader batch ${b.k}`, detail: `batch ${b.k} (${b.rows.length} rows) holds no decoy, so a reader that answers "yes" to everything would pass it (a harness fault: report it; do not reshuffle by hand)` }));
}

/** §13 M1: how many seeds the step tries (`READER_SEED` .. `READER_SEED + 63`). */
export const READER_SEED_RANGE = 64;

/**
 * §13 M1, the seed step: a pure function of the reader items. The plan is `readerTasks` at the SMALLEST seed s in
 * `READER_SEED` .. `READER_SEED + range - 1` for which every batch holds a decoy; `seed` is s and `refusals` is [].
 * When the items hold fewer decoys than the `READER_SEED` plan has batches, or no seed in the range works, the plan
 * is the `READER_SEED` plan with the refusal `hb.reader_batch_no_decoy` (a harness fault: report it). Never read from
 * a manifest: replay recomputes it.
 */
export function readerTasksSeedStep(items: readonly ReaderItem[], head: string = READER_HEAD, max: number = TASK_MAX, range: number = READER_SEED_RANGE): ReaderPlan {
  const first = readerTasks(items, READER_SEED, max, head);
  const decoys = items.filter((x) => x.role === 'decoy').length;
  const refused = (detail: string): ReaderPlan => ({ ...first, refusals: [{ id: 'hb.reader_batch_no_decoy', where: 'reader plan', detail }] });
  if (decoys < first.batches.length) return refused(`the plan holds ${decoys} decoys for ${first.batches.length} batches, so some batch has no decoy at any seed (a harness fault: report it)`);
  for (let s = READER_SEED; s < READER_SEED + range; s++) {
    const plan = s === READER_SEED ? first : readerTasks(items, s, max, head);
    if (readerBatchNoDecoy(plan).length === 0) return { ...plan, refusals: [] };
  }
  return refused(`no seed in ${READER_SEED}..${READER_SEED + range - 1} gives every batch a decoy (${decoys} decoys, ${first.batches.length} batches; a harness fault: report it)`);
}

/** §12.1 E4: one open-end reader row (the pointed row, or its decoy that must get "no"). */
export interface OpenEndReaderItem {
  key: string;
  role: 'row' | 'decoy';
  /** For the decoy: `open_end_edge_unit`; '' for the row. */
  why: string;
  page: Phase;
  n: number;
  text: string;
}
export interface OpenEndReaderRow extends OpenEndReaderItem { rowId: string }
export interface OpenEndReaderBatch { k: number; task: string; rows: OpenEndReaderRow[] }
export interface OpenEndReaderPlan { seed: number; batch: OpenEndReaderBatch }

/** §12.1 E4: the open-end row ids, `o001` and `o002`, never `r…`, so the main plan's ids and batches are untouched. */
export const OPEN_END_ROW_IDS = Object.freeze(['o001', 'o002'] as const);

const OPEN_END_READER_TAIL = [
  'End your reply with ONE fenced ```json block, the LAST thing in your reply, mapping EVERY row id above to "yes", "no" or',
  '"unclear", for example { "o001": "yes", "o002": "no" }.',
].join('\n');

/** The open-end reader batch: its OWN plan, one batch of two rows, sorted by key then shuffled with `READER_SEED`. */
export function openEndReaderTasks(items: readonly [OpenEndReaderItem, OpenEndReaderItem], seed: number = READER_SEED): OpenEndReaderPlan {
  const sorted = [...items].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const rows: OpenEndReaderRow[] = seededShuffle(sorted, seed).map((x, i) => ({ ...x, rowId: OPEN_END_ROW_IDS[i]! }));
  const task = [READER_HEAD, '', 'Rows (batch 1 of 1):', ...rows.map((r) => `${r.rowId}: ${r.text}`), '', OPEN_END_READER_TAIL].join('\n') + '\n';
  return { seed, batch: { k: 1, task, rows } };
}

// ---------------------------------------------------------------------------------------------------------------------------
// reading an answer back

export type JsonBlock = { status: 'ok'; value: unknown } | { status: 'refused'; refusal: HbRefusal };

/** §10 N-M6 and §11 minor 2: the LAST fenced json block of a printed ACP log (terminal colour codes removed), parsed. */
export function lastJsonBlock(text: string): JsonBlock {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r\n/g, '\n');
  let last: string | null = null;
  for (const m of clean.matchAll(/```json[^\n]*\n([\s\S]*?)```/gi)) last = m[1]!;
  if (last === null) return { status: 'refused', refusal: { id: 'hb.parse', where: 'answer', detail: 'the reply has no fenced json block' } };
  try {
    return { status: 'ok', value: JSON.parse(last) as unknown };
  } catch (e) {
    return { status: 'refused', refusal: { id: 'hb.parse', where: 'answer', detail: `the last json block does not parse (${(e as Error).message})` } };
  }
}
