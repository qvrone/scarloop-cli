// `scarloop steps`: the ONE model turn, on the owner's own Claude (acp:claude, model-only: its own tools are removed, its folder is empty).
// It implements the reasoner's FactWriter interface: words and the closed lists in, one JSON object out. It never reads a model key,
// never builds a Sarvam, DeepSeek or Anthropic-API provider, and has no fallback: if acp:claude is not there it says so and stops.
// Everything the model writes goes through the strict parse in steps.ts before the reasoner sees it.

/** JSON from the model's text: the whole text, a fenced block, or the first {...} span. Anything else is returned as text (the parse refuses it by name). */
export function jsonFromText(text) {
  const t = String(text ?? '').trim();
  const fence = /^```[a-z]*\n([\s\S]*?)\n```$/.exec(t);
  const body = fence ? fence[1].trim() : t;
  try { return JSON.parse(body); } catch { /* try the first object span */ }
  const a = body.indexOf('{');
  const b = body.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(body.slice(a, b + 1)); } catch { /* fall through */ } }
  return body;
}

/**
 * A FactWriter over a provider (anything with chat()). `steps` is the bundled reasoner module (dist/steps.mjs) and
 * `knowledge` its loaded knowledge: they give the frozen system text and the closed lists. `usage` sums the agent's
 * own counts.
 */
export function providerFactWriter({ provider, steps, knowledge, timeoutMs = 120_000, signal = null }) {
  const usage = { totalTokens: 0, source: 'not_reported' };
  let calls = 0;
  let model = null;
  return {
    usage, get calls() { return calls; }, get model() { return model; },
    async write(request) {
      calls += 1;
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      const sig = signal ? AbortSignal.any([signal, ctl.signal]) : ctl.signal;
      try {
        const r = await provider.chat({
          messages: [{ role: 'system', content: steps.STEPS_SYSTEM_TEXT }, { role: 'user', content: steps.stepsRequestText(knowledge, request.words, request.repair) }],
          toolChoice: 'none', maxTokens: 700, temperature: 0, reasoningEffort: null, signal: sig,
        });
        if (r?.usage?.source && r.usage.source !== 'not_reported') {
          for (const k of ['totalTokens', 'input', 'cachedRead', 'cachedWrite', 'output']) usage[k] = (usage[k] ?? 0) + (Number(r.usage[k]) || 0);
          usage.source = r.usage.source;
        }
        if (r?.model) model = r.model;
        if (r?.toolCalls?.length) throw new Error('the model answered with a tool call; a tool call is not a fact');
        return jsonFromText(r?.content);
      } finally { clearTimeout(timer); }
    },
  };
}
