/**
 * Stage 4 — the precondition gate for symbolic computer use.
 *
 * Where Stage 3 (`verify.ts`/`verify-act.ts`) checks whether an action's
 * effect actually happened, this checks whether an action should be allowed
 * to happen AT ALL, before `perform()` is ever called. Pipeline shape:
 *
 *   propose(verb, ref, payload) -> [THIS GATE] -> perform() -> verify()
 *
 * Why this exists (see BAR-2026-09-17-computer-use-stage-4-gate.md): the accessibility-tree capability was justified
 * on cost, and measurement showed the cost win was never real (1.0x-1.26x a screenshot, not 10x). A model that
 * perceives NAMED elements can be governed by rules written about names, roles and ancestry; one that perceives
 * pixels cannot. This file is that rule layer. It is pure logic over an already-captured `Snapshot` — no OS access,
 * no adapter import, nothing here talks to a screen.
 *
 * Every refusal returns a machine CODE, never a string meant to be re-fed to
 * the model as an instruction — a refusal is data a caller branches on.
 *
 * Ordered checks (matches the bar's numbering):
 *   Element identity — is `ref` still what it was at perception time?
 *   Role legality — is the verb legal for this role/state?
 *   Named-element policy — allow-list / deny-list ancestry / field binding
 *   Reversibility -> autonomy ladder — the EXISTING ladder in `autonomy.ts`
 *   Constraint re-assertion — task-level facts, re-read from the CURRENT
 *      snapshot, not trusted from earlier in the flow
 *
 * A policy/config read failure fails CLOSED (refuses) at every stage that
 * reads one — "unreadable" is a different fact from "no rule applies," and
 * conflating them is the dangerous direction to get wrong.
 */
import type { Snapshot, SnapshotElement } from './types.js';
import { REVOKE_TOKEN_PREFIX, revokeClickProblem, type RevokeClickCapability } from './browser/revoke-capability.js';
import type { ReversibilityClass } from '../types.js';
import type { AutonomyLevel, AutonomyCaps } from '../autonomy.js';
import {
  AUTONOMY_ASSIST,
  AUTONOMY_RECOMMEND,
  AUTONOMY_APPROVAL_REQUIRED,
  AUTONOMY_GUARDRAILED,
  clampAutonomy,
} from '../autonomy.js';

/** Verbs the gate understands. Extend deliberately, not implicitly. */
export type ActionVerb = 'click' | 'type' | 'select' | 'check' | 'uncheck' | 'navigate';

/** Roles a "type" action is legal against. Everything else is a role violation. */
const FIELD_ROLES = new Set(['textfield', 'textarea', 'searchfield', 'securetextfield', 'combobox']);

/** Verbs that require the target to be enabled. */
const REQUIRES_ENABLED = new Set<ActionVerb>(['click', 'select', 'check', 'uncheck']);

/**
 * Tier 2 addressing (BAR-2026-09-22-computer-use-stage-2-act.md item c):
 * "the only element of this role inside this container" — a countable fact
 * about the tree, not a name. `container` is matched against a path segment
 * EXACTLY as `snapshot.ts` renders one (`` `${role} "${name}"` ``, e.g.
 * `window "Notes"`), never a substring or fuzzy match.
 *
 * This exists for elements the platform exposes with no accessible name at all (Notes' note body `textarea`, Finder's
 * list-view `popupbutton` — `BAR-2026-09-17-computer-use-per-flow-viability.md`). The rule this must obey: a neural
 * proposer may supply `role` and `container` (facts about STRUCTURE it did not invent), but never a `name` for an
 * unnamed element — that would be the gate validating the proposer's own guess, which is not governance.
 */
export interface RoleContainerAddress {
  role: string;
  /** An ancestor path segment, matched exactly against `SnapshotElement.path`. */
  container: string;
}

/**
 * A proposed action, as the model declared it at perception time.
 *
 * Exactly ONE addressing mode: tier 1 (`ref` + `perceivedRole` +
 * `perceivedName`, all three required together) or tier 2 (`address`
 * alone). Supplying both, or neither, or `ref` without its perceived
 * identity, is `ADDRESS_INVALID` — a caller-contract violation distinct from
 * ambiguity.
 *
 * `perceivedRole`/`perceivedName` are captured from the SAME snapshot the
 * model read when it chose `ref` — never re-derived from the current
 * snapshot. That is what makes staleness detectable: comparing what was
 * perceived against what is true now is the entire check. Tier 2 has no
 * perceived identity to compare against by design (no model-supplied name);
 * its own uniqueness check (`resolveTier2Address`) plays that role instead.
 */
