// Saved interactive sessions: one append-only JSONL file per session under <scarloop home>/sessions (0700 folder,
// 0600 files). Each task is one line: when, the project, what you asked, how it ended, the run id (which names its
// signed audit lines) and the tokens it used. `scarloop sessions` lists them; `scarloop resume [id]` reopens one with
// your earlier messages as context. Nothing here is a source of truth for what happened: the audit chain is.
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const MAX_ANSWER_CHARS = 2000;
export const MAX_SESSIONS_LISTED = 20;
/** /agent: who does this session's tasks ('scarloop', 'auto' or an outside agent's name); anything else reads as null. */
export const SESSION_AGENT = /^[a-z][a-z0-9-]{0,31}$/;
const agentOf = (a) => (typeof a === 'string' && SESSION_AGENT.test(a) ? a : null);
/** Compactions remembered per session, and nodes /tree shows. */
export const MAX_COMPACTIONS_KEPT = 20;
export const MAX_TREE_NODES = 60;

export function sessionStore(scarloopHome) {
  const dir = join(scarloopHome, 'sessions');
  const file = (id) => {
    if (!ID.test(id)) throw new Error('not a session id');
    return join(dir, id + '.jsonl');
  };
  const ensure = () => { mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700); };
  const read = (id) => (existsSync(file(id)) ? readFileSync(file(id), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : []);
  return {
    create: () => randomUUID(),
    append(id, turn) {
      ensure();
      const f = file(id);
      const fresh = !existsSync(f);
      appendFileSync(f, JSON.stringify({ ...turn, answer: turn.answer ? String(turn.answer).slice(0, MAX_ANSWER_CHARS) : null }) + '\n', { mode: 0o600 });
      if (fresh) chmodSync(f, 0o600);
    },
    load: read,
    /**
     * P2 /goal: the session's objective, gates and autonomous limits, in <id>.goal.json beside its turns (0600, written
     * whole through a rename). {objective|null, state: 'active'|'paused'|'done', gates: [command], limits, setAt, ...}
     * or null. A file that does not parse is read as no goal (it is never half a goal).
     */
    goal(id) {
      const f = file(id).replace(/\.jsonl$/, '.goal.json');
      if (!existsSync(f)) return null;
      try { const g = JSON.parse(readFileSync(f, 'utf8')); return g && typeof g === 'object' && !Array.isArray(g) ? g : null; } catch { return null; }
    },
    setGoal(id, goal) {
      ensure();
      const f = file(id).replace(/\.jsonl$/, '.goal.json');
      if (goal === null) { try { unlinkSync(f); } catch { /* none */ } return; }
      const tmp = f + '.' + process.pid + '.tmp';
      writeFileSync(tmp, JSON.stringify(goal) + '\n', { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, f);
    },
    /** Newest first: {id, at, turns, first, project, tokens}. */
    list() {
      if (!existsSync(dir)) return [];
      return readdirSync(dir).filter((n) => n.endsWith('.jsonl') && ID.test(n.slice(0, -6)))
        .map((n) => ({ id: n.slice(0, -6), mtime: statSync(join(dir, n)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime).slice(0, MAX_SESSIONS_LISTED)
        .map(({ id }) => {
          const turns = read(id);
          return { id, at: turns.at(-1)?.at ?? null, turns: turns.length, first: turns[0]?.task ?? '', project: turns[0]?.project ?? null, tokens: turns.reduce((n, t) => n + (t.tokens ?? 0), 0) };
        });
    },
    latest() { return this.list()[0]?.id ?? null; },
    /**
     * A session's own facts beside its turns, in <id>.meta.json (0600, written whole through a rename): {parent: {id,
     * turns} | null (a branch: forked from that session after its first `turns` tasks), compactedThrough (the tasks
     * 1..n the context carries in compacted form), compactions: [{at, through, auto, before, after}]}. The turns file
     * is never rewritten: compaction changes only how the context is built, never the record.
     */
    meta(id) {
      const f = file(id).replace(/\.jsonl$/, '.meta.json');
      let m = null;
      try { m = JSON.parse(readFileSync(f, 'utf8')); } catch { m = null; }
      const parent = m?.parent && ID.test(String(m.parent.id)) && Number.isInteger(m.parent.turns) && m.parent.turns >= 0 ? { id: m.parent.id, turns: m.parent.turns } : null;
      const through = Number.isInteger(m?.compactedThrough) && m.compactedThrough > 0 ? m.compactedThrough : 0;
      return { parent, compactedThrough: through, compactions: Array.isArray(m?.compactions) ? m.compactions.slice(-MAX_COMPACTIONS_KEPT) : [], agent: agentOf(m?.agent) };
    },
    /** Writes the meta whole and reads it back; returns whether the read-back matched what was written. */
    setMeta(id, meta) {
      ensure();
      const f = file(id).replace(/\.jsonl$/, '.meta.json');
      const agent = agentOf(meta.agent);
      const want = { parent: meta.parent ?? null, compactedThrough: meta.compactedThrough ?? 0, compactions: (meta.compactions ?? []).slice(-MAX_COMPACTIONS_KEPT), ...(agent ? { agent } : {}) };
      const tmp = f + '.' + process.pid + '.tmp';
      writeFileSync(tmp, JSON.stringify(want) + '\n', { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, f);
      const back = this.meta(id);
      return back.compactedThrough === want.compactedThrough && JSON.stringify(back.parent) === JSON.stringify(want.parent) && back.agent === agent;
    },
    /**
     * P4 /fork: a new session (a branch) that starts with the first `n` tasks of `id`, copied line for line (so each
     * task keeps its run id, steps, states and rules exactly), its goal and its compaction. The original is not
     * touched. The copy is read back: a branch whose tasks do not match the original's first n is removed and refused.
     */
    fork(id, n) {
      const turns = read(id);
      if (!Number.isInteger(n) || n < 1 || n > turns.length) throw new Error(turns.length ? 'a branch starts after task 1 to ' + turns.length : 'nothing to branch yet: the session has no saved task');
      ensure();
      const child = randomUUID();
      const f = file(child);
      const tmp = f + '.' + process.pid + '.tmp';
      writeFileSync(tmp, turns.slice(0, n).map((t) => JSON.stringify(t)).join('\n') + '\n', { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, f);
      const back = read(child);
      if (JSON.stringify(back) !== JSON.stringify(turns.slice(0, n))) {
        try { unlinkSync(f); } catch { /* gone */ }
        throw new Error('the branch did not read back the same as the original\'s first ' + n + ' tasks, so it was not kept');
      }
      const m = this.meta(id);
      this.setMeta(child, { parent: { id, turns: n }, compactedThrough: Math.min(m.compactedThrough, n), compactions: [], agent: m.agent });
      const g = this.goal(id);
      if (g) this.setGoal(child, g);
      return child;
    },
    /**
     * P4 /tree: every saved session as a tree of branches (not only the newest listed). Nodes:
     * {id, parent, forkAt, turns, own (tasks after the fork), first (its first own task), at, children}. A branch whose
     * parent file is gone is a root (`orphan: true`). Roots and children newest first; at most MAX_TREE_NODES nodes.
     */
    tree() {
      if (!existsSync(dir)) return [];
      const ids = readdirSync(dir).filter((n) => n.endsWith('.jsonl') && ID.test(n.slice(0, -6))).map((n) => n.slice(0, -6));
      const nodes = new Map();
      for (const nid of ids) {
        const turns = read(nid);
        const m = this.meta(nid);
        const forkAt = m.parent ? Math.min(m.parent.turns, turns.length) : 0;
        nodes.set(nid, { id: nid, parent: m.parent?.id ?? null, forkAt, turns: turns.length, own: turns.length - forkAt, first: turns[forkAt]?.task ?? '', at: turns.at(-1)?.at ?? null, mtime: statSync(file(nid)).mtimeMs, children: [] });
      }
      const roots = [];
      for (const x of nodes.values()) {
        // A parent that is missing, or a loop of parents (a hand-edited file), makes the node a root.
        let p = x.parent;
        let loop = false;
        const seen = new Set([x.id]);
        while (p && nodes.has(p)) { if (seen.has(p)) { loop = true; break; } seen.add(p); p = nodes.get(p).parent; }
        if (x.parent && nodes.has(x.parent) && !loop) nodes.get(x.parent).children.push(x);
        else { if (x.parent) x.orphan = true; roots.push(x); }
      }
      const order = (list) => list.sort((a, b) => b.mtime - a.mtime);
      let left = MAX_TREE_NODES;
      const cut = (list) => order(list).filter(() => left-- > 0).map((x) => ({ ...x, children: cut(x.children) }));
      return cut(roots);
    },
    /** Every saved session id that starts with `prefix` (all of them, not only the newest listed). */
    find(prefix) {
      if (!existsSync(dir) || typeof prefix !== 'string' || !/^[0-9a-f-]{1,36}$/.test(prefix)) return [];
      return readdirSync(dir).filter((n) => n.endsWith('.jsonl') && ID.test(n.slice(0, -6)) && n.startsWith(prefix)).map((n) => n.slice(0, -6));
    },
  };
}

/** Tokens a run used, from the agent's own usage count (0 when it did not report one). */
export const tokensOf = (body) => Number(body?.usage?.totalTokens ?? 0) || 0;

/**
 * One saved task line from a run's {status, body}. The REPL and (P1) the harness build it the same way; `at` is an
 * explicit UTC instant.
 */
export function turnOf({ at, project, task, status, body }) {
  const ok = status === 200;
  return {
    at, project: project ?? null, task, runId: body?.runId ?? null, state: ok ? body?.state ?? null : 'NOT_RUN', answer: body?.answer ?? null, tokens: tokensOf(body),
    // Each step keeps the rule that decided it (its proof line), so a compacted context still names it.
    steps: (body?.toolCalls ?? []).map((c) => ({ tool: c.tool, state: c.state, reason: c.reason ?? null, ...(c.ruleId ? { ruleId: c.ruleId, ruleVersion: c.ruleVersion ?? null } : {}) })), readCheck: body?.readCheck ?? null,
    ...(ok && body?.world ? { world: body.world } : {}),
  };
}
