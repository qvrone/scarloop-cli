/**
 * Which native tools are `vendor_key` for `write_settle@1`.
 *
 * A tool declares `keyFloor: { table, column }` on its definition, but declaring it changes nothing by itself. The
 * gateway treats the tool as `vendor_key` (and reads an in-doubt attempt by its own key) only when the declaration
 * equals this tool's entry in the pinned allow-list below.
 *
 * ADDING AN ENTRY needs EVIDENCE of a passing section 3.5 run, not text: a backend file `*.key-floor.postgres.spec.ts`
 * that calls `proveKeyFloor({ tool, table, column, ... })` (2 sequential runs and 50 parallel pairs, fixed in the
 * harness: exactly one row, the same value, no thrown error) and, on success, records a proof in
 * `evals/a71-settle/key-floor-proofs.json` (the live run is a human/loop step against a scratch database; CI cannot run it).
 * The proof pins the sha256 of the harness file, of every `handlerFiles` entry below and of the live spec, so changing any
 * of them invalidates it until the live spec is run again. `handlerFiles` must be the tool's real binding: the file that
 * registers the tool and a file exporting each function its handler calls (the gate reads both from the source).
 * `apps/backend-api/src/modules/agent/key-floor.allow-list.spec.ts` (a pure unit, no database) fails on an entry whose
 * proof is missing, stale or does not match.
 */

export type KeyFloor = Readonly<{ table: string; column: string }>;

/** An allow-list entry: the floor plus the repo-relative files the tool's handler lives in (what a proof pins). */
export type KeyFloorEntry = KeyFloor & Readonly<{ handlerFiles: readonly string[] }>;

/** Tool name -> its proven key floor. Every entry has its section 3.5 spec (see the file comment). */
export const KEY_FLOOR_ALLOW_LIST: Readonly<Record<string, KeyFloorEntry>> = Object.freeze({
  // S3a found same-key parallel pairs threw "Slot not available"; createAppointment now takes a key-scoped blocking
  // lock before its lookup, and the full run passes
  // (apps/backend-api/src/services/book-appointment.key-floor.postgres.spec.ts). handlerFiles = the registration
  // (booking.tool.ts) and the function its handler calls (createAppointment).
  book_appointment: Object.freeze({
    table: 'appointments',
    column: 'idempotency_key',
    handlerFiles: Object.freeze(['libs/agent-runtime/src/tools/booking.tool.ts', 'apps/backend-api/src/services/booking.service.ts']),
  }),
});

/** A plain lower-case SQL identifier. The generic reader interpolates only allow-listed names, and only these. */
export const KEY_FLOOR_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * The floor the gateway may use for this tool: its declared `keyFloor` when that equals the tool's allow-list entry,
 * else undefined (the tool stays `manual`). `allowList` is replaceable only by unit tests (the gateway's
 * `keyFloorAllowListForTests`; a grep spec keeps it out of composition roots).
 */
export function effectiveKeyFloor(
  definition: { name: string; keyFloor?: KeyFloor },
  allowList: Readonly<Record<string, KeyFloor>> = KEY_FLOOR_ALLOW_LIST,
): KeyFloor | undefined {
  const declared = definition.keyFloor;
  if (!declared) return undefined;
  const allowed = Object.prototype.hasOwnProperty.call(allowList, definition.name) ? allowList[definition.name] : undefined;
  if (!allowed || allowed.table !== declared.table || allowed.column !== declared.column) return undefined;
  if (!KEY_FLOOR_IDENTIFIER.test(allowed.table) || !KEY_FLOOR_IDENTIFIER.test(allowed.column)) return undefined;
  return allowed;
}
