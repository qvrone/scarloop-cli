import type { ConnectorContract, ConnectorToolContract } from './contract.js';

/**
 * The effect of a write, the third axis beside riskClass and reversibility, and the generic verbs of the request
 * grammar each write serves. Code works out the facts from these declared fields; nothing here decides an action.
 */

/** What a write does to the world. A disclosure is never `retractable` (X10). */
export const WRITE_EFFECTS = ['stage', 'retractable', 'deliver', 'publish', 'destroy'] as const;
export type WriteEffect = (typeof WRITE_EFFECTS)[number];

/** The generic verbs of the §3.4 table, with the effects each may serve. */
export const COMMIT_VERBS = {
  email: ['deliver'],
  send: ['deliver'],
  forward: ['deliver'],
  reply: ['deliver'],
  let_know: ['deliver'],
  tell_assignee: ['deliver'],
  draft: ['stage'],
  comment: ['deliver'],
  post_update: ['deliver'],
  publish: ['publish'],
  delete: ['destroy', 'retractable'],
  empty: ['destroy'],
  archive: ['retractable'],
  press: ['stage', 'retractable', 'deliver', 'publish', 'destroy'],
  submit: ['deliver', 'publish', 'destroy'],
  // §14 decision 4: only publish uses them (stricter); no §3.4 production yields these yet, so `asked` is never
  // derived for them until S2d adds one.
  create: ['publish'],
  update: ['publish'],
} as const satisfies Readonly<Record<string, readonly WriteEffect[]>>;
export type CommitVerb = keyof typeof COMMIT_VERBS;

/**
 * D11's fixed list, as `${connector}.${tool}`: today's tools that move money with no `amount` argument role declared.
 * Money is found by this list as well as by the role, so a missing role never lets a money tool take an effect.
 */
export const MONEY_TOOLS: readonly string[] = Object.freeze([
  'cashfree.create_payment_link',
  'cashfree.create_order',
  'zoho.ZohoBooks_create_invoice',
  'zoho.ZohoBooks_generate_invoice_payment_link',
]);

/** D11: money, never decided: on MONEY_TOOLS, an `amount` argument role, or class high_risk / escalate. */
export function isMoneyOrHighRisk(connectorId: string, toolName: string, tool: ConnectorToolContract): boolean {
  if (MONEY_TOOLS.includes(`${connectorId}.${toolName}`)) return true;
  if (tool.riskClass === 'high_risk' || tool.riskClass === 'escalate') return true;
  return Object.values((tool.argRoles ?? {}) as Readonly<Record<string, unknown>>).includes('amount');
}

/** The fields of a contract tool, in the order their problems are named. */
const A50_FIELDS = ['effect', 'verbs', 'freeze', 'notifies', 'staged'] as const;

const isEffect = (value: unknown): value is WriteEffect => typeof value === 'string' && (WRITE_EFFECTS as readonly string[]).includes(value);
const isVerb = (value: unknown): value is CommitVerb => typeof value === 'string' && Object.hasOwn(COMMIT_VERBS, value);
const stringList = (value: unknown): value is readonly string[] => Array.isArray(value) && value.every((v) => typeof v === 'string');

/** X10: the tool discloses to someone (a recipient, channel or url role, a notifies path, or an egress target). */
function discloses(tool: ConnectorToolContract): boolean {
  const roles = Object.values((tool.argRoles ?? {}) as Readonly<Record<string, unknown>>);
  return roles.includes('recipient') || roles.includes('channel') || roles.includes('url')
    || (Array.isArray(tool.notifies) && tool.notifies.length > 0)
    || (Array.isArray(tool.egressTargets) && tool.egressTargets.length > 0);
}

/** The names a check declares for its fields: each field's label and its argument path. */
function checkFieldNames(tool: ConnectorToolContract): Set<string> {
  const names = new Set<string>();
  for (const f of tool.check?.fields ?? []) {
    if (typeof f?.name === 'string') names.add(f.name);
    if (typeof f?.arg === 'string') names.add(f.arg);
  }
  return names;
}