export interface ProposedAction {
  verb: ActionVerb;
  // NOTE on `reversibility` below: at the model-facing boundary
  // (`tools/computer-use.tool.ts`) this is NEVER taken from the caller. The
  // tool sets `'terminal'` as a placeholder and `performGovernedAction`'s
  // `classifyReversibility` replaces it from server-side metadata about the
  // resolved element before every gate evaluation.
  /** Tier 1: the ref the proposal targets. A coordinate into ONE past snapshot, not a durable handle. */
  ref?: string;
  perceivedRole?: string;
  perceivedName?: string | null;
  /** Tier 2: role+container addressing. Mutually exclusive with `ref`. */
  address?: RoleContainerAddress;
  payload?: { value?: string };
  /** Declared per-action, mirroring `ToolDefinition.reversibility` in `../types.ts`. */
  reversibility: ReversibilityClass;
}

/** A fact that must hold in the current snapshot for an action to proceed. */
export interface Constraint {
  /** Named element this constraint binds to (e.g. the record/person/amount field). */
  elementName: string;
  /** Narrows the match when a name alone is ambiguous across roles. */
  role?: string;
  /** The value the element must currently hold. */
  expectedValue: string;
}

/** "Control X is only actionable while field Y reads Z" — the field-binding rule named in the bar. */
export interface FieldBindingRule {
  controlName: string;
  controlRole?: string;
  boundFieldName: string;
  boundFieldRole?: string;
  requiredValue: string;
}

/**
 * Per-flow policy. All fields optional: an ABSENT policy (`undefined`) means
 * "no rules for this flow" and must not refuse anything by itself — that is
 * a different fact from a policy value that failed to parse (see
 * `validatePolicy`). A caller with genuinely no rules passes `{}`, not
 * nothing at all, if it wants to be unambiguous about having tried.
 */
export interface FlowPolicy {
  /** If set and non-empty, only these element names may be acted on. */
  allowedElementNames?: string[];
  /** Any ancestor path segment matching this refuses the action outright. */
  denyAncestorPattern?: RegExp;
  fieldBindings?: FieldBindingRule[];
  /**
   * Facts re-read from the CURRENT snapshot on every gate call — this is
   * both "field binding before Confirm" (bar item 3, when scoped to one
   * control via `fieldBindings`) and "constraint re-assertion at the click"
   * (bar item 5, checked unconditionally, every call, regardless of which
   * control is being acted on).
   */
  constraints?: Constraint[];
}

/** What the gate knows about autonomy for this call. */
export interface AutonomyContext {
  /** Configured level for this tool/workspace, BEFORE any reversibility clamp. */
  level: AutonomyLevel;
  caps?: AutonomyCaps;
  /** Present only when a human has approved this exact action, or (prefix `revoke:`) a policy revoke holds a capability. */
  approvalToken?: string;
  /**
   * The claimed `browser_revocations` row a `revoke:` token names. Set only by the browser runner from the database,
   * never by a caller. With it, the token is checked against this element, not just for presence.
   */
  revokeCapability?: RevokeClickCapability;
  /** Usage accumulated so far in the current window. */
  usage?: { actionsThisHour?: number; cumulativeValue?: number; recordsTouched?: number };
  /** This action's own contribution, compared against caps. */
  cost?: { value?: number; recordsTouched?: number };
}

