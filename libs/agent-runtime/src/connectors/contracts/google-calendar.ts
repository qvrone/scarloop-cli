import { z } from 'zod';
import { buildDecisionTableJdm } from '../../policy/fixtures.js';
import { defineConnectorContract, type MaterialField, type ReadBackCheck } from '../contract.js';
import type { DryRunSpec } from '../dry-run.js';

/**
 * Google Calendar contract.
 *
 * status: drafted 2026-10-26 (KW-2: create, move and cancel an event, each
 * with its read-back, its rule table and its own-reference argument).
 * Registry status stays 'listed' until a first live approved run confirms the
 * shapes noted below.
 *
 * Drafted from Google's published per-tool reference
 * (developers.google.com/workspace/calendar/api/v3/reference/mcp/tools_list/*,
 * read 2026-10-26), NOT from a recorded tools/list: Google's MCP servers are a
 * Developer Preview and no connection was open. `google-calendar.tools.docs.json`
 * transcribes the documented schemas. NOT seen live: any result. Documented:
 * create_event, update_event and get_event return an Event; delete_event's
 * reference also documents an Event, and the Event status `cancelled` means
 * "cancelled or deleted". Whether get_event returns a deleted event (or
 * fails) is not documented: if it fails, a cancel reads unknown and stays
 * with a person. Confirm all of it on the first live approved run.
 *
 * v1 offers three writes for timed events on a named calendar, and three
 * reads. Not offered: attendees (an invitation is an email to a person),
 * recurrence, reminders, attachments, Meet links, all-day events, time zones,
 * visibility, colour, availability, event types and the notification level,
 * plus respond_to_event, suggest_time and search_events. A call carrying any
 * argument outside a write's readBack is refused before Google is reached.
 *
 * Times are compared as moments (`instant`): Google may return 15:00+05:30 as 09:30Z. A time without an explicit
 * offset is a wall clock, not a moment, and never confirms.
 *
 * Reversibility: creating an event (no attendees) is undone by delete_event,
 * which this contract offers: `compensatable`. Moving or cancelling an event
 * emails its attendees (the notification level is not offered, so Google's
 * default ALL applies), which nothing can undo: `terminal`, so the owner is
 * asked every time.
 */

/** Google's longest event title we accept (rule CAL-3). */
export const GOOGLE_CALENDAR_MAX_SUMMARY = 1024;

/** A Google Calendar event id: base32hex (a–v, 0–9), 5 to 1024 characters (Calendar API reference, Event.id). */
const EVENT_ID = /^[a-v0-9]{5,1024}$/;

const WHEN = z.object({ dateTime: z.string(), timeZone: z.string().optional() });

/** The Event get_event returns, as far as a check compares it. Unlisted keys are dropped by the parse, never compared. */
const EVENT = z.object({
  id: z.string(),
  status: z.string(),
  summary: z.string(),
  description: z.string().optional(),
  location: z.string().optional(),
  start: WHEN,
  end: WHEN,
});

/** The one read: get_event for the event id the app returned, on the calendar the call named. */
const readEvent = (schema: z.ZodType): ReadBackCheck['read'] => ({
  tool: 'get_event',
  mode: 'per-record',
  args: ([id], a) => ({ eventId: id, calendarId: a.calendarId }),
  idPath: 'id',
  schema,
});

const CALENDAR: MaterialField = {
  name: 'calendar',
  arg: 'calendarId',
  boundInRead: 'get_event is called with this calendarId, so the event read back is the one on that calendar',
};
const START: MaterialField = { name: 'start', arg: 'startTime', read: 'start.dateTime', as: 'instant' };
const END: MaterialField = { name: 'end', arg: 'endTime', read: 'end.dateTime', as: 'instant' };
const EVENT_ARG: MaterialField = { name: 'event', arg: 'eventId', read: 'id', as: 'exact' };

/**
 * create_event: the new event, on the calendar asked, with the title and
 * times asked, and no description or location unless asked (`absent`: the
 * read must hold none, or exactly '').
 */
const CREATE_CHECK: ReadBackCheck = {
  created: { id: 'id', pattern: EVENT_ID },
  read: readEvent(EVENT),
  fields: [
    CALENDAR,
    { name: 'summary', arg: 'summary', read: 'summary', as: 'trim' },
    START,
    END,
    { name: 'description', arg: 'description', read: 'description', as: 'body-text', askedAbsent: 'absent' },
    { name: 'location', arg: 'location', read: 'location', as: 'trim', askedAbsent: 'absent' },
  ],
  expect: [{ path: 'status', oneOf: ['confirmed'] }],
};

/** update_event, offered as a move only: the event asked, now at the start and end asked, still confirmed. */
const MOVE_CHECK: ReadBackCheck = {
  created: { id: 'id', pattern: EVENT_ID },
  read: readEvent(EVENT),
  fields: [CALENDAR, EVENT_ARG, START, END],
  expect: [{ path: 'status', oneOf: ['confirmed'] }],
};

