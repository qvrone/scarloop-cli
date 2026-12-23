/**
 * -addendum-1 A1a: the facts of one press for the act rule (act_rule@3; AD2), built from a press class and a few
 * facts the run established. Pure. The class never changes the rule text or its sha-256 pin: it only decides WHICH
 * facts are emitted.
 *
 *   reversible -> kind desktop_undoable        (clause 10)   undoable, standing, read_back, on_task, person_clear
 *   view       -> kind desktop_view            (clause 8)    graduated, standing, read_back, has_goal, person_clear
 *   unknown    -> kind desktop_view_unknown    (clause 9)    only after the owner answered O1; else kind unknown (GUIDE)
 *   commit     -> kind commit                  (no act clause: never runs)
 *   person     -> person_kind(W)               (PERSON before any act)
 * A fact is emitted only when it is TRUE. A missing fact never adds an ACT (the rule has no negation under `act`).
 */
import type { PressResult } from '../press-class.js';

/** The facts the run established, each a plain boolean from code (never from a model's words). */
export interface PressContext {
  /** The effect of section 3.7 was derived so that it did not hold before, so the read-back can prove the press. */
  readBackDeclared: boolean;
  hasGoal: boolean;
  goalIntact: boolean;
  /** `interactiveSession(...)`: a positive origin fact. */
  interactiveSession: boolean;
  /** The owner's answer to O1. Default false: unknown presses are GUIDE. */
  o1Answered: boolean;
}

export type RuleKind = 'desktop_undoable' | 'desktop_view' | 'desktop_view_unknown' | 'commit' | 'unknown';
export type RuleFact = 'undoable' | 'standing' | 'read_back' | 'has_goal' | 'goal_intact' | 'person_clear' | 'graduated' | 'interactive_session' | 'person_kind';
export interface FactEntry { fact: RuleFact; arg?: string }

export interface PressFacts {
  cls: PressResult['cls'];
  row: number;
  why: PressResult['why'];
  /** The bundle id the class was decided on, or `unreadable`. Carried into the signed line (AD1). */
  identity: string;
  kind: RuleKind;
  facts: FactEntry[];
}

/** The person-kind label for a hidden-entry field: a fact label, never a value. */
const HIDDEN_ENTRY_KIND = 'password';

const PERSON_KIND_OF = (need: NonNullable<PressResult['person']>, isTyping: boolean): string => {
  switch (need) {
    case 'sign_in': return isTyping ? HIDDEN_ENTRY_KIND : 'sign_in';
    case 'password': return HIDDEN_ENTRY_KIND;
    case 'code': return 'one_time_code';
    case 'key': return 'api_key';
    case 'payment': return 'payment';
    case 'consent': return 'terms_consent';
    case 'captcha': return 'captcha';
    default: return 'sign_in';
  }
};

export function pressFacts(result: PressResult, ctx: PressContext): PressFacts {
  const facts: FactEntry[] = [];
  const add = (fact: RuleFact, when = true, arg?: string): void => { if (when) facts.push(arg === undefined ? { fact } : { fact, arg }); };
  const standing = result.why !== 'classes_unreadable';
  let kind: RuleKind;
  switch (result.cls) {
    case 'person':
      kind = 'unknown';
      add('person_kind', true, PERSON_KIND_OF(result.person ?? 'press', result.verb === 'type'));
      break;
    case 'commit':
      kind = 'commit';
      add('person_clear');
      break;
    case 'reversible':
      kind = 'desktop_undoable';
      add('undoable', result.inverse !== null || result.scratch);
      add('standing', standing);
      add('read_back', ctx.readBackDeclared);
      add('has_goal', ctx.hasGoal);
      add('goal_intact', ctx.goalIntact);
      add('person_clear');
      break;
    case 'view':
      kind = 'desktop_view';
      add('graduated');
      add('standing', standing);
      add('read_back', ctx.readBackDeclared);
      add('has_goal', ctx.hasGoal);
      add('person_clear');
      break;
    default: // unknown
      kind = ctx.o1Answered ? 'desktop_view_unknown' : 'unknown';
      add('interactive_session', ctx.interactiveSession);
      add('standing', standing);
      add('read_back', ctx.readBackDeclared);
      add('has_goal', ctx.hasGoal);
      add('person_clear');
  }
  return { cls: result.cls, row: result.row, why: result.why, identity: result.identityKey ?? 'unreadable', kind, facts };
}

/** The builders registry the rule checks every fact against: one `seen` builder per code fact, `model` for the two goal facts. */
const MODEL_FACTS = new Set<RuleFact>(['has_goal', 'goal_intact']);
const ALL_FACTS: RuleFact[] = ['undoable', 'standing', 'read_back', 'has_goal', 'goal_intact', 'person_clear', 'graduated', 'interactive_session', 'person_kind'];

/** The input `decide(act_rule@3)` takes (structurally the CLI runtime's `ActInput`). */
export function toActInput(pf: PressFacts, tool = 'computer_use.act') {
  const builders: Record<string, { cls: 'seen' | 'model'; facts: string[] }> = { 'press:kind': { cls: 'seen', facts: ['kind'] } };
  for (const f of ALL_FACTS) builders['press:' + f] = { cls: MODEL_FACTS.has(f) ? 'model' : 'seen', facts: [f] };
  return {
    tool,
    kinds: [{ kind: pf.kind, builder: 'press:kind' }],
    facts: pf.facts.map((e) => ({ fact: e.fact, builder: 'press:' + e.fact, ...(e.arg === undefined ? {} : { arg: e.arg }) })),
    builders,
  };
}