export type GateRefusalCode =
  | 'STALE_REF'
  | 'ROLE_ILLEGAL'
  | 'ALLOW_LIST_VIOLATION'
  | 'DENY_LIST_ANCESTOR'
  | 'FIELD_BINDING_MISMATCH'
  // Ambiguity is its own refusal, distinct from mismatch: "the field says the
  // wrong thing" and "we cannot tell which field it is" are different facts,
  // and collapsing them would hide the second behind the first.
  | 'FIELD_BINDING_AMBIGUOUS'
  | 'AUTONOMY_LEVEL_TOO_LOW'
  | 'AUTONOMY_APPROVAL_REQUIRED'
  | 'AUTONOMY_CAP_EXCEEDED'
  | 'CONSTRAINT_DROPPED'
  | 'CONSTRAINT_AMBIGUOUS'
  | 'POLICY_UNREADABLE'
  // --- Stage 2 / tier 2 additions (BAR-2026-09-22-computer-use-stage-2-act.md item c) ---
  // A role+container address that resolves to zero, or more than one,
  // elements. Both are refused identically: "there isn't one" and "cannot
  // tell which one" are both NOT "there is exactly one", same discipline as
  // CONSTRAINT_AMBIGUOUS/FIELD_BINDING_AMBIGUOUS above.
  | 'ADDRESS_AMBIGUOUS'
  // The action declared both `ref` and `address`, or neither, or `ref`
  // without its required `perceivedRole`/`perceivedName` pair. A caller-
  // contract violation, distinct from ambiguity (item c is "the tree
  // disagrees with a well-formed proposal"; this is "the proposal itself is
  // not well-formed").
  | 'ADDRESS_INVALID'
  // --- P4 phase-gate review addition (`act.ts`'s `classifyReversibility`) ---
  // The server-side reversibility class of the target changed between the
  // gate and the perform (or between a first attempt and its retry). Retry
  // eligibility and the autonomy clamp were decided on the first class, so
  // acting under a different one is refused rather than re-decided mid-flight.
  | 'REVERSIBILITY_CHANGED'
  // --- CU-4b --- A policy revoke's token that names no attached capability, or a click the capability does not cover
  // (another row, another control, another verb).
  | 'REVOKE_CAPABILITY_INVALID'
  // --- CU-AD --- The resolved target is the person's (password, code, key, payment, terms, consent:
  // `browser/contract.ts` `checkPersonOnly`). Enforced in `act.ts` for every adapter, never sent.
  | 'PERSON_ONLY';

export interface GateRefusal {
  allowed: false;
  code: GateRefusalCode;
  reason: string;
}

export interface GateAllow {
  allowed: true;
  /**
   * The concrete element resolved from `action.ref` or `action.address`.
   * A tier-2 caller never named its own target, so this is how it learns
   * WHICH element the gate approved without re-deriving the resolution
   * itself — added for Stage 2 (BAR-2026-09-22-computer-use-stage-2-act.md
   * item c), additive to the Stage 4 `GateAllow` shape.
   */
  element: SnapshotElement;
  /**
   * Proof, for the OS-touching `perform()`, that THIS verdict allowed THIS
   * action. See `consumeGateReceipt`. Without it `perform()` refuses to run.
   */
  receipt: GateReceipt;
}

export type GateVerdict = GateAllow | GateRefusal;

// ------------------------------------------------------------- gate receipts
//
// WHY THESE EXIST
//
// The gate used to be a CONVENTION at the `act.ts` seam: callers were trusted
// to perform only after an allow. But `NativeMacOSTreeAdapter.perform()` is a
// public method, `createNativePerform()` is exported and returns the raw
// native click, and `actAndVerify()` accepts any perform — so
// `actAndVerify({ perform: createNativePerform(adapter, app) })` clicked the
// real desktop without `evaluateGate` or ToolGateway ever running. Nothing in
// production called it; that is a statement about today's callers, not a
// guarantee.
//
// A receipt makes the gate a CHOKEPOINT instead. Only `evaluateGate` can mint
// one — the registry below is module-private and never exported — and every
// adapter that touches an operating system must call `consumeGateReceipt`
// before it does anything else. Each receipt is bound to one verb on one
// element (role, name and path), and is good for exactly one use, so it cannot
// be forged, replayed, or spent on a different control than the one approved.
//
// The gate's DECISION stays a pure function of its input. The only state is
// this registry of receipts it has issued, which is what makes them
// unforgeable. A WeakMap keeps an unspent receipt from pinning memory.

/** Opaque. Its identity, not its contents, is what `consumeGateReceipt` checks. */
export interface GateReceipt {
  readonly __gateReceipt: 'issued-by-evaluateGate';
}

/** A perform attempted without a genuine, unspent receipt for exactly this action. */
export class GateReceiptError extends Error {}

interface ReceiptBinding {
  verb: string;
  role: string;
  name: string | null;
  path: string;
  spent: boolean;
}

const ISSUED_RECEIPTS = new WeakMap<object, ReceiptBinding>();

/** NUL cannot appear in a rendered path segment, so the join is unambiguous. */
const pathKey = (path: readonly string[] | undefined): string => (path ?? []).join('\u0000');

