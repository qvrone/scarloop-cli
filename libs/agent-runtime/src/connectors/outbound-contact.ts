/**
 * OC-GATE: the facts the `outbound_contact` table judges a send on.
 *
 * A tool contacts a person when its contract marks an argument `recipient`
 * (R1, `arg-provenance.ts`). For such a call the gateway reads, once, before
 * dispatch: is any recipient suppressed (exact match on a hash of the
 * normalised address, never the address and never an embedding), what is the
 * recipient's local time (the CRM's timezone field, then the phone's country
 * code, then the workspace's zone labelled 'fallback'), is that local day a
 * workspace holiday, and how often the recipient was contacted in the last
 * 24 hours. The ZEN table decides; nothing here allows or refuses.
 *
 * Fail closed: a store that cannot be read, a recipient that cannot be parsed
 * or a zone that cannot be found never reads as "fine". They become
 * `contactFactsReadable: false` / `tzKnown: false`, which the table defers.
 *
 * Opt-out is a keyword rule on inbound text (`classifyInboundOptOut`), never a
 * model judgement.
 */
import { createHash } from 'node:crypto';
import { valuesAtPath, type ArgRoles } from './arg-provenance.js';

export const OUTBOUND_CONTACT_TABLE = 'outbound_contact';
/** The table's code for a send that must wait for the recipient's window. */
export const OUTBOUND_DEFERRED = 'OUTBOUND_DEFERRED';
/** The rolling window `contactsInWindow` counts over. The cap itself is in the table. */
export const CONTACT_WINDOW_HOURS = 24;
/** At most this many recipients are judged on one call; more is refused as unreadable. */
export const MAX_RECIPIENTS = 50;

export type ContactOutcome = 'allowed' | 'deferred' | 'blocked';
export type TzSource = 'crm' | 'phone' | 'fallback' | 'none';

export interface NormalisedRecipient {
  kind: 'email' | 'phone';
  /** Lower-case address, or `+` and digits (digits only when no country code was given). */
  value: string;
}

/** What the table reads. Exactly these keys; the gateway sets them after every other fact so nothing can override them. */
export interface OutboundContactFacts {
  outboundContact: true;
  contactFactsReadable: boolean;
  recipientSuppressed: boolean;
  tzKnown: boolean;
  tzSource: TzSource;
  localHour: number;
  isHoliday: boolean;
  contactsInWindow: number;
}

export interface OutboundContactReading {
  facts: OutboundContactFacts;
  /** sha256 of each normalised recipient, in argument order. */
  hashes: string[];
  zone: string | null;
  /** When a deferred call should be tried again (ISO instant). */
  resumeAt?: string;
}

/** The product's data behind the facts. Every method is workspace-scoped and bounded. */
export interface OutboundContactStore {
  suppressed(workspaceId: string, hashes: readonly string[]): Promise<boolean>;
  /** The highest number of contacts any of `hashes` had since `since`. */
  contactsSince(workspaceId: string, hashes: readonly string[], since: Date): Promise<number>;
  /** Which of the local dates `YYYY-MM-DD` in [from, to] are holidays of this workspace. */
  holidaysBetween(workspaceId: string, from: string, to: string): Promise<Set<string>>;
  /** The CRM's timezone field for this recipient, if the workspace has one. */
  crmZone(workspaceId: string, recipient: NormalisedRecipient): Promise<string | null>;
  workspaceZone(workspaceId: string): Promise<string | null>;
  /** Record a contact before it is sent, so a crash still counts against the cap. */
  reserve(workspaceId: string, hashes: readonly string[], entry: { toolName: string; callId: string }): Promise<void>;
  suppress(workspaceId: string, hash: string, entry: { reason: 'opt_out' | 'bounce' | 'manual'; rule: string; source: string }): Promise<void>;
}

/** The argument paths a contract marks `recipient`. */
export function recipientPaths(roles: Readonly<Record<string, string>> | ArgRoles | undefined): string[] {
  if (!roles) return [];
  return Object.entries(roles).filter(([, role]) => role === 'recipient').map(([path]) => path);
}

