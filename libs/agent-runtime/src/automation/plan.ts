import { createHash } from 'node:crypto';
import { z } from 'zod';
import { connectorToolName } from '../connectors/tool-mapping.js';
import { connectorAppOf, connectorVendor } from '../connectors/vendor.js';
import type { ConnectionPin, RiskClass, ToolDefinition } from '../types.js';
import { CREW_DELEGATE_PLAN_TOOL, CREW_DELEGATE_TOOL } from '../crew/crew-grant.js';
import {
  AUTOMATION_LIMITS,
  AUTOMATION_TOOL_NAMES,
  accountName,
  type AccountView,
  type StepConnection,
  type StoredStep,
  type StoredTrigger,
} from './contract.js';
import {
  CONDITION_LIMITS,
  CONDITION_RULES,
  conditionWhenIssues,
  conditionWhenSchema,
} from './condition.js';
import {
  flowForEachSchema,
  flowIfSchema,
  flowIssues,
  flowProvenanceIssues,
  hasFlow,
  splitFlowArgs,
  FLOW_LIMITS,
  type FlowStepFields,
} from './flow.js';

/**
 * Turning what Argus described into a plan the server can stand behind (AB-1).
 *
 * The model says WHAT: a title, the person's words, a trigger, and steps that
 * each name a tool and its arguments. The server decides everything that
 * matters for safety from the run's real tool definitions: whether a step
 * reads or writes, which app it needs, whether that app is connected. A step
 * the model calls a read is still a write if its tool writes, and a tool whose
 * effect cannot be known yet (its app is not connected and has no contract)
 * is shown as a write, never as a read.
 *
 * Each app step is bound to ONE account: the only one the person has connected, or the one the model names by label.
 * A connector tool's name says nothing stable about its account (`mcp__gmail_2__…` is the second account in today's
 * sorted list), so the step keeps the connection's id and the account-free name, and is resolved against a run that
 * has exactly that account. A step on an app with no account yet is unbound: it may not carry arguments, since there
 * is no schema to check them against. The binding includes the connection's sign-in generation, so the same
 * connection connected again later, possibly as another account, is not the account this plan was made on.
 *
 * Descriptions, not comments, carry guidance to the model: it sees `.describe()`
 * text and never a code comment.
 */

const L = AUTOMATION_LIMITS;
const CRON_FIELD = /^[0-9A-Za-z*,/?-]+$/;
const ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+\-/]*$/;

const triggerSchema = z.object({
  kind: z.enum(['schedule', 'event', 'condition', 'manual'])
    .describe('schedule: at set times; event: when an app reports something; condition: check on a schedule and act when true; manual: only when the person runs it.'),
  summary: z.string().min(1).max(L.summary).describe('When it runs, in plain words, e.g. "Every Monday at 9:00".'),
  timezone: z.string().min(1).max(L.timezone).optional()
    .describe('IANA zone such as Asia/Kolkata. Required for schedule and condition.'),
  cron: z.string().min(1).max(L.cron).optional()
    .describe('Five-field cron, e.g. "0 9 * * 1". Required for schedule and condition; how often a condition is checked.'),
  event: z.object({
    app: z.string().min(1).max(L.appId).describe('The app that reports the event, e.g. razorpay.'),
    name: z.string().min(1).max(L.eventName).describe('The event, e.g. payment.captured.'),
  }).optional().describe('Required for event triggers.'),
  sample: z.record(z.string(), z.unknown()).optional()
    .describe('Only for event and condition triggers, and required when a step takes data from the trigger: an example of the data the trigger delivers, '
      + 'used by the test only. Steps read it with {trigger: true, path: [...]}. For an app event Scarloop receives as a signed webhook, '
      + 'the app\'s own JSON is under "body", so shape the example as {"body": {...}} and read paths such as ["body", "payload", ...]; '
      + 'event.name must be the app\'s own name for the event (e.g. payment.captured), spelled exactly.'),
  condition: z.object({
    tool: z.string().min(1).max(L.id).describe('A READ tool from your tool list, on an app that is already connected. It is run on the trigger\'s schedule.'),
    app: z.string().min(1).max(L.appId).optional().describe('The app the read tool belongs to. Omit for a built-in tool.'),
    account: z.string().min(1).max(L.appName).optional().describe('Only when the app has more than one account connected: the account to read from.'),
    summary: z.string().min(1).max(L.summary).describe('What it reads, in plain words, e.g. "Open support tickets".'),
    args: z.record(z.string(), z.unknown()).optional().describe('The exact arguments for the read tool. Literal values only.'),
    when: conditionWhenSchema.describe('The test over the read\'s answer. The automation runs once each time it BECOMES true (not on every check while it stays true).'),
    maxFiresPerDay: z.number().int().min(1).max(CONDITION_LIMITS.maxFiresPerDay).optional()
      .describe(`The most times it may run in a day (workspace time zone); ${CONDITION_LIMITS.defaultMaxFiresPerDay} when omitted.`),
  }).optional().describe('Only for a condition trigger: what to read on each check and when it counts as true. '
    + 'A run then gets {value, matches, output, rule} as the trigger\'s data: value is the number or value tested, matches the first items counted, output the whole answer when it is short.'),
});