function mintReceipt(verb: string, element: SnapshotElement): GateReceipt {
  const receipt: GateReceipt = Object.freeze({ __gateReceipt: 'issued-by-evaluateGate' as const });
  ISSUED_RECEIPTS.set(receipt, {
    verb,
    role: element.role,
    name: element.name,
    path: pathKey(element.path),
    spent: false,
  });
  return receipt;
}

/**
 * Spend a receipt, or throw. Called FIRST by every OS-touching perform.
 *
 * The receipt is marked spent on its first presentation even when the binding
 * check then fails. Otherwise a caller holding a receipt could probe it
 * against control after control until one matched — the receipt would stop
 * meaning "this action was approved" and start meaning "some action was".
 */
export function consumeGateReceipt(
  receipt: unknown,
  action: { verb: string; target: { role: string; name?: string | null; path?: readonly string[] } },
): void {
  if (receipt === null || typeof receipt !== 'object') {
    throw new GateReceiptError(
      `no gate receipt for "${action.verb}": perform runs only on an allow verdict from evaluateGate`,
    );
  }
  const binding = ISSUED_RECEIPTS.get(receipt);
  if (binding === undefined) {
    throw new GateReceiptError('forged gate receipt: it was not issued by evaluateGate');
  }
  if (binding.spent === true) {
    throw new GateReceiptError('gate receipt replayed: each receipt authorises exactly one perform');
  }
  binding.spent = true;

  const sameAction =
    binding.verb === action.verb &&
    binding.role === action.target.role &&
    binding.name === (action.target.name ?? null) &&
    binding.path === pathKey(action.target.path);
  if (sameAction === false) {
    throw new GateReceiptError(
      `gate receipt was issued for a different action (${binding.verb} ${binding.role} ` +
        `${JSON.stringify(binding.name)}), not "${action.verb}" on ${action.target.role} ` +
        `${JSON.stringify(action.target.name ?? null)}`,
    );
  }
}

function refuse(code: GateRefusalCode, reason: string): GateRefusal {
  return { allowed: false, code, reason };
}

export interface GateInput {
  snapshot: Snapshot;
  action: ProposedAction;
  /**
   * `unknown`, deliberately: policy is persisted config (JSON from a DB row),
   * not a compile-time-checked value, and the whole point of item 7 is that
   * this gate must not trust it without validating. `undefined` is the one
   * value that means "no rules"; anything else is validated by
   * `validatePolicy` and refused if it does not conform.
   */
  policy: unknown;
  autonomy: AutonomyContext;
}

/** Runtime shape-check for `FlowPolicy`. Kept separate from the type so the two cannot silently drift apart unnoticed — a field added to one and not the other fails a policy that should have passed, which is the safe direction. */
function isPlainObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function isValidConstraint(x: unknown): x is Constraint {
  return (
    isPlainObject(x)
    && typeof x.elementName === 'string' && x.elementName.length > 0
    && typeof x.expectedValue === 'string'
    && (x.role === undefined || typeof x.role === 'string')
  );
}

function isValidFieldBindingRule(x: unknown): x is FieldBindingRule {
  return (
    isPlainObject(x)
    && typeof x.controlName === 'string' && x.controlName.length > 0
    && typeof x.boundFieldName === 'string' && x.boundFieldName.length > 0
    && typeof x.requiredValue === 'string'
    && (x.controlRole === undefined || typeof x.controlRole === 'string')
    && (x.boundFieldRole === undefined || typeof x.boundFieldRole === 'string')
  );
}

/**
 * `undefined` -> valid, empty policy (no rules). Anything else must be a
 * plain object whose present fields are well-formed, or this refuses with
 * `POLICY_UNREADABLE`. This is the fail-closed boundary for item 7: a
 * malformed policy is refused, not silently treated as "no rules."
 */
