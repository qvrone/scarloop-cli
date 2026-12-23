/**
 * The EPF link audit. An `epf` candidate is a skeleton made BY CODE from the EPF library's names and links; this file
 * checks, at S4, that every link the compiled rows state is one the library states, and that every row says where in
 * the library it comes from. It never trusts the record: the key map is recomputed from the library port alone
 * (`epfKeys` over the tasks the port returns), and the keys of the rows are read back from the COMPILED rows with the
 * candidate's fact prefix stripped. `epf.task_unknown` a step names no library task, or a task the library does not
 * have; `epf.link_not_in_source` a `needs`, `makes` or `external` key that is not a link of the library (or has no
 * fact prefix); `epf.provenance_missing` a row that is not a `catalogue` row of the library's source entry, or whose
 * locator is not the
 *                             library locator of the step that owns it (or, for a row about the whole candidate, of its first step).
 * `slug` and `epfKeys` live here so the mapper and the audit share ONE key rule; the mapper cannot redefine it.
 * Pure: no model, no network, no clock.
 */
import { createHash } from 'node:crypto';
import type { KnowledgeRow, KnowledgeSet, SourceEntry } from '../project-reasoner/schema.js';
import { candidateInfo, type FRecord } from './candidate.js';

/** One task of the library as the port gives it: its MANDATORY needs only, and what it produces. */
export interface EpfTaskLinks {
  id: string;
  name: string;
  locator: string;
  needs: { id: string; name: string }[];
  produces: { id: string; name: string }[];
}
/** The library, read one task at a time by its guid; null when the library has no such task. */
export type EpfLinksPort = (taskGuid: string) => EpfTaskLinks | null;
/** Where an `epf` candidate's rows come from: the source entry, each step's library locator (by label), the locator of the whole candidate, and each step's task guid (by label). */
export interface EpfProvenance { entry: SourceEntry; locators: Record<string, string>; whole: string; taskOf: Record<string, string> }
/** The candidate-wide key map: artifact guid to its key, and for an in-out work product its `_updated` key. */
export interface EpfKeys { base: Map<string, string>; updated: Map<string, string> }
export interface EpfAuditInput {
  /** The draft id (the fact prefix is `candidateInfo(id).factPrefix`). */
  id: string;
  f: FRecord;
  /** The compiled rows of the candidate (what S2 made). */
  ks: KnowledgeSet;
  kind: string;
  provenance: EpfProvenance;
  links: EpfLinksPort;
}
export interface EpfFinding { rule: string; detail: string }

export const SLUG_CHARS = 40;
const sha256hex = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex');
/** The first 4 hex characters of the sha256 of a guid's text (EPF guids are not hex themselves). */
export const h4 = (guid: string): string => sha256hex(guid).slice(0, 4);

/** NFKC, lower case, every run outside a-z0-9 becomes `_`, `_` trimmed from both ends, `w_` in front unless it starts with a letter, cut to 40. */
export function slug(name: string): string {
  const s = name.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return (/^[a-z]/.test(s) ? s : `w_${s}`).slice(0, SLUG_CHARS);
}

/**
 * The candidate-wide key map. `base(g)` = slug(name); `updated(g)` = slug(name) cut to 32 + `_updated`, for every
 * work product some task of the candidate has as a mandatory need AND as a product. A key shared by two DIFFERENT
 * guids is replaced for all of them: a base key by slug cut to 35 + `_` + h4(g), an updated key by slug cut to 27 +
 * `_updated_` + h4(g).
 */
