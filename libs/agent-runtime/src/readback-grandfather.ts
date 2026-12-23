/**
 * rule 'writes_require_readback': the dated exemption list.
 *
 * A registered `committing_write` or `high_risk` tool must declare `readBack` (types.ts), an exact read of what
 * its write stored that the gateway runs after the handler and signs into the audit row. A tool that cannot yet
 * name its reader is listed HERE, by name, until READBACK_GRANDFATHER_EXPIRES_AT. Same pattern as
 * `connectors/dry-run.ts`: on and after the expiry `isReadBackGrandfathered` is false for every name, so the
 * gateway refuses to register a listed tool and `readback-grandfather.expiry.spec.ts` goes red while any name
 * remains. The list may only shrink: a new write tool gets a reader, never a new line here.
 *
 * EMPTY since (2026-11-02): every built-in committing_write / high_risk tool declares its own reader. Converted:
 * book_appointment, cancel_booking; command__memory_forget, command__budget_set, command__rule_propose,
 * shipyard_branch_fork, shipyard_branch_delete, shipyard_promote, shipyard_migrate, shipyard_settings_update,
 * sandbox.exec, sandbox.exec_by_rule, sandbox.exec_by_approval.
 */
export const READBACK_GRANDFATHER_EXPIRES_AT = Date.parse('2026-12-15T00:00:00Z');

export const READBACK_GRANDFATHERED: readonly string[] = [];

/**
 * True while the name is listed and the clock is before the expiry. `list` is the set to test against (the module's
 * own, which is EMPTY, unless a spec passes one to prove the mechanism still bites).
 */
export function isReadBackGrandfathered(toolName: string, nowMs: number, list: readonly string[] = READBACK_GRANDFATHERED): boolean {
  if (nowMs >= READBACK_GRANDFATHER_EXPIRES_AT) return false;
  return list.includes(toolName);
}

/** On or after the expiry, every name still listed (the suite goes red while any remain). */
export function expiredReadBackGrandfathers(nowMs: number, list: readonly string[] = READBACK_GRANDFATHERED): string[] {
  if (nowMs < READBACK_GRANDFATHER_EXPIRES_AT) return [];
  return [...list];
}