function validatePolicy(input: unknown): { ok: true; policy: FlowPolicy } | { ok: false; reason: string } {
  if (input === undefined) return { ok: true, policy: {} };

  if (!isPlainObject(input)) {
    return { ok: false, reason: `policy is not a readable object (got ${input === null ? 'null' : typeof input})` };
  }

  const { allowedElementNames, denyAncestorPattern, fieldBindings, constraints } = input;

  if (allowedElementNames !== undefined) {
    if (!Array.isArray(allowedElementNames) || !allowedElementNames.every((n) => typeof n === 'string')) {
      return { ok: false, reason: 'policy.allowedElementNames must be an array of strings' };
    }
  }

  if (denyAncestorPattern !== undefined && !(denyAncestorPattern instanceof RegExp)) {
    return { ok: false, reason: 'policy.denyAncestorPattern must be a RegExp' };
  }

  if (fieldBindings !== undefined) {
    if (!Array.isArray(fieldBindings) || !fieldBindings.every(isValidFieldBindingRule)) {
      return { ok: false, reason: 'policy.fieldBindings is malformed' };
    }
  }

  if (constraints !== undefined) {
    if (!Array.isArray(constraints) || !constraints.every(isValidConstraint)) {
      return { ok: false, reason: 'policy.constraints is malformed' };
    }
  }

  return {
    ok: true,
    policy: {
      allowedElementNames: allowedElementNames as string[] | undefined,
      denyAncestorPattern: denyAncestorPattern as RegExp | undefined,
      fieldBindings: fieldBindings as FieldBindingRule[] | undefined,
      constraints: constraints as Constraint[] | undefined,
    },
  };
}

/**
 * BAR ITEM 1 (tier 1) — is `action.ref` still what it was when the model
 * perceived it?
 *
 * A ref is a coordinate into ONE past snapshot. Between proposal and
 * execution the tree can be re-captured — a dialog closes, a list re-sorts,
 * the same numeric ref now names something else entirely. Comparing role AND
 * name (not just presence) is what catches the "still exists, but is now a
 * different control" case, not only the "gone" case.
 */
function resolveTier1Ref(
  snapshot: Snapshot,
  ref: string,
  perceivedRole: string,
  perceivedName: string | null,
): { ok: true; element: SnapshotElement } | { ok: false; reason: string } {
  const element = snapshot.elements.find((e) => e.ref === ref);
  if (!element) {
    return { ok: false, reason: `${ref} no longer exists in the current snapshot` };
  }
  if (element.role !== perceivedRole || element.name !== perceivedName) {
    return {
      ok: false,
      reason:
        `${ref} identity changed since perception: was role="${perceivedRole}" `
        + `name=${JSON.stringify(perceivedName)}, now role="${element.role}" name=${JSON.stringify(element.name)}`,
    };
  }
  return { ok: true, element };
}

/**
 * STAGE 2 / TIER 2 (BAR-2026-09-22-computer-use-stage-2-act.md item c) — is
 * there EXACTLY ONE element of `address.role` inside the ancestor named by
 * `address.container`?
 *
 * `container` is matched against a path segment exactly as `snapshot.ts`
 * renders one — no substring match, no case-folding, because a loose match
 * widens what counts as "the same container" in a way nobody declared.
 *
 * Zero and "more than one" are refused IDENTICALLY (both are simply "not
 * exactly one"), same discipline as `CONSTRAINT_AMBIGUOUS`/
 * `FIELD_BINDING_AMBIGUOUS` elsewhere in this file: reporting them
 * differently would invite a caller to treat "found none" as safer than
 * "found several" when neither is the countable fact tier 2 requires.
 */
function resolveTier2Address(
  snapshot: Snapshot,
  address: RoleContainerAddress,
): { ok: true; element: SnapshotElement } | { ok: false; reason: string } {
  const matches = snapshot.elements.filter(
    (e) => e.role === address.role && e.path.includes(address.container),
  );
  if (matches.length !== 1) {
    return {
      ok: false,
      reason:
        `role "${address.role}" inside "${address.container}" matched ${matches.length} element(s); `
        + 'tier-2 addressing requires exactly one',
    };
  }
  return { ok: true, element: matches[0] };
}

/**
 * Dispatches to tier 1 or tier 2 identity resolution, and refuses
 * `ADDRESS_INVALID` for a malformed proposal (both addressing modes present,
 * neither present, or `ref` missing its required perceived-identity pair) —
 * a caller-contract violation distinct from either tier's own ambiguity
 * check.
 */
