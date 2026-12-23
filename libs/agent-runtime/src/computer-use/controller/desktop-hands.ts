/**
 * The controller's hands and eyes on a desktop: the tools the harness already has, `computer_use.snapshot` (read) and
 * `computer_use.act` (press), called through the run's gateway. Nothing here is a second action path (invariant I18):
 * every press is a `computer_use.act` call, so the person's yes (the harness's press wrapper) and the audit line come
 * with it, exactly as for today's driven run. A press still asks the person until.
 *
 * The snapshot tool prints the screen as text (`snapshot.ts renderForModel`); `parseElements` and `mergeReads` read that text back
 * into elements. Names are quoted by the printer without escaping, so a name that holds a quote is read as far as the last
 * quote on its line; a line the parser cannot read is dropped, never guessed.
 */
import type { Action, Elem, Screen } from './types.js';
import type { Effect } from './effects.js';

/** What one gateway call answered, the shape of `ToolGateway.invoke` (a harness run's `runTools.invoke`). */
export interface ToolReply { outcome: string; value?: unknown; error?: string; code?: string; reason?: string }
export interface ToolRunner { invoke(tool: string, args: Record<string, unknown>): Promise<ToolReply> }

export type ReadResult = { ok: true; screen: Screen } | { ok: false; words: string };

/** What the act tool said, in the controller's words. `declined`: the person answered no to the press. */
export interface ActReport {
  delivery: 'verified' | 'outcome_unknown' | 'not_delivered' | 'refused';
  declined: boolean;
  code: string | null;
  words: string;
  /**
   * The act tool says the press was DELIVERED (agent-desktop's `delivered_verified` or `delivered_unverified`, exactly one delivery) even
   * though its own check did not prove the effect. Only then may the controller read the app itself and judge the step. Absent or false:
   * the delivery is uncertain (transport failed, a repeat was refused, a replay), and the press is never judged or repeated.
   */
  delivered?: boolean;
}

export interface DesktopHands {
  /** a fresh read of the app's window */
  read(app: string): Promise<ReadResult>;
  /**
   * one press through `computer_use.act`. `ctx` is what the shell knows about this press (A1b): whether the run holds
   * a goal, and whether the declared effect is one the read-back judges against the before-screen. The harness hands
   * it to the derive function; these hands ignore it.
   */
  act(action: Action, expect: Effect, screen: Screen, stepId?: number, ctx?: PressContextFacts): Promise<ActReport>;
}

/** -addendum-1 A1b: the shell's facts about one press, from code (never from a model's words). */
export interface PressContextFacts { hasGoal: boolean; readBackDeclared: boolean }

const LINE = /^\s{2}(\S+) (\S+) (\(unnamed\)|".*?")(?: = ("(?:.*)"))?(?: ([a-z][a-z,_-]*))?$/;
const unquote = (q: string): string => q.slice(1, -1);

/** `renderForModel` text to elements (refs as printed). A line the parser cannot read is dropped. */
export function parseElements(text: string): Elem[] {
  const elements: Elem[] = [];
  let path: string[] = [];
  for (const raw of text.split('\n')) {
    const inPath = /^\s{2}in (.+)$/.exec(raw);
    if (inPath) { path = inPath[1]!.split(' > '); continue; }
    const m = LINE.exec(raw);
    if (!m) continue;
    const [, ref, role, name, value, state] = m;
    elements.push({ ref, role: role!, name: name === '(unnamed)' ? null : unquote(name!), ...(value !== undefined ? { value: unquote(value) } : {}), state: state ? state.split(',') : [], path: [...path] });
  }
  return elements;
}

/**
 * The screen the controller sees: every element of the TEXT read (plain text kept, so Calculator's display is there), each
 * carrying the ref the default (pruned) read printed for the same element. An act resolves refs over the pruned list, so a
 * ref is only ever taken from it; an element the pruned read does not list (plain text) has no ref and cannot be pressed.
 * The pruned list is a subsequence of the text list (same walk), so each pruned element is matched, in order, to the next
 * text element with the same role, name and path. A pruned element with no match is a fault (the two reads disagree).
 */
export function mergeReads(pruned: readonly Elem[], text: readonly Elem[]): Elem[] | null {
  const out: Elem[] = text.map((e) => ({ ...e, ref: undefined }));
  let at = 0;
  for (const p of pruned) {
    let found = -1;
    for (let i = at; i < text.length; i += 1) {
      const t = text[i]!;
      if (t.role === p.role && (t.name ?? null) === (p.name ?? null) && JSON.stringify(t.path ?? []) === JSON.stringify(p.path ?? [])) { found = i; break; }
    }
    if (found < 0) return null;
    out[found] = { ...text[found]!, ref: p.ref };
    at = found + 1;
  }
  return out.map((e) => (e.ref === undefined ? (({ ref: _ref, ...rest }) => rest)(e) : e));
}

/** The screen's keyed hash: role, name, value, state flags and path of every element, sorted (the world model's own rule, plus the flags, so a pressed operator that only lights up still counts as a change). */
export function stateKeyOf(elements: readonly Elem[], keyOf: (rows: string) => string): string {
  const rows = elements.map((e) => JSON.stringify([e.role, e.name ?? null, e.value ?? null, [...(e.state ?? [])].sort(), e.path ?? []]));
  rows.sort();
  return keyOf(JSON.stringify(['a68-s2-state', rows]));
}