const stepSchema = z.object({
  tool: z.string().min(1).max(L.id)
    .describe('A tool from your tool list, or, for an app that is not connected yet, the app\'s own tool name with `app` set.'),
  app: z.string().min(1).max(L.appId).optional()
    .describe('The app this step uses (e.g. gmail, razorpay). Omit for a built-in tool.'),
  summary: z.string().min(1).max(L.summary).describe('What this step does, in plain words.'),
  args: z.record(z.string(), z.unknown()).optional()
    .describe('The exact arguments for the tool, as you would call it. Leave out for an app that is not connected yet. '
      + 'To take an argument\'s value from earlier data, put ONE object in place of the whole value: '
      + '{fromStep: 2, path: ["items","0","id"]} (a READ step\'s result; steps are numbered from 1), '
      + '{trigger: true, path: [...]} (the trigger\'s data) or {item: true, path: [...]} (the current item, in a step with forEach). '
      + 'A binding is never part of a larger value.'),
  forEach: flowForEachSchema.optional()
    .describe(`Repeat this step for each item of a list (a READ step's result or the trigger's data), at most ${FLOW_LIMITS.forEachMax}. Use {item: true, path} in args.`),
  if: flowIfSchema.optional()
    .describe('Run this step only when a test on an earlier READ step\'s result, the trigger\'s data or (with forEach) the current item passes. No model decides it at run time.'),
  account: z.string().min(1).max(L.appName).optional()
    .describe('Only when the app has more than one account connected: the account this step uses, as shown in brackets in its tools\' descriptions, e.g. sales@example.com for "[Gmail (sales@example.com)]".'),
});

export const automationPlanSchema = z.object({
  title: z.string().min(1).max(L.title).describe('A short name for the automation.'),
  request: z.string().min(1).max(L.request).describe('What the person asked for, in their own words.'),
  trigger: triggerSchema,
  steps: z.array(stepSchema).min(1).max(L.steps).describe('The steps, in the order they run.'),
});

export const reviseAutomationSchema = automationPlanSchema.extend({
  draftId: z.uuid().describe('The draft to replace, from propose_automation.'),
});

export type AutomationPlanInput = z.infer<typeof automationPlanSchema>;

/** What the server knows about this run, against which a plan is resolved. */
export interface PlanCatalog {
  workspaceId: string;
  /** Every tool this run has, as the model saw them (registered and per-run source tools, every account). */
  tools: readonly ToolDefinition<any>[];
  /** Tools a step may never use. Always includes the automation tools and `defer`. */
  excluded: ReadonlySet<string>;
  /** This person's usable connections. */
  accounts: readonly AccountView[];
  /** The run's tools with exactly these sign-ins (connectorId → connection id and generation) and no other account. */
  toolsFor(pins: Readonly<Record<string, ConnectionPin>>): Promise<readonly ToolDefinition<any>[]>;
  /** The app's display name when it is a known app, else undefined. */
  appName(connectorId: string): string | undefined;
  /** The risk a connector contract declares for one of its tools, when it has a contract for it. */
  contractRisk(connectorId: string, tool: string): RiskClass | undefined;
}