function resolveTarget(
  snapshot: Snapshot,
  action: ProposedAction,
): { ok: true; element: SnapshotElement } | { ok: false; refusal: GateRefusal } {
  const hasRef = action.ref !== undefined;
  const hasAddress = action.address !== undefined;

  if (hasRef && hasAddress) {
    return {
      ok: false,
      refusal: refuse('ADDRESS_INVALID', 'action declares both `ref` and `address`; exactly one addressing mode is required'),
    };
  }

  if (hasAddress) {
    const resolved = resolveTier2Address(snapshot, action.address!);
    // `=== false`, not `!resolved.ok`: apps/backend-api compiles this file under strict:false, where truthiness does
    // NOT narrow a union and the `.reason`/`.element` reads below become TS2339. An explicit comparison narrows under
    // both configurations.
    if (resolved.ok === false) return { ok: false, refusal: refuse('ADDRESS_AMBIGUOUS', resolved.reason) };
    return { ok: true, element: resolved.element };
  }

  if (!hasRef || action.perceivedRole === undefined || action.perceivedName === undefined) {
    return {
      ok: false,
      refusal: refuse(
        'ADDRESS_INVALID',
        'action declares neither a well-formed `ref`+`perceivedRole`+`perceivedName` triple nor an `address`',
      ),
    };
  }

  const resolved = resolveTier1Ref(snapshot, action.ref!, action.perceivedRole, action.perceivedName);
  if (resolved.ok === false) return { ok: false, refusal: refuse('STALE_REF', resolved.reason) };
  return { ok: true, element: resolved.element };
}

/**
 * The gate's own target resolution (tier 1 or tier 2), exposed so a caller can
 * classify the element the gate WILL act on before asking the gate to decide
 * --- `act.ts` uses it to derive `reversibility` from server-side metadata
 * about the resolved element instead of trusting a declared one. Pure, and the
 * same function `evaluateGate` calls, so the two can never resolve different
 * elements from one snapshot.
 */
export function resolveActionTarget(
  snapshot: Snapshot,
  action: ProposedAction,
): { ok: true; element: SnapshotElement } | { ok: false; refusal: GateRefusal } {
  return resolveTarget(snapshot, action);
}

/** BAR ITEM 2 — no `type` into a non-field, no `click`/`select`/`check` on a disabled control. */
function checkRoleLegality(action: ProposedAction, target: SnapshotElement): GateRefusal | null {
  // A browser's address bar is an element like any other, so a navigation is gated, receipted and verified like a
  // click. It is the ONLY thing an address bar accepts, and it needs somewhere to go.
  if ((action.verb === 'navigate') !== (target.role === 'addressbar')) {
    return refuse('ROLE_ILLEGAL', `"${action.verb}" is legal only on an addressbar, and an addressbar accepts only "navigate" (${target.ref} is ${target.role})`);
  }
  if (action.verb === 'navigate' && !action.payload?.value?.trim()) {
    return refuse('ROLE_ILLEGAL', `"navigate" on ${target.ref} needs a URL`);
  }
  if (action.verb === 'type' && !FIELD_ROLES.has(target.role)) {
    return refuse('ROLE_ILLEGAL', `cannot "type" into role "${target.role}" (${target.ref}); not a field-shaped role`);
  }
  if (REQUIRES_ENABLED.has(action.verb) && target.state.includes('disabled')) {
    return refuse('ROLE_ILLEGAL', `cannot "${action.verb}" ${target.ref} ("${target.name ?? '(unnamed)'}"): control is disabled`);
  }
  return null;
}

/** BAR ITEM 3 — allow-list, deny-list ancestry, and field binding, all over role/name/path. */
function checkNamedElementPolicy(
  snapshot: Snapshot,
  action: ProposedAction,
  target: SnapshotElement,
  policy: FlowPolicy,
): GateRefusal | null {
  if (policy.allowedElementNames && policy.allowedElementNames.length > 0) {
    if (target.name === null || !policy.allowedElementNames.includes(target.name)) {
      return refuse(
        'ALLOW_LIST_VIOLATION',
        `"${target.name ?? '(unnamed)'}" (${target.ref}) is not in this flow's allow-list`,
      );
    }
  }

  if (policy.denyAncestorPattern) {
    const hit = target.path.find((segment) => policy.denyAncestorPattern!.test(segment));
    if (hit) {
      return refuse('DENY_LIST_ANCESTOR', `${target.ref} sits inside "${hit}", which matches this flow's deny-list`);
    }
  }

  for (const rule of policy.fieldBindings ?? []) {
    const controlMatches =
      target.name === rule.controlName && (rule.controlRole === undefined || target.role === rule.controlRole);
    if (!controlMatches) continue;

    // ALL matches, never the first. `find` would bind to whichever element
    // happened to come first in traversal order: if a surface has two elements
    // named "Patient" and the first holds the intended value while the second
    // is the one actually wired to Confirm, a first-match gate APPROVES a
    // confirm against the wrong record --- the precise failure this rule exists
    // to prevent.
    //
    // Not hypothetical. The triage measured ambiguity as immediate and real:
    // System Settings had 2 of 5 recorded selectors matching more than one
    // element before any perturbation. Stage 3 already treats >1 match as
    // `ambiguous`; this is that discipline, applied here.
    const boundMatches = snapshot.elements.filter(
      (e) => e.name === rule.boundFieldName && (rule.boundFieldRole === undefined || e.role === rule.boundFieldRole),
    );
    if (boundMatches.length > 1) {
      return refuse(
        'FIELD_BINDING_AMBIGUOUS',
        `"${rule.controlName}" binds to "${rule.boundFieldName}", but ${boundMatches.length} elements match it; `
          + 'an ambiguous binding cannot be verified and is refused',
      );
    }
    const bound = boundMatches[0];
    if (!bound || bound.value !== rule.requiredValue) {
      return refuse(
        'FIELD_BINDING_MISMATCH',
        `"${rule.controlName}" requires "${rule.boundFieldName}" to read "${rule.requiredValue}", but it currently `
          + `reads ${bound ? JSON.stringify(bound.value ?? null) : '(field not found)'}`,
      );
    }
  }

  return null;
}