/** The screen from the two reads' text. Used by `gatewayHands.read` and by a spec. */
export function screenOf(prunedText: string, plainText: string, app: string, keyOf: (rows: string) => string): Screen | null {
  const elements = mergeReads(parseElements(prunedText), parseElements(plainText));
  if (elements === null) return null;
  return { surface: 'desktop', stateKey: stateKeyOf(elements, keyOf), elements, apps: [app], app, moreBelow: false };
}

const failureWords = (r: ToolReply): string => String(r.error ?? r.reason ?? r.code ?? r.outcome).slice(0, 200);

/** The hands over a run's tool runner. `app` is the one app the run works in. */
export function gatewayHands(runner: ToolRunner, o: { keyOf: (rows: string) => string }): DesktopHands {
  return {
    async read(app) {
      const one = async (text: boolean): Promise<{ ok: true; screen: string } | { ok: false; words: string }> => {
        let r: ToolReply;
        try { r = await runner.invoke('computer_use.snapshot', text ? { app, text: true } : { app }); } catch (e) { return { ok: false, words: `the screen could not be read (${e instanceof Error ? e.message.slice(0, 160) : 'error'})` }; }
        const v = (r.value ?? {}) as { status?: string; screen?: unknown; truncated?: boolean };
        if (r.outcome !== 'success' || v.status !== 'ok' || typeof v.screen !== 'string') return { ok: false, words: `the screen of ${app} could not be read: ${failureWords(r)}` };
        if (v.truncated === true) return { ok: false, words: `the screen of ${app} is longer than the reader shows; reading it in parts is not built` };
        return { ok: true, screen: v.screen };
      };
      // The refs come from the default read, the text (Calculator's display) from the text read.
      const pruned = await one(false);
      if (!pruned.ok) return pruned;
      const plain = await one(true);
      if (!plain.ok) return plain;
      const screen = screenOf(pruned.screen, plain.screen, app, o.keyOf);
      if (screen === null) return { ok: false, words: `the two reads of ${app} disagree about its elements, so no ref can be trusted` };
      return { ok: true, screen };
    },

    async act(action, expect, screen, stepId) {
      const app = screen.app ?? '';
      if (action.verb !== 'press') {
        return { delivery: 'not_delivered', declined: false, code: 'VERB_NOT_BUILT', words: `the ${action.verb} step is not built on the desktop yet (only a press is, and it asks the person)` };
      }
      if (typeof action.ref !== 'string' || action.ref === '' || typeof action.name !== 'string' || action.name === '') {
        return { delivery: 'not_delivered', declined: false, code: 'NO_NAMED_REF', words: 'the element has no ref or no name, so a press cannot name it' };
      }
      // The act tool's own declared effect: the pressed control is still there. The controller's read-back is the real check.
      // A state-dependent press (a clear key, a mode key; 3.3a (e)) can rename or replace its own control (macOS Calculator's C becomes AC), so
      // "the control is still there" would stop a press that worked as outcome_unknown. Its declared effect is the app's one window instead.
      const windows = screen.elements.filter((e) => e.role === 'window' && typeof e.name === 'string' && e.name !== '');
      const selector = expect.kind === 'keyed_state_changed' && windows.length === 1 ? { role: 'window', name: windows[0]!.name } : { role: action.role, name: action.name };
      const args = { app, verb: 'click', ref: action.ref, perceivedRole: action.role, perceivedName: action.name,
        expectedEffect: { kind: 'present', selector },
        // Walk 6: the plan step this press carries out. The gateway's replay key is the call's content, so without it the second "1" of 11 is the first call again.
        ...(typeof stepId === 'number' ? { stepId } : {}) };
      let r: ToolReply;
      try { r = await runner.invoke('computer_use.act', args); } catch (e) {
        return { delivery: 'refused', declined: false, code: 'ACT_THREW', words: `the press did not run (${e instanceof Error ? e.message.slice(0, 160) : 'error'})` };
      }
      const v = (r.value ?? {}) as { status?: string; code?: string | null; said?: string; delivery?: string | null };
      const code = typeof v.code === 'string' ? v.code : typeof r.code === 'string' ? r.code : null;
      const words = String(v.said ?? failureWords(r)).slice(0, 240);
      if (v.status === 'verified') return { delivery: 'verified', declined: false, code, words };
      if (v.status === 'not_delivered') return { delivery: 'not_delivered', declined: false, code, words };
      if (v.status === 'refused' || r.outcome === 'blocked' || r.outcome === 'failure') return { delivery: 'refused', declined: code === 'PERSON_DECLINED', code, words };
      // OUTCOME_UNKNOWN, replayed, or anything this code does not know: sent, not proven, never repeated.
      // `delivered` is true only for an unknown the act tool itself calls delivered (its one disposition), never for a replay.
      const delivered = r.outcome === 'success' && v.status === 'OUTCOME_UNKNOWN' && (v.delivery === 'delivered_verified' || v.delivery === 'delivered_unverified');
      return { delivery: 'outcome_unknown', declined: false, code, words, delivered };
    },
  };
}