export interface ResolvedPlan {
  title: string;
  request: string;
  trigger: StoredTrigger;
  steps: StoredStep[];
  planHash: string;
}

export class AutomationPlanError extends Error {
  readonly code = 'AUTOMATION_PLAN_INVALID';
  constructor(readonly issues: readonly string[]) {
    super(`The automation plan was not saved: ${issues.join('; ')}`);
    this.name = 'AutomationPlanError';
  }
}

/**
 * Tools no step may use, whatever else a caller adds: a recipe cannot create automations, and `defer` acts on no one.
 * Nor can it delegate to a crew member; an unattended run's child would not be bound by the recipe's allowlist or its
 * lease until the server opts that automation in (`RunContext.crewInherit`).
 */
export const ALWAYS_EXCLUDED_STEP_TOOLS: readonly string[] = [...AUTOMATION_TOOL_NAMES, 'defer', CREW_DELEGATE_TOOL, CREW_DELEGATE_PLAN_TOOL];

export function validZone(zone: string): boolean {
  if (!ZONE_NAME.test(zone)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function validCron(cron: string): boolean {
  const fields = cron.trim().split(/\s+/);
  return fields.length === 5 && fields.every((field) => CRON_FIELD.test(field));
}

/** The app a tool belongs to, from the one shared connector-vendor predicate. */
function vendorApp(definition: ToolDefinition<any>): string | null {
  return connectorAppOf(definition.vendor);
}

/** A custom connection (MCP server or imported API): its tools keep their gateway names, there is no per-account renaming. */
function isCustomApp(app: string): boolean {
  const kind = connectorVendor(app)?.kind;
  return kind === 'custom_mcp' || kind === 'custom_api';
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/**
 * What a step was planned and tested against: the tool's name, vendor, risk,
 * reversibility, governing table, description and parameters. A connector
 * tool's description names its account (`[Gmail (label)] …`), so another
 * account's tool, or the same tool after its schema changed, does not match.
 */
export function toolFingerprint(definition: ToolDefinition<any>): string {
  let parameters: unknown = definition.parametersJsonSchema ?? null;
  if (parameters === null) {
    try {
      parameters = z.toJSONSchema(definition.argsSchema);
    } catch {
      parameters = null;
    }
  }
  return sha256(canonical({
    name: definition.name,
    vendor: definition.vendor,
    riskClass: definition.riskClass,
    reversibility: definition.reversibility,
    governedBy: definition.governedBy ?? null,
    description: definition.description,
    sensitive: definition.sensitiveArgs !== undefined,
    parameters,
  }));
}

/**
 * A connector tool's name without its account suffix (`mcp__gmail_2__send` →
 * `mcp__gmail__send`): its name in a run that has one account of the app.
 * Null when the name is not one of this app's tool names.
 */
export function canonicalConnectorTool(app: string, name: string): string | null {
  const prefixOf = (index: number) => connectorToolName(app, 'x', index).slice(0, -1);
  const base = prefixOf(0);
  for (let index = 0; index < 100; index += 1) {
    const prefix = prefixOf(index);
    if (name.startsWith(prefix) && name.length > prefix.length) return `${base}${name.slice(prefix.length)}`;
  }
  return null;
}

/**
 * Whether these arguments may be stored for this tool, as issues (none: yes).
 * A tool that declares secret arguments (`sensitiveArgs`) cannot be a step: a
 * plan stores its arguments as they are, in the draft and then the recipe, and
 * a secret must never be stored that way. Otherwise the arguments must fit the
 * tool's own schema. Used when a plan is made and again before a test acts.
 */
export function checkStepArgs(
  label: string,
  definition: ToolDefinition<any>,
  args: Record<string, unknown>,
  workspaceId: string,
  /** Arguments that take their value at run time; they are not in `args`, so they are not held against the schema here. */
  boundKeys?: ReadonlySet<string>,
): string[] {
  if (definition.sensitiveArgs) return [`${label}: ${definition.name} takes a secret argument, which an automation cannot store`];
  if (JSON.stringify(args).length > L.stepArgsChars) return [`${label}: its arguments are larger than ${L.stepArgsChars} characters`];
  return checkArgsAgainstSchema(label, definition, args, workspaceId, boundKeys);
}

/**
 * Only the schema half of `checkStepArgs`: whether these arguments fit the tool's own schema. The size limit is for
 * what a plan STORES; the arguments of one call of a bound step (an item's text, an earlier result's field) are
 * whatever the data holds, held to the tool's schema and nothing else here.
 */
export function checkArgsAgainstSchema(
  label: string,
  definition: ToolDefinition<any>,
  args: Record<string, unknown>,
  workspaceId: string,
  boundKeys?: ReadonlySet<string>,
): string[] {
  // The gateway adds the run's workspace to a tenant tool's arguments before it
  // validates them; do the same, so a schema that requires it is not refused here.
  const candidate = definition.argsScoping === 'external' ? { ...args } : { ...args, workspaceId, workspace_id: workspaceId };
  const parsed = definition.argsSchema.safeParse(candidate);
  if (parsed.success) return [];
  // A bound argument has no value yet: what the schema says about it (and a rule across fields, which may involve it) waits for the run.
  const issuesLeft = boundKeys && boundKeys.size > 0
    ? parsed.error.issues.filter((issue: { path: PropertyKey[] }) => issue.path.length > 0 && !boundKeys.has(String(issue.path[0])))
    : parsed.error.issues;
  if (issuesLeft.length === 0) return [];
  // Field paths and zod's messages only: never an argument's value.
  const detail = issuesLeft.slice(0, 3)
    .map((issue: { path: PropertyKey[]; message: string }) => `${issue.path.map(String).join('.') || 'arguments'}: ${issue.message}`)
    .join(', ');
  return [`${label}: arguments do not fit ${definition.name} (${detail})`];
}

function resolveTrigger(input: AutomationPlanInput['trigger'], catalog: PlanCatalog, issues: string[]): StoredTrigger {
  const { kind } = input;
  if (input.timezone !== undefined && !validZone(input.timezone)) issues.push(`trigger: "${input.timezone}" is not a time zone name`);
  if (kind === 'schedule' || kind === 'condition') {
    if (input.timezone === undefined) issues.push(`trigger: a ${kind} needs a timezone`);
    if (input.cron === undefined) issues.push(`trigger: a ${kind} needs a cron`);
    else if (!validCron(input.cron)) issues.push('trigger: cron must have five fields');
  } else if (input.cron !== undefined) {
    issues.push(`trigger: a ${kind} trigger takes no cron`);
  }
  if (kind === 'event') {
    if (!input.event) issues.push('trigger: an event trigger needs an event');
    else if (!catalog.appName(input.event.app) && !catalog.tools.some((t) => vendorApp(t) === input.event!.app)) {
      issues.push(`trigger: "${input.event.app}" is not a known app`);
    }
  } else if (input.event !== undefined) {
    issues.push(`trigger: a ${kind} trigger takes no event`);
  }
  if (input.condition !== undefined) {
    if (kind !== 'condition') issues.push(`trigger: a ${kind} trigger takes no condition`);
    issues.push(...conditionWhenIssues(input.condition.when, 'trigger.condition'));
  }
  if (input.sample !== undefined) {
    if (kind !== 'event' && kind !== 'condition') issues.push(`trigger: a ${kind} trigger takes no sample`);
    else if (JSON.stringify(input.sample).length > FLOW_LIMITS.sampleChars) issues.push(`trigger: sample is larger than ${FLOW_LIMITS.sampleChars} characters`);
  }
  return {
    kind,
    summary: input.summary,
    timezone: input.timezone ?? null,
    cron: kind === 'schedule' || kind === 'condition' ? input.cron?.trim().replace(/\s+/g, ' ') ?? null : null,
    event: kind === 'event' && input.event ? { app: input.event.app, name: input.event.name } : null,
    ...(input.sample !== undefined && (kind === 'event' || kind === 'condition') ? { sample: input.sample } : {}),
  };
}

const STORED_TRIGGER_KEYS: readonly string[] = ['kind', 'summary', 'timezone', 'cron', 'event', 'sample', 'condition'];
const TRIGGER_KINDS: readonly string[] = ['schedule', 'event', 'condition', 'manual'];

const storedConditionReadSchema = z.looseObject({
  tool: z.string().min(1).max(L.id),
  app: z.string().min(1).max(L.appId).nullable(),
  summary: z.string().max(L.summary),
  args: z.record(z.string(), z.unknown()),
  effect: z.enum(['read', 'write']),
  connection: z.strictObject({ id: z.string().min(1), label: z.string().nullable(), generation: z.number().int() }).nullable(),
  toolFingerprint: z.string().nullable(),
});

const isPlainRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A stored condition (ANY-5): a well-formed read, a test that conditionWhenIssues finds nothing in, and a daily cap. */
function storedConditionIssues(condition: unknown): string[] {
  const label = 'trigger.condition';
  if (!isPlainRecord(condition)) return [`${label}: a stored condition is an object with read, when and maxFiresPerDay`];
  const issues: string[] = [];
  for (const key of Object.keys(condition)) {
    if (key !== 'read' && key !== 'when' && key !== 'maxFiresPerDay') issues.push(`${label}: ${key} is not a key of a stored condition`);
  }
  const read = storedConditionReadSchema.safeParse(condition.read);
  if (!read.success) {
    const first = read.error.issues[0];
    issues.push(`${label}: its read is not a stored step (${first ? `${first.path.map(String).join('.') || 'read'}: ${first.message}` : 'the shape does not match'})`);
  } else {
    issues.push(...conditionReadIssues(read.data as unknown as StoredStep));
  }
  const when = conditionWhenSchema.safeParse(condition.when);
  if (!when.success) issues.push(`${label}: its when is not a test over the read's answer`);
  else issues.push(...conditionWhenIssues(when.data, label));
  const max = condition.maxFiresPerDay;
  if (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > CONDITION_LIMITS.maxFiresPerDay) {
    issues.push(`${label}: maxFiresPerDay is a whole number from 1 to ${CONDITION_LIMITS.maxFiresPerDay}`);
  }
  return issues;
}

/**
 * S3a-1 m1: what is wrong with a STORED trigger, by the same rules as resolveTrigger without the catalog's app lookup
 * (none: it is well-formed). A stored trigger has null, not a missing key, for what its kind does not use; either is
 * read as "not given" here.
 */
export function storedTriggerIssues(trigger: unknown): string[] {
  if (!isPlainRecord(trigger)) return ['trigger: a stored trigger is an object'];
  const issues: string[] = [];
  for (const key of Object.keys(trigger)) {
    if (!STORED_TRIGGER_KEYS.includes(key)) issues.push(`trigger: ${key} is not a key of a stored trigger`);
  }
  const { kind, summary, timezone, cron, event, sample, condition } = trigger;
  if (typeof kind !== 'string' || !TRIGGER_KINDS.includes(kind)) {
    issues.push(`trigger: its kind is one of ${TRIGGER_KINDS.join(', ')}`);
    return issues;
  }
  if (typeof summary !== 'string' || summary.length < 1 || summary.length > L.summary) {
    issues.push(`trigger: its summary is text of 1 to ${L.summary} characters`);
  }

  const given = (v: unknown): boolean => v !== undefined && v !== null;
  if (given(timezone)) {
    if (typeof timezone !== 'string' || timezone.length > L.timezone || !validZone(timezone)) {
      issues.push(`trigger: ${JSON.stringify(timezone)} is not a time zone name`);
    }
  }
  if (kind === 'schedule' || kind === 'condition') {
    if (!given(timezone)) issues.push(`trigger: a ${kind} needs a timezone`);
    if (!given(cron)) issues.push(`trigger: a ${kind} needs a cron`);
    else if (typeof cron !== 'string' || cron.length > L.cron || !validCron(cron)) issues.push('trigger: cron must have five fields');
  } else if (given(cron)) {
    issues.push(`trigger: a ${kind} trigger takes no cron`);
  }

  if (kind === 'event') {
    if (!given(event)) issues.push('trigger: an event trigger needs an event');
    else if (
      !isPlainRecord(event)
      || typeof event.app !== 'string' || event.app.length < 1 || event.app.length > L.appId
      || typeof event.name !== 'string' || event.name.length < 1 || event.name.length > L.eventName
    ) {
      issues.push(`trigger: its event is {app, name}, an app id of 1 to ${L.appId} characters and a name of 1 to ${L.eventName}`);
    }
  } else if (given(event)) {
    issues.push(`trigger: a ${kind} trigger takes no event`);
  }

  if (condition !== undefined) {
    if (kind !== 'condition') issues.push(`trigger: a ${kind} trigger takes no condition`);
    issues.push(...storedConditionIssues(condition));
  }

  if (sample !== undefined) {
    if (kind !== 'event' && kind !== 'condition') issues.push(`trigger: a ${kind} trigger takes no sample`);
    else if (!isPlainRecord(sample)) issues.push('trigger: sample is an object');
    else if (JSON.stringify(sample).length > FLOW_LIMITS.sampleChars) issues.push(`trigger: sample is larger than ${FLOW_LIMITS.sampleChars} characters`);
  }
  return issues;
}

interface StepIntent {
  index: number;
  label: string;
  input: AutomationPlanInput['steps'][number];
  /** The connector, or null for a built-in tool. */
  app: string | null;
  /** The account-free run name (connector) or the built-in name. */
  tool: string;
  /** The bound account; null for a built-in or an unbound app step. */
  connection: StepConnection | null;
}

/** Which tool and which account a step means, before its definition is looked up. */
function intentOf(
  input: AutomationPlanInput['steps'][number],
  index: number,
  catalog: PlanCatalog,
  seen: ReadonlyMap<string, ToolDefinition<any>>,
  issues: string[],
  /** How issues name this (a condition trigger's read is not a numbered step). */
  named?: string,
): StepIntent | null {
  const label = named ?? `step ${index + 1}`;
  if (catalog.excluded.has(input.tool)) {
    issues.push(`${label}: a step cannot use ${input.tool}`);
    return null;
  }
  let app: string | null;
  if (input.app !== undefined) {
    app = input.app;
    if (catalog.appName(app) === undefined && !catalog.tools.some((t) => vendorApp(t) === app)) {
      issues.push(`${label}: "${app}" is not a known app`);
      return null;
    }
  } else {
    const definition = seen.get(input.tool);
    if (!definition) {
      issues.push(`${label}: ${input.tool} is not one of your tools (for an app that is not connected yet, set app)`);
      return null;
    }
    app = vendorApp(definition);
  }
  if (app === null) {
    if (input.account !== undefined) {
      issues.push(`${label}: ${input.tool} is a built-in tool and takes no account`);
      return null;
    }
    return { index, label, input, app: null, tool: input.tool, connection: null };
  }

  // A custom connection's tools are named by the gateway (`custom_mcp__<name>__<tool>`), one account, no index.
  const tool = isCustomApp(app) ? input.tool : input.tool.startsWith('mcp__') ? canonicalConnectorTool(app, input.tool) : connectorToolName(app, input.tool);
  if (!tool) {
    issues.push(`${label}: ${input.tool} is not a tool of ${app}`);
    return null;
  }
  if (catalog.excluded.has(tool)) {
    issues.push(`${label}: a step cannot use ${tool}`);
    return null;
  }
  const appName = catalog.appName(app) ?? app;
  const accounts = catalog.accounts.filter((a) => a.connectorId === app);
  const labels = accounts.map((a) => a.label ?? '(no name)').join(', ');
  let chosen: AccountView | null = null;
  if (input.account !== undefined) {
    const matches = accounts.filter((a) => a.label === input.account);
    if (matches.length !== 1) {
      issues.push(matches.length === 0
        ? `${label}: ${appName} has no connected account named "${input.account}"${accounts.length > 0 ? ` (connected: ${labels})` : ''}`
        : `${label}: ${appName} has more than one connected account named "${input.account}"`);
      return null;
    }
    chosen = matches[0]!;
  } else if (accounts.length === 1) {
    chosen = accounts[0]!;
  } else if (accounts.length > 1) {
    issues.push(`${label}: ${appName} has ${accounts.length} accounts connected (${labels}); set account to the one this step uses`);
    return null;
  }
  // A sign-in whose generation cannot be read cannot be held to: never bind it.
  if (chosen && !Number.isInteger(chosen.generation)) {
    issues.push(`${label}: ${accountName(appName, chosen.label)} cannot be checked right now, so it cannot be chosen; try again`);
    return null;
  }
  const connection: StepConnection | null = chosen ? { id: chosen.id, label: chosen.label, generation: chosen.generation! } : null;
  return { index, label, input, app, tool, connection };
}

/**
 * `ANY5-READ-ONLY-1`: why this resolved step cannot be a condition's read (none: it can). The tool's own declared class
 * decides; the model's word does not. A tool whose app has no account yet has no fingerprint to hold it to at run time.
 */
export function conditionReadIssues(read: StoredStep): string[] {
  const label = 'the condition\'s read';
  const issues: string[] = [];
  if (read.effect !== 'read') {
    issues.push(`${label}: ${read.tool} changes things, and a condition may only read (${CONDITION_RULES.read}); use a tool that reads`);
  }
  if (read.toolFingerprint === null || (read.app !== null && read.connection === null)) {
    issues.push(`${label}: ${read.app ?? read.tool} is not connected, so what it reads cannot be checked yet (${CONDITION_RULES.read}); connect it and propose again`);
  }
  if (read.bindings && Object.keys(read.bindings).length > 0) {
    issues.push(`${label}: it runs before anything else has, so its arguments must be literal values`);
  }
  return issues;
}

/** The stored step, resolved against the run that has exactly the plan's accounts. */
function finishStep(
  intent: StepIntent,
  catalog: PlanCatalog,
  pinned: ReadonlyMap<string, ToolDefinition<any>>,
  issues: string[],
): StoredStep | null {
  const { label, input, app } = intent;
  // An argument that is a binding object is split off; `args` holds literals only.
  const split = splitFlowArgs(input.args);
  if (split.problems.length > 0) {
    issues.push(...split.problems.map((problem) => `${label}: ${problem}`));
    return null;
  }
  const args = split.literals;
  const flow: FlowStepFields = {
    ...(Object.keys(split.bindings).length > 0 ? { bindings: split.bindings } : {}),
    ...(input.forEach ? { forEach: input.forEach } : {}),
    ...(input.if ? { if: input.if } : {}),
  };
  if (app !== null && !intent.connection) {
    // Unbound: nothing to check arguments against, so none are stored. Its
    // effect comes from the app's contract, and anything else is a write.
    if (Object.keys(input.args ?? {}).length > 0) {
      issues.push(`${label}: ${catalog.appName(app) ?? app} is not connected, so its arguments cannot be checked yet; `
        + 'propose this step without arguments and revise the plan once it is connected');
      return null;
    }
    const risk = input.tool.startsWith('mcp__') ? undefined : catalog.contractRisk(app, input.tool);
    return { tool: intent.tool, app, summary: input.summary, args: {}, effect: risk === 'read' ? 'read' : 'write', connection: null, toolFingerprint: null, ...flow };
  }
  const definition = pinned.get(intent.tool);
  if (!definition) {
    issues.push(app === null
      ? `${label}: ${intent.tool} is not one of your tools`
      : `${label}: ${accountName(catalog.appName(app) ?? app, intent.connection!.label)} offers no tool ${input.tool}; use one from your tool list`);
    return null;
  }
  if (app !== null && vendorApp(definition) !== app) {
    issues.push(`${label}: ${input.tool} does not belong to ${app}`);
    return null;
  }
  // Whatever its name, a tool that schedules work cannot be a step.
  if (definition.createsAutomation) {
    issues.push(`${label}: ${definition.name} creates automations, which a step cannot do`);
    return null;
  }
  const argIssues = checkStepArgs(label, definition, args, catalog.workspaceId, new Set(Object.keys(split.bindings)));
  if (argIssues.length > 0) {
    issues.push(...argIssues);
    return null;
  }
  // Who a write reaches and how much it moves come only from data an app returned, by the tool's own roles.
  const provenance = flowProvenanceIssues(label, flow, definition.argRoles);
  if (provenance.length > 0) {
    issues.push(...provenance);
    return null;
  }
  return {
    tool: definition.name,
    app,
    summary: input.summary,
    args,
    effect: definition.riskClass === 'read' ? 'read' : 'write',
    connection: intent.connection,
    toolFingerprint: toolFingerprint(definition),
    ...flow,
  };
}

/** sha256 of the plan's canonical form: what the person reviews (including each step's account), without state. */
export function planHash(plan: { title: string; request: string; trigger: StoredTrigger; steps: StoredStep[] }): string {
  return sha256(canonical({
    title: plan.title,
    request: plan.request,
    trigger: plan.trigger,
    steps: plan.steps.map((s) => ({
      tool: s.tool,
      app: s.app,
      summary: s.summary,
      args: s.args,
      connection: s.connection?.id ?? null,
      generation: s.connection?.generation ?? null,
      // What the person approves includes where each value comes from; absent for a plan with none (hash unchanged).
      bindings: s.bindings,
      forEach: s.forEach,
      if: s.if,
    })),
  }));
}

/** The plan as the server will store it, or `AutomationPlanError` with every reason. */
export async function resolvePlan(input: AutomationPlanInput, catalog: PlanCatalog): Promise<ResolvedPlan> {
  const issues: string[] = [];
  const seen = new Map(catalog.tools.map((t) => [t.name, t] as const));
  const trigger = resolveTrigger(input.trigger, catalog, issues);
  const intents = input.steps.map((step, index) => intentOf(step, index, catalog, seen, issues));
  // A condition trigger's read is resolved like a step (same tool list, same account rule, same fingerprint).
  const conditionInput = input.trigger.kind === 'condition' ? input.trigger.condition : undefined;
  const conditionIntent = conditionInput
    ? intentOf({
      tool: conditionInput.tool,
      ...(conditionInput.app !== undefined ? { app: conditionInput.app } : {}),
      summary: conditionInput.summary,
      ...(conditionInput.args !== undefined ? { args: conditionInput.args } : {}),
      ...(conditionInput.account !== undefined ? { account: conditionInput.account } : {}),
    }, 0, catalog, seen, issues, 'the condition\'s read')
    : null;
  // One account per app: the run that tests it, and later runs it, has that sign-in and no other.
  const pins: Record<string, ConnectionPin> = {};
  for (const intent of conditionIntent ? [...intents, conditionIntent] : intents) {
    if (!intent?.app || !intent.connection) continue;
    const pinned = pins[intent.app];
    if (pinned !== undefined && pinned.id !== intent.connection.id) {
      issues.push(`${intent.label}: a plan uses one account per app, and an earlier step uses another ${catalog.appName(intent.app) ?? intent.app} account`);
    } else {
      pins[intent.app] = { id: intent.connection.id, generation: intent.connection.generation };
    }
  }
  const pinnedTools = new Map((await catalog.toolsFor(pins)).map((t) => [t.name, t] as const));
  const steps: StoredStep[] = [];
  for (const intent of intents) {
    const resolved = intent ? finishStep(intent, catalog, pinnedTools, issues) : null;
    if (resolved) steps.push(resolved);
  }
  if (conditionInput && conditionIntent) {
    const read = finishStep(conditionIntent, catalog, pinnedTools, issues);
    if (read) {
      const problems = conditionReadIssues(read);
      issues.push(...problems);
      if (problems.length === 0) {
        trigger.condition = { read, when: conditionInput.when, maxFiresPerDay: conditionInput.maxFiresPerDay ?? CONDITION_LIMITS.defaultMaxFiresPerDay };
      }
    }
  }
  // Only a whole plan can be checked for what steps take from each other: a dropped step moves every number.
  if (issues.length === 0 && steps.some(hasFlow)) issues.push(...flowIssues(steps, trigger));
  const apps = new Set<string>();
  for (const step of steps) if (step.app) apps.add(step.app);
  if (trigger.event) apps.add(trigger.event.app);
  if (trigger.condition?.read.app) apps.add(trigger.condition.read.app);
  if (apps.size > L.apps) issues.push(`a plan may use at most ${L.apps} apps`);
  if (issues.length > 0) throw new AutomationPlanError(issues);
  const plan = { title: input.title, request: input.request, trigger, steps };
  return { ...plan, planHash: planHash(plan) };
}