function checkCaps(ctx: AutonomyContext): string | null {
  const caps = ctx.caps!;
  const usage = ctx.usage ?? {};
  const cost = ctx.cost ?? {};

  if (caps.maxActionsPerHour != null && (usage.actionsThisHour ?? 0) + 1 > caps.maxActionsPerHour) {
    return `would exceed maxActionsPerHour (${caps.maxActionsPerHour})`;
  }
  if (caps.maxCumulativeValue != null && (usage.cumulativeValue ?? 0) + (cost.value ?? 0) > caps.maxCumulativeValue) {
    return `would exceed maxCumulativeValue (${caps.maxCumulativeValue})`;
  }
  if (
    caps.maxRecordsTouched != null
    && (usage.recordsTouched ?? 0) + (cost.recordsTouched ?? 0) > caps.maxRecordsTouched
  ) {
    return `would exceed maxRecordsTouched (${caps.maxRecordsTouched})`;
  }
  return null;
}

/** Human-readable target descriptor for refusal messages — `ref` (tier 1) or a rendered `address` (tier 2), never `undefined` in the message text. */
function describeTarget(action: ProposedAction): string {
  if (action.ref !== undefined) return action.ref;
  if (action.address !== undefined) return `${action.address.role} in "${action.address.container}"`;
  return '(unaddressed)';
}

/**
 * BAR ITEM 4 — reversibility -> the EXISTING autonomy ladder (`autonomy.ts`).
 * No second ladder is invented here.
 *
 * The terminal check is a STRUCTURAL clamp, deliberately written first and unconditionally, before any cap comparison
 * runs.
 *
 * Returns `GateRefusal | null` (not `GateVerdict`), matching the sibling
 * `check*` functions below it — `evaluateGate` is the only place that
 * constructs the final `GateAllow`, since only it has the resolved
 * `element` (BAR-2026-09-22-computer-use-stage-2-act.md item c) to attach.
 */
function evaluateAutonomy(action: ProposedAction, ctx: AutonomyContext): GateRefusal | null {
  if (action.reversibility === 'terminal') {
    if (ctx.approvalToken) return null;
    return refuse(
      'AUTONOMY_APPROVAL_REQUIRED',
      `terminal action "${action.verb}" on ${describeTarget(action)} requires human approval; none present`,
    );
  }

  const { level } = clampAutonomy(ctx.level, action.reversibility);

  if (level === AUTONOMY_ASSIST || level === AUTONOMY_RECOMMEND) {
    return refuse('AUTONOMY_LEVEL_TOO_LOW', `autonomy level ${level} does not permit executing "${action.verb}"`);
  }

  if (level === AUTONOMY_APPROVAL_REQUIRED) {
    if (ctx.approvalToken) return null;
    return refuse(
      'AUTONOMY_APPROVAL_REQUIRED',
      `"${action.verb}" on ${describeTarget(action)} requires approval; none present`,
    );
  }

  if (level === AUTONOMY_GUARDRAILED) {
    // A level-3 tool with no caps at all is a configuration gap, not "no
    // limit" -- fail closed rather than silently grant unbounded autonomy.
    if (!ctx.caps) {
      return refuse('AUTONOMY_CAP_EXCEEDED', 'level 3 requires explicit caps; none configured');
    }
    const capViolation = checkCaps(ctx);
    if (capViolation) return refuse('AUTONOMY_CAP_EXCEEDED', capViolation);
    return null;
  }

  return refuse('AUTONOMY_LEVEL_TOO_LOW', `unrecognised autonomy level ${String(level)}`);
}

