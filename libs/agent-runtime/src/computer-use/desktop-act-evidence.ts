/**
 * Agent-written desktop rules, the evidence half: what a confirmed `computer_use.act` read-back signs into its
 * `tool_call_audit` row, so a later rule proposal can be checked against facts the server holds.
 *
 * Why the proof string. The audit row signs `args` and `policy.readBack {rule, status, proof}`; the handler's result
 * (the element the gate resolved, the effect's verdict before the act) is not part of the row, and the record shape
 * (types.ts) and the gateway are frozen. The read-back hook is the one place that sees the result and whose output is
 * signed, so a confirmed desktop read-back appends one marker to its proof:
 *
 *   ... holds act-evidence:<base64url of {"v":1,"role":…,"name":…,"path":[…],"before":…}>
 *
 * `role`/`name`/`path` are the element the gate RESOLVED and acted on (never the model's words); `before` is the
 * declared effect judged on the snapshot taken just before the one perform (`ActAndVerifyOutcome.beforeVerdict`), or
 * `unknown` when there was none (retry, reconcile, escalation, failed before-capture).
 *
 * Reading it back is exact, never a parse of prose: the whole proof is rebuilt from the row's own signed `args` and
 * the decoded marker, for both ways a call is verified, and must equal the stored proof character for character. A
 * marker written by anyone else (an element name, a selector the model chose), a proof the gateway cut at 500
 * characters, or one the sensitive-value scrub changed does not rebuild, so it is no evidence at all.
 */
import type { ExpectedEffect, VerifyVerdict } from './verify.js';

/** The gateway keeps the first 500 characters of a read-back proof. */
export const READBACK_PROOF_LIMIT = 500;
export const ACT_EVIDENCE_TAG = 'act-evidence:';

export type DesktopVerifiedBy = 'delivery_and_readback' | 'observed_transition';
export type EvidenceBefore = VerifyVerdict | 'unknown';

export interface ActEvidenceMarker {
  v: 1;
  role: string;
  name: string | null;
  path: string[];
  before: EvidenceBefore;
}

const BEFORE = new Set<string>(['matched', 'mismatched', 'ambiguous', 'unknown']);

const OBSERVED_TRANSITION_NOTE =
  ' (verified by observed transition: it did not hold before the action, agent-desktop reported delivered_unverified)';

const selectorText = (effect: ExpectedEffect) =>
  `${effect.selector.role} ${effect.selector.name === null ? '(unnamed)' : JSON.stringify(effect.selector.name)}`;

/** The proof of a confirmed desktop read-back without a marker: exactly the text the act has always signed. */
export function confirmedDesktopProofText(app: string, effect: ExpectedEffect, verifiedBy: DesktopVerifiedBy | undefined): string {
  const how = verifiedBy === 'observed_transition' ? OBSERVED_TRANSITION_NOTE : '';
  return `fresh agent-desktop snapshot of ${JSON.stringify(app)}: ${effect.kind} on ${selectorText(effect)} holds${how}`;
}

function encodeMarker(marker: ActEvidenceMarker): string {
  // Fixed key order, so decoding and re-encoding a marker reproduces it exactly.
  const canonical = { v: 1, role: marker.role, name: marker.name, path: [...marker.path], before: marker.before };
  return Buffer.from(JSON.stringify(canonical), 'utf8').toString('base64url');
}

/**
 * The proof a confirmed desktop read-back signs. With a marker, the marker is appended only when the whole proof
 * stays within READBACK_PROOF_LIMIT; otherwise the plain text is returned (no evidence, never a cut marker).
 */
export function confirmedDesktopProof(input: {
  app: string;
  effect: ExpectedEffect;
  verifiedBy: DesktopVerifiedBy | undefined;
  marker?: ActEvidenceMarker;
}): string {
  const text = confirmedDesktopProofText(input.app, input.effect, input.verifiedBy);
  if (!input.marker) return text;
  const withMarker = `${text} ${ACT_EVIDENCE_TAG}${encodeMarker(input.marker)}`;
  return withMarker.length <= READBACK_PROOF_LIMIT ? withMarker : text;
}

function isEffect(value: unknown): value is ExpectedEffect {
  if (typeof value !== 'object' || value === null) return false;
  const e = value as { kind?: unknown; selector?: unknown };
  if (!['present', 'absent', 'value', 'state'].includes(e.kind as string)) return false;
  const s = e.selector as { role?: unknown; name?: unknown } | null;
  return typeof s === 'object' && s !== null && typeof s.role === 'string' && (s.name === null || typeof s.name === 'string');
}

function decodeMarker(encoded: string): ActEvidenceMarker | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const m = parsed as Record<string, unknown>;
  if (Object.keys(m).length !== 5 || m.v !== 1) return null;
  if (typeof m.role !== 'string' || m.role.length === 0) return null;
  if (m.name !== null && typeof m.name !== 'string') return null;
  if (!Array.isArray(m.path) || !m.path.every((p) => typeof p === 'string')) return null;
  if (typeof m.before !== 'string' || !BEFORE.has(m.before)) return null;
  return { v: 1, role: m.role, name: m.name as string | null, path: m.path as string[], before: m.before as EvidenceBefore };
}

export interface ReadActEvidence {
  marker: ActEvidenceMarker;
  verifiedBy: DesktopVerifiedBy;
  effect: ExpectedEffect;
}

/**
 * The evidence a confirmed act's signed proof carries, or null. Null for: no marker, a marker that does not decode
 * to exactly the shape above, a proof that does not rebuild exactly from the row's own `args` and the marker, and an
 * observed transition whose marker does not say the effect was absent before (the two must agree).
 */
export function readActEvidence(args: Record<string, unknown>, proof: unknown): ReadActEvidence | null {
  if (typeof proof !== 'string' || typeof args.app !== 'string' || !isEffect(args.expectedEffect)) return null;
  const found = /\sact-evidence:([A-Za-z0-9_-]+)$/.exec(proof);
  if (!found) return null;
  const marker = decodeMarker(found[1]);
  if (!marker) return null;
  for (const verifiedBy of ['delivery_and_readback', 'observed_transition'] as const) {
    if (confirmedDesktopProof({ app: args.app, effect: args.expectedEffect, verifiedBy, marker }) !== proof) continue;
    if (verifiedBy === 'observed_transition' && marker.before !== 'mismatched') return null;
    return { marker, verifiedBy, effect: args.expectedEffect };
  }
  return null;
}
