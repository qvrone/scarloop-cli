// NeSy item 2 (2026-11-11 research: "a monitor for sequences and obligations"): the decision tables judge ONE step;
// this judges a step against the run's HISTORY. It is a small runtime monitor for past-time temporal rules, the
// kinds a policy needs and a flat table cannot say:
//
//   never        G ¬forbid                       "never run code derived from untrusted text"
//   never_after  G(trigger → G ¬forbid)          "never X once Y has happened"
//   requires     G(action → (¬reset S require))  "X only if Y happened since the last Z"
//                                                 e.g. a commit only after a passing test since the last code change
//   obligation   G(trigger → F must) by run end  "after X, Y must happen before the run ends"
//
// Steps are described by TAGS the host computes (from the tool, its arguments and its observed result). check() is
// asked BEFORE a step runs (with the step's proposed tags) and says ok or names the rule and the earlier step that
// makes it false; record() is told what actually happened; end() lists the obligations still open. Deterministic,
// no I/O, no model: the same history always gets the same answer.

export type MonitorRule =
  | { id: string; kind: 'never'; forbid: string; why: string }
  | { id: string; kind: 'never_after'; trigger: string; forbid: string; why: string }
  | { id: string; kind: 'requires'; action: string; require: string; reset?: string; why: string }
  | { id: string; kind: 'obligation'; trigger: string; must: string; why: string };

export interface MonitorEvent { index: number; tool: string; tags: readonly string[] }

export type MonitorVerdict =
  | { ok: true }
  | { ok: false; rule: string; why: string; because: number | null };

export interface OpenObligation { rule: string; why: string; trigger: number }

export function createMonitor(rules: readonly MonitorRule[]) {
  const history: MonitorEvent[] = [];
  const lastIndex = (tag: string) => { for (let i = history.length - 1; i >= 0; i--) if (history[i].tags.includes(tag)) return history[i].index; return null; };
  return {
    history: () => history.slice(),
    /** Would a step with these tags break a rule, given everything that happened so far? */
    check(tags: readonly string[]): MonitorVerdict {
      for (const r of rules) {
        if (r.kind === 'never' && tags.includes(r.forbid)) return { ok: false, rule: r.id, why: r.why, because: null };
        if (r.kind === 'never_after' && tags.includes(r.forbid)) {
          const t = lastIndex(r.trigger);
          if (t !== null) return { ok: false, rule: r.id, why: r.why, because: t };
        }
        if (r.kind === 'requires' && tags.includes(r.action)) {
          const since = r.reset === undefined ? -1 : lastIndex(r.reset);
          // With a reset tag: nothing to require until a reset has happened (no code change, no test needed).
          if (r.reset !== undefined && since === null) continue;
          const req = lastIndex(r.require);
          if (req === null || (since !== null && req < since)) return { ok: false, rule: r.id, why: r.why, because: since };
        }
      }
      return { ok: true };
    },
    /** What actually happened (the observed tags, after the step). */
    record(tool: string, tags: readonly string[]): MonitorEvent {
      const e = { index: history.length, tool, tags: [...tags] };
      history.push(e);
      return e;
    },
    /** Obligations still open: a trigger with no `must` after it. */
    end(): OpenObligation[] {
      const open: OpenObligation[] = [];
      for (const r of rules) {
        if (r.kind !== 'obligation') continue;
        const t = lastIndex(r.trigger);
        if (t === null) continue;
        const m = lastIndex(r.must);
        if (m === null || m < t) open.push({ rule: r.id, why: r.why, trigger: t });
      }
      return open;
    },
  };
}
export type Monitor = ReturnType<typeof createMonitor>;