/** delete_event: the event asked, read back as cancelled. */
const CANCEL_CHECK: ReadBackCheck = {
  created: { id: 'id', pattern: EVENT_ID },
  read: readEvent(z.object({ id: z.string(), status: z.string() })),
  fields: [CALENDAR, EVENT_ARG],
  expect: [{ path: 'status', oneOf: ['cancelled'] }],
};

type Cell = 'i2' | 'i3' | 'i4' | 'i5' | 'i6';

/** One rule table per write. Rows match the fact `governedBy`, so they apply to every Google Calendar account of the workspace. */
function eventRules(name: string, prefix: string, inputs: { id: Cell; name: string; field: string }[], denies: Deny[]) {
  const blank = Object.fromEntries(inputs.map((i) => [i.id, ''])) as Partial<Record<Cell, string>>;
  const jdm = buildDecisionTableJdm({
    name,
    inputs: [{ id: 'i1', name: 'Governed by', field: 'governedBy' }, ...inputs],
    outputs: [
      { id: 'o1', name: 'Allowed', field: 'allowed' },
      { id: 'o2', name: 'Code', field: 'code' },
      { id: 'o3', name: 'Message', field: 'message' },
    ],
    rules: [
      ...denies.map(([id, cells, code, message]) => ({
        _id: id, i1: `"${name}"`, ...blank, ...cells, o1: 'false', o2: `"${code}"`, o3: `"${message} (rule ${id})."`,
      })),
      { _id: `${prefix}-OK`, i1: `"${name}"`, ...blank, o1: 'true', o2: '""', o3: `"Within the Google Calendar rules (${denies.map((d) => d[0]).join(', ')})."` },
      { _id: 'not_governed', i1: '', ...blank, o1: 'true', o2: '""', o3: '""' },
    ],
  });
  return { name, jdm };
}

type Deny = [string, Partial<Record<Cell, string>>, string, string];
const EMPTY = '$ == null or len(trim($)) == 0';
const NO_CALENDAR: Deny = ['CAL-1', { i2: EMPTY }, 'CAL_CALENDAR_REQUIRED', 'Name the calendar: the event is read back on it'];
const NO_TIME = (id: string, cell: Cell, which: string): Deny => [id, { [cell]: EMPTY }, 'CAL_TIMES_REQUIRED', `An event needs its ${which} time, with its offset`];
const TIMES: { id: Cell; name: string; field: string }[] = [
  { id: 'i4', name: 'Start', field: 'args.startTime' },
  { id: 'i5', name: 'End', field: 'args.endTime' },
];

export function googleCalendarCreateRules() {
  return eventRules('google_calendar_create', 'CAL-CREATE', [
    { id: 'i2', name: 'Calendar', field: 'args.calendarId' },
    { id: 'i3', name: 'Title', field: 'args.summary' },
    ...TIMES,
  ], [
    NO_CALENDAR,
    ['CAL-2', { i3: EMPTY }, 'CAL_TITLE_REQUIRED', 'An event needs a title'],
    ['CAL-3', { i3: `len($) > ${GOOGLE_CALENDAR_MAX_SUMMARY}` }, 'CAL_TITLE_TOO_LONG', `An event title can be at most ${GOOGLE_CALENDAR_MAX_SUMMARY} characters`],
    NO_TIME('CAL-4', 'i4', 'start'),
    NO_TIME('CAL-5', 'i5', 'end'),
  ]);
}

export function googleCalendarMoveRules() {
  return eventRules('google_calendar_move', 'CAL-MOVE', [
    { id: 'i2', name: 'Calendar', field: 'args.calendarId' },
    { id: 'i3', name: 'Event', field: 'args.eventId' },
    ...TIMES,
  ], [
    NO_CALENDAR,
    ['CAL-6', { i3: EMPTY }, 'CAL_EVENT_REQUIRED', 'Name the event to move'],
    NO_TIME('CAL-4', 'i4', 'start'),
    NO_TIME('CAL-5', 'i5', 'end'),
  ]);
}

export function googleCalendarCancelRules() {
  return eventRules('google_calendar_cancel', 'CAL-CANCEL', [
    { id: 'i2', name: 'Calendar', field: 'args.calendarId' },
    { id: 'i3', name: 'Event', field: 'args.eventId' },
  ], [
    NO_CALENDAR,
    ['CAL-7', { i3: EMPTY }, 'CAL_EVENT_REQUIRED', 'Name the event to cancel'],
  ]);
}

export const GOOGLE_CALENDAR_CREATE_RULES = googleCalendarCreateRules();
export const GOOGLE_CALENDAR_MOVE_RULES = googleCalendarMoveRules();
export const GOOGLE_CALENDAR_CANCEL_RULES = googleCalendarCancelRules();