export function epfKeys(tasks: readonly EpfTaskLinks[]): EpfKeys {
  const names = new Map<string, string>();
  const inOut = new Set<string>();
  for (const t of tasks) {
    for (const w of [...t.needs, ...t.produces]) if (!names.has(w.id)) names.set(w.id, w.name);
    const needIds = new Set(t.needs.map((w) => w.id));
    for (const p of t.produces) if (needIds.has(p.id)) inOut.add(p.id);
  }
  const base = new Map<string, string>();
  const updated = new Map<string, string>();
  for (const [g, name] of names) base.set(g, slug(name));
  for (const g of inOut) updated.set(g, `${slug(names.get(g)!).slice(0, 32)}_updated`);
  const owners = new Map<string, Set<string>>();
  const own = (key: string, g: string): void => { const s = owners.get(key) ?? new Set<string>(); s.add(g); owners.set(key, s); };
  for (const [g, k] of base) own(k, g);
  for (const [g, k] of updated) own(k, g);
  const shared = (k: string): boolean => (owners.get(k)?.size ?? 0) > 1;
  for (const [g, k] of [...base]) if (shared(k)) base.set(g, `${slug(names.get(g)!).slice(0, 35)}_${h4(g)}`);
  for (const [g, k] of [...updated]) if (shared(k)) updated.set(g, `${slug(names.get(g)!).slice(0, 27)}_updated_${h4(g)}`);
  return { base, updated };
}

/** The step a row belongs to, read from its arguments (null: a row about the whole candidate). */
const STEP_AT_0 = new Set(['phase_of', 'needs', 'makes', 'needs_when', 'phase_when', 'dep', 'retry_cap', 'uses', 'check']);