/** Every raw recipient value in `args` at those paths; strings split on `,` and `;`. */
export function recipientValues(args: Record<string, unknown>, paths: readonly string[]): unknown[] {
  const out: unknown[] = [];
  for (const path of paths) {
    for (const value of valuesAtPath(args, path)) {
      const many = Array.isArray(value) ? value : [value];
      for (const item of many) {
        if (typeof item === 'string') {
          for (const part of item.split(/[,;]/)) if (part.trim() !== '') out.push(part.trim());
        } else if (item !== null && item !== undefined && item !== '') out.push(item);
      }
    }
  }
  return out;
}

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/** The comparable form of one recipient, or null when it is neither an email nor a phone number. */
export function normaliseRecipient(raw: unknown): NormalisedRecipient | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  let text = String(raw).trim();
  const angle = /<([^<>]+)>\s*$/.exec(text);
  if (angle) text = angle[1]!.trim();
  if (text.includes('@')) {
    const email = text.toLowerCase();
    return EMAIL.test(email) ? { kind: 'email', value: email } : null;
  }
  let phone = text.replace(/[\s().-]/g, '');
  if (phone.startsWith('00')) phone = `+${phone.slice(2)}`;
  if (!/^\+?\d{7,15}$/.test(phone)) return null;
  return { kind: 'phone', value: phone };
}

export function recipientHash(recipient: NormalisedRecipient): string {
  return createHash('sha256').update(`${recipient.kind}:${recipient.value}`).digest('hex');
}

/**
 * Country calling code → zone, for countries with ONE zone. Countries spread
 * over several zones (+1, +7, +52, +55, +61, +62) are absent on purpose: a
 * guess there would put a send at 3 am, so they fall to the workspace zone,
 * labelled 'fallback', which the table holds to the stricter window.
 */
const PHONE_ZONES: Readonly<Record<string, string>> = {
  '91': 'Asia/Kolkata', '44': 'Europe/London', '971': 'Asia/Dubai', '65': 'Asia/Singapore', '81': 'Asia/Tokyo',
  '49': 'Europe/Berlin', '33': 'Europe/Paris', '34': 'Europe/Madrid', '39': 'Europe/Rome', '31': 'Europe/Amsterdam',
  '353': 'Europe/Dublin', '966': 'Asia/Riyadh', '974': 'Asia/Qatar', '977': 'Asia/Kathmandu', '880': 'Asia/Dhaka',
  '94': 'Asia/Colombo', '92': 'Asia/Karachi', '86': 'Asia/Shanghai', '852': 'Asia/Hong_Kong', '82': 'Asia/Seoul',
  '27': 'Africa/Johannesburg', '234': 'Africa/Lagos', '254': 'Africa/Nairobi', '63': 'Asia/Manila',
  '60': 'Asia/Kuala_Lumpur', '66': 'Asia/Bangkok', '84': 'Asia/Ho_Chi_Minh', '973': 'Asia/Bahrain', '968': 'Asia/Muscat',
};

export function zoneForPhone(phone: string): string | null {
  if (!phone.startsWith('+')) return null;
  const digits = phone.slice(1);
  for (const length of [3, 2, 1]) {
    const zone = PHONE_ZONES[digits.slice(0, length)];
    if (zone) return zone;
  }
  return null;
}

export interface LocalClock { hour: number; minute: number; date: string }

/** The wall clock in `zone` at `instant`, or null for a zone Intl does not know. */
export function localClock(instant: Date, zone: string): LocalClock | null {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(instant);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
    const hour = Number(get('hour'));
    const minute = Number(get('minute'));
    if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
    return { hour, minute, date: `${get('year')}-${get('month')}-${get('day')}` };
  } catch {
    return null;
  }
}

/** The recipient's zone and where it came from, in the owner's order: CRM, phone, workspace. */
export async function resolveRecipientZone(
  store: Pick<OutboundContactStore, 'crmZone' | 'workspaceZone'>,
  workspaceId: string,
  recipient: NormalisedRecipient,
  now: Date,
): Promise<{ zone: string | null; source: TzSource }> {
  const crm = await store.crmZone(workspaceId, recipient);
  if (crm && localClock(now, crm)) return { zone: crm, source: 'crm' };
  const phone = recipient.kind === 'phone' ? zoneForPhone(recipient.value) : null;
  if (phone) return { zone: phone, source: 'phone' };
  const workspace = await store.workspaceZone(workspaceId);
  if (workspace && localClock(now, workspace)) return { zone: workspace, source: 'fallback' };
  return { zone: null, source: 'none' };
}

/** The send window the table holds a zone to: [open, close) local hours. Kept equal to OUTBOUND_CONTACT_JDM. */
export function contactWindow(source: TzSource): { open: number; close: number } {
  return source === 'fallback' ? { open: 9, close: 20 } : { open: 8, close: 21 };
}

const QUARTER_MS = 15 * 60 * 1000;

/**
 * The first quarter-hour at or after `now` inside the window on a day that is
 * not a holiday, searched over 9 days; null when there is none (every day a holiday).
 */