/** The arguments a write sent, as the record it would leave: only the listed fields, absent ones as null. */
const fieldsOf = (args: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(fields.map((f) => [f, args[f] ?? null]));

/**
 * dry run for create_event. It reads nothing: the new event has no id before it exists, and `list_events` has no
 * documented input or output (google-calendar.tools.docs.json), so no read of this contract can see the target. The
 * plan predicts the event from the arguments; the execute must carry the same arguments, within the TTL, once.
 */
export const GOOGLE_CALENDAR_CREATE_DRY_RUN: DryRunSpec = {
  kind: 'noTargetRead',
  reason: 'a new event has no id before it exists, and list_events has no documented input or output, so no read of this contract can see the target',
  predict: (args) => ({ ok: true, predicted: { event: fieldsOf(args, ['calendarId', 'summary', 'startTime', 'endTime', 'description', 'location']), status: 'created' } }),
};

/**
 * DM-6b dry run for update_event (a terminal move). The target is the event: it must read back confirmed, and the
 * plan predicts the event at the start and end asked.
 */
export const GOOGLE_CALENDAR_MOVE_DRY_RUN: DryRunSpec = {
  read: 'get_event',
  readArgs: (args) => (typeof args.eventId === 'string' && typeof args.calendarId === 'string' ? { eventId: args.eventId, calendarId: args.calendarId } : null),
  schema: z.object({ id: z.string(), status: z.string() }).passthrough(),
  predict: (args, current) => {
    const ev = current as { id: string; status: string };
    if (ev.status !== 'confirmed') return { ok: false, reason: `the event is ${ev.status}, not confirmed` };
    return { ok: true, predicted: { eventId: ev.id, startTime: args.startTime ?? null, endTime: args.endTime ?? null, status: 'confirmed' } };
  },
};

/**
 * DM-6b dry run for delete_event (high_risk, terminal: a cancel). The event must read back confirmed (a cancel of
 * a cancelled event is refused, not repeated).
 */
export const GOOGLE_CALENDAR_CANCEL_DRY_RUN: DryRunSpec = {
  read: 'get_event',
  readArgs: (args) => (typeof args.eventId === 'string' && typeof args.calendarId === 'string' ? { eventId: args.eventId, calendarId: args.calendarId } : null),
  schema: z.object({ id: z.string(), status: z.string() }).passthrough(),
  predict: (args, current) => {
    const ev = current as { id: string; status: string };
    if (ev.status !== 'confirmed') return { ok: false, reason: `the event is ${ev.status}, not confirmed` };
    return { ok: true, predicted: { eventId: ev.id, status: 'cancelled' } };
  },
};

export const GOOGLE_CALENDAR_CONTRACT = defineConnectorContract({
  connectorId: 'google-calendar',
  defaultRules: [GOOGLE_CALENDAR_CREATE_RULES, GOOGLE_CALENDAR_MOVE_RULES, GOOGLE_CALENDAR_CANCEL_RULES],
  tools: {
    get_event: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_events: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    list_calendars: { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' },
    create_event: {
      riskClass: 'committing_write',
      reversibility: 'compensatable',
      governedBy: 'google_calendar_create',
      noIdempotencyArg:
        'create_event takes no caller reference (its documented schema has no event id). A retry of one approved call replays from the gateway idempotency store; a lost response has no reconcile and stays with a person to check the calendar.',
      check: CREATE_CHECK,
      readBack: ['calendarId', 'summary', 'startTime', 'endTime', 'description', 'location'],
      // A publish is planned first; the plan reads nothing (the reason is in the spec).
      dryRun: GOOGLE_CALENDAR_CREATE_DRY_RUN,
      // §14: reach is the calendar's sharing and no read gives it, so the worst case.
      effect: 'publish',
      verbs: ['create'],
    },
    update_event: {
      riskClass: 'committing_write',
      reversibility: 'terminal',
      governedBy: 'google_calendar_move',
      noIdempotencyArg:
        'update_event targets the eventId the call names, and a move sets an absolute start and end: repeating it leaves the same state. Google takes no other caller reference.',
      check: MOVE_CHECK,
      dryRun: GOOGLE_CALENDAR_MOVE_DRY_RUN,
      readBack: ['calendarId', 'eventId', 'startTime', 'endTime'],
      argRoles: { eventId: 'ref' },
      // §14: reach is the calendar's sharing and the event's guests and no read gives it, so the worst case.
      effect: 'publish',
      verbs: ['update'],
    },
    delete_event: {
      riskClass: 'high_risk',
      reversibility: 'terminal',
      governedBy: 'google_calendar_cancel',
      noIdempotencyArg:
        'delete_event targets the eventId the call names; cancelling a cancelled event leaves it cancelled. Google takes no other caller reference.',
      check: CANCEL_CHECK,
      dryRun: GOOGLE_CALENDAR_CANCEL_DRY_RUN,
      readBack: ['calendarId', 'eventId'],
      argRoles: { eventId: 'ref' },
    },
  },
});