/** V4: the link audit of one compiled `epf` candidate. Findings in the order: tasks, links, provenance. */
export function auditEpf(a: EpfAuditInput): EpfFinding[] {
  const out: EpfFinding[] = [];
  const info = candidateInfo(a.id);
  const prefix = info.factPrefix ?? '';
  const phaseOf = (label: string): string => `${info.prefix}${label}`;
  const labelOf = new Map(a.f.steps.map((s) => [phaseOf(s.label), s.label]));
  const file = a.ks.kinds.find((k) => k.kind === a.kind);
  const rows: KnowledgeRow[] = file ? file.facts : [];

  // the tasks, from the library alone
  const taskOfLabel = new Map<string, EpfTaskLinks>();
  for (const s of a.f.steps) {
    const guid = Object.prototype.hasOwnProperty.call(a.provenance.taskOf, s.label) ? a.provenance.taskOf[s.label] : undefined;
    const t = guid === undefined ? null : a.links(guid);
    if (!t) { out.push({ rule: 'epf.task_unknown', detail: guid === undefined ? `step ${s.label} names no task of the library` : `step ${s.label} names the task "${guid}", which the library does not have` }); continue; }
    taskOfLabel.set(s.label, t);
  }
  // the other checks need every step's task (its links and its locator): report the unknown tasks alone, not their cascade
  if (out.length > 0) return out;
  const keys = epfKeys([...taskOfLabel.values()]);
  const taskOfPhase = (p: string): EpfTaskLinks | undefined => { const l = labelOf.get(p); return l === undefined ? undefined : taskOfLabel.get(l); };
  const strip = (k: string): string | null => (prefix && k.startsWith(prefix) ? k.slice(prefix.length) : null);
  const baseOf = (ws: readonly { id: string }[]): Set<string> => new Set(ws.map((w) => keys.base.get(w.id)!));
  const link = (detail: string): void => { out.push({ rule: 'epf.link_not_in_source', detail }); };
  const noPrefix = (what: string, k: string): string => `${what} "${k}", which does not start with the candidate's fact prefix "${prefix}", so it is no key of the library`;

  // needs: the base key of a MANDATORY need of that task
  for (const r of rows.filter((x) => x.rel === 'needs')) {
    const t = taskOfPhase(String(r.args[0]));
    if (!t) continue;
    const k = strip(String(r.args[1]));
    if (k === null || !baseOf(t.needs).has(k)) link(k === null ? noPrefix(`step ${String(r.args[0])} needs`, String(r.args[1])) : `step ${String(r.args[0])} needs "${k}", which is not a mandatory input of the library task "${t.name}"`);
  }
  // makes: the base key of a product of that task, or the `_updated` key of a product the task also mandatorily needs
  const makesOf = (t: EpfTaskLinks): Set<string> => {
    const ok = baseOf(t.produces);
    const needIds = new Set(t.needs.map((w) => w.id));
    for (const p of t.produces) if (needIds.has(p.id) && keys.updated.has(p.id)) ok.add(keys.updated.get(p.id)!);
    return ok;
  };
  for (const r of rows.filter((x) => x.rel === 'makes')) {
    const t = taskOfPhase(String(r.args[0]));
    if (!t) continue;
    const k = strip(String(r.args[1]));
    if (k === null || !makesOf(t).has(k)) link(k === null ? noPrefix(`step ${String(r.args[0])} makes`, String(r.args[1])) : `step ${String(r.args[0])} makes "${k}", which the library task "${t.name}" does not produce`);
  }
  // external: the base key of a mandatory need of some step
  const anyNeed = new Set([...taskOfLabel.values()].flatMap((t) => [...baseOf(t.needs)]));
  for (const r of rows.filter((x) => x.rel === 'external')) {
    const k = strip(String(r.args[0]));
    if (k === null || !anyNeed.has(k)) link(k === null ? noPrefix('the outside input', String(r.args[0])) : `the outside input "${k}" is not a mandatory input of any library task of this candidate`);
  }

  // provenance: every row is a catalogue row of the library entry, at the library locator of the step that owns it
  const prov = (detail: string): void => {
    out.push({ rule: 'epf.provenance_missing', detail });
  };
  const first = a.f.steps[0];
  const firstLoc = first ? taskOfLabel.get(first.label)?.locator : undefined;
  if (firstLoc !== undefined && a.provenance.whole !== firstLoc) prov(`the locator of the whole candidate is "${a.provenance.whole}"; the library locator of its first step is "${firstLoc}"`);
  const stepOfCheck = new Map(rows.filter((x) => x.rel === 'check').map((x) => [String(x.args[1]), String(x.args[0])]));
  const firstMaker = new Map<string, string>();
  for (const s of a.f.steps) for (const r of rows) if (r.rel === 'makes' && String(r.args[0]) === phaseOf(s.label) && !firstMaker.has(String(r.args[1]))) firstMaker.set(String(r.args[1]), phaseOf(s.label));
  for (const r of rows) {
    if (r.src.basis !== 'catalogue' || r.src.id !== a.provenance.entry.id) { prov(`row ${r.id} (${r.rel}) is a ${String(r.src.basis)} row of "${String(r.src.id)}", not a catalogue row of the library entry "${a.provenance.entry.id}"`); continue; }
    // the step that owns the row, or null for a row about the whole candidate
    let owner: string | null | undefined;
    if (STEP_AT_0.has(r.rel)) owner = String(r.args[0]);
    else if (r.rel === 'blames') owner = String(r.args[1]);
    else if (r.rel === 'check_when') owner = stepOfCheck.get(String(r.args[0]));
    else if (r.rel === 'goal_of') owner = firstMaker.get(String(r.args[1]));
    else if (r.rel === 'fact_key') owner = firstMaker.get(String(r.args[0])) ?? null;
    else owner = null; // serves, external, need_cap: rows about the whole candidate
    if (owner === null) {
      if (firstLoc !== undefined && r.src.locator !== firstLoc) prov(`row ${r.id} (${r.rel}) is about the whole candidate, so its locator is that of the first step ("${firstLoc}"), not "${r.src.locator}"`);
      continue;
    }
    if (owner === undefined || !labelOf.has(owner)) { prov(`row ${r.id} (${r.rel}) belongs to no step of the candidate`); continue; }
    const t = taskOfPhase(owner);
    if (t === undefined) continue; // the step's task is unknown: reported as epf.task_unknown above
    if (r.src.locator !== t.locator) prov(`row ${r.id} (${r.rel}) of step ${owner} says "${r.src.locator}"; the library locator of its task "${t.name}" is "${t.locator}"`);
  }
  return out;
}