export function nextWindowOpen(now: Date, zone: string, source: TzSource, holidays: ReadonlySet<string>): Date | null {
  const { open, close } = contactWindow(source);
  const start = Math.ceil(now.getTime() / QUARTER_MS) * QUARTER_MS;
  for (let t = start; t < start + 9 * 24 * 3600 * 1000; t += QUARTER_MS) {
    const clock = localClock(new Date(t), zone);
    if (!clock) return null;
    if (clock.hour >= open && clock.hour < close && !holidays.has(clock.date)) return new Date(t);
  }
  return null;
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

interface RecipientClock {
  zone: string | null;
  source: TzSource;
  clock: LocalClock | null;
  holidays: Set<string>;
}

/** How much one recipient's clock holds a send back; the most restrictive recipient is the one the table sees. */
function restriction(r: RecipientClock): number {
  if (!r.clock) return 3;
  if (r.holidays.has(r.clock.date)) return 2;
  const { open, close } = contactWindow(r.source);
  return r.clock.hour < open || r.clock.hour >= close ? 1 : 0;
}

const UNREADABLE = (hashes: string[], now: Date): OutboundContactReading => ({
  facts: {
    outboundContact: true, contactFactsReadable: false, recipientSuppressed: false, tzKnown: false,
    tzSource: 'none', localHour: -1, isHoliday: false, contactsInWindow: 0,
  },
  hashes,
  zone: null,
  resumeAt: new Date(now.getTime() + QUARTER_MS).toISOString(),
});

/**
 * THE one fact reader. Never throws: anything it cannot read comes back as facts the table defers.
 */
export async function readOutboundContactFacts(
  store: OutboundContactStore,
  input: { workspaceId: string; recipients: readonly unknown[]; now: Date },
): Promise<OutboundContactReading> {
  const { workspaceId, now } = input;
  const normalised = input.recipients.map(normaliseRecipient);
  if (normalised.length === 0 || normalised.length > MAX_RECIPIENTS || normalised.some((r) => r === null)) {
    return UNREADABLE([], now);
  }
  const recipients = normalised as NormalisedRecipient[];
  const hashes = recipients.map(recipientHash);
  try {
    const suppressed = await store.suppressed(workspaceId, hashes);
    const contactsInWindow = await store.contactsSince(workspaceId, hashes, new Date(now.getTime() - CONTACT_WINDOW_HOURS * 3600 * 1000));
    const clocks: RecipientClock[] = [];
    for (const recipient of recipients) {
      const { zone, source } = await resolveRecipientZone(store, workspaceId, recipient, now);
      const clock = zone ? localClock(now, zone) : null;
      const holidays = clock ? await store.holidaysBetween(workspaceId, clock.date, addDays(clock.date, 9)) : new Set<string>();
      clocks.push({ zone, source, clock, holidays });
    }
    const worst = clocks.reduce((a, b) => (restriction(b) > restriction(a) ? b : a));
    const facts: OutboundContactFacts = {
      outboundContact: true,
      contactFactsReadable: true,
      recipientSuppressed: suppressed,
      tzKnown: worst.clock !== null,
      // A fallback anywhere is labelled, whichever recipient the table sees.
      tzSource: clocks.some((c) => c.source === 'fallback') && worst.source !== 'none' ? 'fallback' : worst.source,
      localHour: worst.clock ? worst.clock.hour : -1,
      isHoliday: worst.clock ? worst.holidays.has(worst.clock.date) : false,
      contactsInWindow,
    };
    let resumeAt: string | undefined;
    if (!worst.clock || !worst.zone) resumeAt = new Date(now.getTime() + 3600 * 1000).toISOString();
    else if (restriction(worst) > 0) {
      const open = nextWindowOpen(now, worst.zone, facts.tzSource, worst.holidays);
      resumeAt = (open ?? new Date(now.getTime() + 24 * 3600 * 1000)).toISOString();
    }
    return { facts, hashes, zone: worst.zone, ...(resumeAt ? { resumeAt } : {}) };
  } catch {
    return UNREADABLE(hashes, now);
  }
}

/** What the gateway is given (`ToolGatewayDependencies.outboundContact`). */
export interface OutboundContactGate {
  read(input: { workspaceId: string; recipients: readonly unknown[] }): Promise<OutboundContactReading>;
  reserve(input: { workspaceId: string; hashes: readonly string[]; toolName: string; callId: string }): Promise<void>;
  /** After a successful read: suppress the senders of inbound opt-outs and bounces it returned. */
  observe?(input: { workspaceId: string; toolName: string; vendor?: string; value: unknown }): Promise<number>;
}

export function createOutboundContactGate(store: OutboundContactStore, clock: () => Date = () => new Date()): OutboundContactGate {
  return {
    read: ({ workspaceId, recipients }) => readOutboundContactFacts(store, { workspaceId, recipients, now: clock() }),
    reserve: ({ workspaceId, hashes, toolName, callId }) => store.reserve(workspaceId, hashes, { toolName, callId }),
    observe: async ({ workspaceId, toolName, vendor, value }) => {
      if (!isGmailRead(toolName, vendor)) return 0;
      let written = 0;
      for (const message of inboundMessagesOf(value)) {
        const verdict = classifyInboundOptOut(message);
        const sender = verdict ? normaliseRecipient(verdict.kind === 'bounce' ? message.bouncedRecipient ?? '' : message.from ?? '') : null;
        if (!verdict || !sender) continue;
        await store.suppress(workspaceId, recipientHash(sender), { reason: verdict.kind, rule: verdict.rule, source: `inbound:${toolName}` });
        written += 1;
      }
      return written;
    },
  };
}

function isGmailRead(toolName: string, vendor: string | undefined): boolean {
  return (vendor ?? '').toLowerCase().includes('gmail') || /(^|[_.:])gmail[_.:]/i.test(toolName);
}

export interface InboundMessage {
  from?: string;
  subject?: string;
  body?: string;
  /** For a bounce: the address that could not be delivered to. */
  bouncedRecipient?: string;
}

const OPT_OUT_RULES: ReadonlyArray<{ rule: string; pattern: RegExp }> = [
  { rule: 'keyword_stop', pattern: /^\s*(stop|stopall|unsubscribe|cancel|end|quit|opt[\s-]?out)\s*[.!]?\s*$/i },
  { rule: 'keyword_unsubscribe', pattern: /\bunsubscribe\b/i },
  { rule: 'phrase_remove_me', pattern: /\b(remove me|take me off|do not (contact|call|email|message) me|don't (contact|call|email|message) me)\b/i },
];
const BOUNCE_SENDER = /^(mailer-daemon|postmaster)@/i;
const BOUNCE_SUBJECT = /\b(delivery status notification \(failure\)|undeliverable|mail delivery (failed|subsystem)|returned mail)\b/i;

/** The deterministic opt-out rule. Text in, a rule name out; no model is asked. */
export function classifyInboundOptOut(message: InboundMessage): { kind: 'opt_out' | 'bounce'; rule: string } | null {
  const from = normaliseRecipient(message.from ?? '')?.value ?? '';
  if (BOUNCE_SENDER.test(from) || BOUNCE_SUBJECT.test(message.subject ?? '')) {
    return message.bouncedRecipient ? { kind: 'bounce', rule: 'bounce_notice' } : null;
  }
  const firstLine = (message.body ?? '').split(/\r?\n/).find((l) => l.trim() !== '') ?? '';
  for (const { rule, pattern } of OPT_OUT_RULES) {
    if (pattern.test(rule === 'keyword_stop' ? firstLine : `${message.subject ?? ''}\n${firstLine}`)) return { kind: 'opt_out', rule };
  }
  return null;
}

/** Gmail read results (one message, a thread, or a list), flattened to the fields the rule reads. */
export function inboundMessagesOf(value: unknown, depth = 0): InboundMessage[] {
  if (depth > 4 || value === null || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.slice(0, 100).flatMap((v) => inboundMessagesOf(v, depth + 1));
  const record = value as Record<string, unknown>;
  const nested = ['messages', 'threads', 'items', 'data', 'content'].flatMap((k) => inboundMessagesOf(record[k], depth + 1));
  const headers = headerMap(record);
  const from = str(record.from) ?? headers.from;
  if (!from) return nested;
  const body = str(record.body) ?? str(record.text) ?? str(record.snippet) ?? str(record.plaintextBody);
  const bounced = str(record.bouncedRecipient) ?? headers['x-failed-recipients'] ?? failedRecipientIn(body);
  return [{ from, subject: str(record.subject) ?? headers.subject, body, ...(bounced ? { bouncedRecipient: bounced } : {}) }, ...nested];
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined;
}

function headerMap(record: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  const payload = record.payload as { headers?: unknown } | undefined;
  const list = Array.isArray(record.headers) ? record.headers : Array.isArray(payload?.headers) ? payload!.headers : [];
  for (const h of list as unknown[]) {
    const { name, value } = (h ?? {}) as { name?: unknown; value?: unknown };
    if (typeof name === 'string' && typeof value === 'string') out[name.toLowerCase()] = value;
  }
  return out;
}

function failedRecipientIn(body: string | undefined): string | undefined {
  const match = /(?:wasn't delivered to|could not be delivered to|failed recipient[s]?:?)\s*<?([^\s<>]+@[^\s<>]+)>?/i.exec(body ?? '');
  return match?.[1]?.replace(/[.,;]$/, '');
}