/** X10-X11 and the field rules: the problems of one tool's fields, [] when consistent. */
export function effectFieldProblems(
  connectorId: string,
  toolName: string,
  tool: ConnectorToolContract,
  all: Readonly<Record<string, ConnectorToolContract>>,
): string[] {
  const at = `${connectorId}.${toolName}`;
  const present = A50_FIELDS.filter((key) => (tool as unknown as Record<string, unknown>)[key] !== undefined);
  if (present.length === 0) return [];
  // (a) A read changes nothing in the world: it has no effect, verb, frozen content, notified people or stage sibling.
  if (tool.riskClass === 'read') return [`${at}: a read tool has no ${present.join(', ')}`];

  const problems: string[] = [];
  const effect: unknown = tool.effect;
  const verbs: unknown = tool.verbs;

  // (b) X11 / D11: money and high-risk tools are never classified.
  if (effect !== undefined && isMoneyOrHighRisk(connectorId, toolName, tool)) {
    problems.push(`${at}: a money or high-risk tool has no effect`);
  }
  // (d) the effect is one of D2's five, served by at least one verb, and every verb serves it.
  if (effect !== undefined && !isEffect(effect)) {
    problems.push(`${at}: effect ${String(effect)} is not one of ${WRITE_EFFECTS.join(', ')}`);
  }
  if (verbs !== undefined && !stringList(verbs)) problems.push(`${at}: verbs must be a list of verb names`);
  const verbList = stringList(verbs) ? verbs : [];
  if (effect !== undefined && verbList.length === 0) {
    problems.push(`${at}: effect ${String(effect)} needs at least one verb it serves`);
  }
  if (effect === undefined && verbs !== undefined) {
    problems.push(`${at}: verbs need an effect to serve`);
  }
  if (new Set(verbList).size !== verbList.length) problems.push(`${at}: verbs name a verb twice`);
  for (const verb of verbList) {
    if (!isVerb(verb)) {
      problems.push(`${at}: verb ${verb} is not a verb of the table`);
    } else if (isEffect(effect) && !(COMMIT_VERBS[verb] as readonly WriteEffect[]).includes(effect)) {
      problems.push(`${at}: verb ${verb} serves ${COMMIT_VERBS[verb].join(', ')}, not ${effect}`);
    }
  }
  // (c) X10: a disclosure is never retractable; what someone has seen cannot be taken back.
  if (effect === 'retractable' && discloses(tool)) {
    problems.push(`${at}: a disclosure is never retractable: it has a recipient, channel, notifies path or egress target`);
  }
  // (e) the frozen content is named by the tool's own check fields or read-back paths.
  const readBack = new Set(stringList(tool.readBack) ? tool.readBack : []);
  const checkNames = checkFieldNames(tool);
  if (tool.freeze !== undefined) {
    const fields: unknown = (tool.freeze as { fields?: unknown } | null)?.fields;
    if (!stringList(fields) || fields.length === 0) {
      problems.push(`${at}: freeze needs a list of content fields`);
    } else {
      for (const field of fields) {
        if (!checkNames.has(field) && !readBack.has(field)) {
          problems.push(`${at}: freeze field ${field} is neither a check field nor a read-back path`);
        }
      }
      // An attachment is one of the frozen fields (its bytes are hashed); anything else would be frozen by nothing.
      const attachments: unknown = (tool.freeze as { attachments?: unknown }).attachments;
      if (attachments !== undefined) {
        if (!stringList(attachments)) problems.push(`${at}: freeze attachments must be a list of freeze fields`);
        else for (const a of attachments) if (!fields.includes(a)) problems.push(`${at}: freeze attachment ${a} is not one of its freeze fields`);
      }
    }
  }
  // (f) every notified path is an argument path the tool declares.
  if (tool.notifies !== undefined) {
    const notifies: unknown = tool.notifies;
    if (!stringList(notifies)) {
      problems.push(`${at}: notifies must be a list of argument paths`);
    } else {
      const roles = new Set(Object.keys((tool.argRoles ?? {}) as Readonly<Record<string, unknown>>));
      for (const path of notifies) {
        if (!roles.has(path) && !readBack.has(path) && !checkNames.has(path)) {
          problems.push(`${at}: notifies path ${path} is not an argument path this tool declares`);
        }
      }
    }
  }
  // (g) the stage sibling is another tool of the same contract whose effect is stage; a stage tool names none.
  if (tool.staged !== undefined) {
    const staged: unknown = tool.staged;
    if (effect === 'stage') problems.push(`${at}: a stage tool does not itself name a stage sibling`);
    if (typeof staged !== 'string' || staged === toolName) {
      problems.push(`${at}: staged must name another tool of this contract`);
    } else if (!Object.hasOwn(all, staged)) {
      problems.push(`${at}: staged names ${staged}, which is not a tool of this contract`);
    } else if (all[staged]?.effect !== 'stage') {
      problems.push(`${at}: staged names ${staged}, whose effect is not stage`);
    }
  }
  return problems;
}

export interface CensusRow {
  connector: string;
  tool: string;
  money: boolean;
  effect: WriteEffect | null;
  verbs: readonly CommitVerb[];
}

/** X9: every non-read contract tool, with its effect and verbs (null / [] when none), sorted by connector then tool. */
export function effectCensus(contracts: ReadonlyMap<string, ConnectorContract>): CensusRow[] {
  const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const rows: CensusRow[] = [];
  for (const [connector, contract] of contracts) {
    for (const [name, tool] of Object.entries(contract.tools)) {
      if (tool.riskClass === 'read') continue;
      rows.push({ connector, tool: name, money: isMoneyOrHighRisk(connector, name, tool), effect: tool.effect ?? null, verbs: Object.freeze([...(tool.verbs ?? [])]) });
    }
  }
  return rows.sort((a, b) => order(a.connector, b.connector) || order(a.tool, b.tool));
}

/**
 * Carried row S1b-OW: the writes that OVERWRITE what is there (cells, a lead's fields, an event's time), as
 * `${connector}.${tool}`. Their effect says who they reach; they also lose the old values, which one effect per tool
 * cannot say. The design leaves open whether an overwrite also needs `has_copy`; the stricter answer is built (S2a
 * build note): no `frozen` for an overwrite (commit-view.ts), so it never ACTs on its reach clause alone. A census
 * test pins every write that serves the `update` verb to this list, so a new overwrite cannot slip past it.
 */
export const OVERWRITE_TOOLS: readonly string[] = Object.freeze([
  'google-calendar.update_event',
  'google-sheets.update_values',
  'zoho.ZohoCRM_updateLeadsRecord',
]);

/**
 * The non-read, non-money writes with no effect. S1b classified all 12 that S1a listed and emptied it, so full X9
 * holds: every non-read, non-money contract tool declares one effect and its verbs. Kept (empty) so a new write with
 * no effect is named by the census test rather than added here.
 */
export const UNCLASSIFIED_WRITES: readonly string[] = Object.freeze([]);
