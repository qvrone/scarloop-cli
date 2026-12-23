// Driven runs. A driven run is an ordinary agent run whose MODEL is a bridge to an outside driver (a person, Claude
// Code, Codex): every time the agent loop asks its model for the next step, the request is held here until the driver
// answers it with tool calls or a final answer. Nothing else changes: the gateway and its rules, the sandbox, the
// signed audit chain, goal.set and the engine's derived steps, the "not proven: go back" send-back, kept rules, RLM
// (its sub-model calls come to the driver too, marked), and the run record at the end.
//
// The driver never acts directly: it can only propose, exactly like a model.

export const DRIVE_IDLE_MS = 20 * 60_000;
export const DRIVE_VIEW_CHARS = 60_000;

/** The part of a model request the driver has not seen yet: everything after the model's own last message. */
export function viewOf(request, { first = false } = {}) {
  const msgs = request?.messages ?? [];
  let last = -1;
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'assistant') { last = i; break; }
  const fresh = (first || last < 0 ? msgs.filter((m) => m.role !== 'system') : msgs.slice(last + 1));
  const parts = fresh.map((m) => (m.role === 'tool'
    ? `[result of ${m.name ?? 'tool'}]\n${String(m.content ?? '')}`
    : `[${m.role}]\n${String(m.content ?? '')}`));
  let text = parts.join('\n\n');
  if (text.length > DRIVE_VIEW_CHARS) text = text.slice(0, DRIVE_VIEW_CHARS) + `\n…(cut at ${DRIVE_VIEW_CHARS} characters)`;
  return text;
}

export function createDriveBridge({ idleMs = DRIVE_IDLE_MS, now = Date.now } = {}) {
  let pending = null;
  let ended = null;
  let turn = 0;
  let waiters = [];
  const notify = () => { const w = waiters; waiters = []; for (const f of w) f(); };
  const toolsOf = (request) => (request?.tools ?? []).map((t) => ({ name: t.name, description: String(t.description ?? '').slice(0, 300), parameters: t.parameters ?? t.inputSchema ?? null }));
  const chatFor = (kind) => async (request) => {
    if (ended) throw new Error('DRIVE_ENDED: the driven run has ended');
    return new Promise((resolve, reject) => {
      const id = ++turn;
      const timer = setTimeout(() => {
        if (pending?.id !== id) return;
        pending = null;
        reject(new Error(`DRIVER_IDLE: no answer from the driver in ${Math.round(idleMs / 60_000)} minutes`));
        notify();
      }, idleMs);
      timer.unref?.();
      pending = { id, kind, request, at: now(), resolve: (r) => { clearTimeout(timer); resolve(r); }, reject: (e) => { clearTimeout(timer); reject(e); }, first: id === 1 };
      notify();
    });
  };
  return {
    /** The run's model. Its requests wait for the driver. */
    provider: { name: 'driver', chat: chatFor('run') },
    /** RLM's sub-model (rlm-local.ts): its recursive questions over a big file come to the driver too, marked as such. */
    rlmProvider: { name: 'driver-rlm', chat: chatFor('rlm') },
    /** The next request to answer, or the run's result once it has ended; waits up to waitMs for either. */
    async next(waitMs = 120_000) {
      const until = now() + waitMs;
      while (!pending && !ended && now() < until) {
        await new Promise((r) => { waiters.push(r); const t = setTimeout(r, Math.max(1, until - now())); t.unref?.(); });
      }
      if (pending) {
        return { kind: 'turn', turn: pending.id, from: pending.kind, view: viewOf(pending.request, { first: pending.first }),
          ...(pending.first || pending.kind === 'rlm' ? { tools: toolsOf(pending.request) } : { toolNames: toolsOf(pending.request).map((t) => t.name) }) };
      }
      if (ended) return { kind: 'end', result: ended };
      return { kind: 'waiting' };
    },
    /** The driver's answer to turn `id`: tool calls (each {name, args}) or a final text. */
    answer(id, { calls = [], text = null } = {}) {
      if (!pending || pending.id !== id) throw new Error(`DRIVE_NO_SUCH_TURN: turn ${id} is not waiting${pending ? ` (turn ${pending.id} is)` : ''}`);
      const p = pending;
      pending = null;
      const toolCalls = calls.map((c, k) => ({ id: `drive-${id}-${k}`, name: String(c.name), args: c.args && typeof c.args === 'object' ? c.args : {} }));
      // No vendor bills a driver, but budgets (the run's, RLM's allowance) meter every call and refuse a zero receipt
      // (usage-limits.ts USAGE_INVALID). So the usage is an ESTIMATE, about 4 characters a token, marked as such.
      const promptTokens = Math.max(1, Math.ceil(JSON.stringify(p.request?.messages ?? []).length / 4));
      const completionTokens = Math.max(1, Math.ceil((String(text ?? '').length + JSON.stringify(toolCalls).length) / 4));
      p.resolve({ content: text, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
        usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens }, usageEstimated: true, model: 'driver' });
    },
    end(result) { ended = result; notify(); },
    /** Cancelled or the harness is stopping: the turn waiting for the driver fails, so the run ends now. */
    abort(reason = 'DRIVE_CANCELLED: the driven run was cancelled') { const p = pending; pending = null; if (p) p.reject(new Error(reason)); notify(); },
    get ended() { return ended; },
    get waitingTurn() { return pending?.id ?? null; },
  };
}