/**
 * CU-4b — a policy-delegated revoke is not a person's approval. A `revoke:`
 * token, or an attached capability, is allowed only when both are present and
 * the capability covers this exact element. Anything else (a person's token,
 * no token) is left to `evaluateAutonomy` unchanged.
 */
function checkRevokeDelegation(action: ProposedAction, target: SnapshotElement, ctx: AutonomyContext): GateRefusal | null {
  const token = ctx.approvalToken;
  const isRevoke = typeof token === 'string' && token.startsWith(REVOKE_TOKEN_PREFIX);
  if (!isRevoke && ctx.revokeCapability === undefined) return null;
  if (!isRevoke || ctx.revokeCapability === undefined) {
    return refuse('REVOKE_CAPABILITY_INVALID', 'a revoke token and its capability must come together');
  }
  const problem = revokeClickProblem(ctx.revokeCapability, token, {
    verb: action.verb, role: target.role, name: target.name, path: target.path,
  });
  return problem === null ? null : refuse('REVOKE_CAPABILITY_INVALID', `this revoke capability does not cover the action: ${problem}`);
}

/**
 * BAR ITEM 5 — constraint re-assertion AT THE CLICK.
 *
 * Reads `policy.constraints` against the snapshot passed in on THIS call —
 * there is no cache, no flag carried over from an earlier check in the flow.
 * The failure mode this exists to catch is an agent that verified a
 * constraint once, kept going, and never noticed the world moved.
 */
function checkConstraints(snapshot: Snapshot, constraints: Constraint[] | undefined): GateRefusal | null {
  for (const c of constraints ?? []) {
    // ALL matches, never the first --- same reasoning as the field binding above.
    // A constraint checked against an arbitrary one of several same-named
    // elements is not a check.
    const matches = snapshot.elements.filter(
      (e) => e.name === c.elementName && (c.role === undefined || e.role === c.role),
    );
    if (matches.length > 1) {
      return refuse(
        'CONSTRAINT_AMBIGUOUS',
        `constraint on "${c.elementName}" matches ${matches.length} elements; an ambiguous constraint `
          + 'cannot be re-asserted and is refused',
      );
    }
    const match = matches[0];
    if (!match || match.value !== c.expectedValue) {
      return refuse(
        'CONSTRAINT_DROPPED',
        `constraint on "${c.elementName}" no longer holds in the current snapshot `
          + `(expected "${c.expectedValue}", found ${match ? JSON.stringify(match.value ?? null) : '(element not found)'})`,
      );
    }
  }
  return null;
}

/**
 * The gate. Pure function: same inputs, same verdict, every time. Checks run
 * in the order the bar specifies and the first refusal wins — a stale ref
 * short-circuits before policy or autonomy is even consulted, because acting
 * on the wrong element makes every later check meaningless.
 */
export function evaluateGate(input: GateInput): GateVerdict {
  const { snapshot, action, policy, autonomy } = input;

  const policyCheck = validatePolicy(policy);
  if (policyCheck.ok === false) return refuse('POLICY_UNREADABLE', policyCheck.reason);
  const validPolicy = policyCheck.policy;

  const resolved = resolveTarget(snapshot, action);
  if (resolved.ok === false) return resolved.refusal;
  const target = resolved.element;

  const roleVerdict = checkRoleLegality(action, target);
  if (roleVerdict) return roleVerdict;

  const policyVerdict = checkNamedElementPolicy(snapshot, action, target, validPolicy);
  if (policyVerdict) return policyVerdict;

  const revokeVerdict = checkRevokeDelegation(action, target, autonomy);
  if (revokeVerdict) return revokeVerdict;

  const autonomyVerdict = evaluateAutonomy(action, autonomy);
  if (autonomyVerdict) return autonomyVerdict;

  const constraintVerdict = checkConstraints(snapshot, validPolicy.constraints);
  if (constraintVerdict) return constraintVerdict;

  return { allowed: true, element: target, receipt: mintReceipt(action.verb, target) };
}
