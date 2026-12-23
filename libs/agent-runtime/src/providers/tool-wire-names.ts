/**
 * Tool names on the wire. Scarloop names some tools with dots (`crew.delegate`, `sandbox.exec_by_rule`,
 * `retention.purge`, `context.read`); OpenAI-style APIs such as Sarvam v2 accept only `[A-Za-z0-9_-]` and reject
 * the whole request (measured 2026-11-09: "Function at index 0 has an invalid name: \"crew.delegate\"", so every
 * dotted tool failed on GLM, DeepSeek and Gemma while sarvam-105b on v1 accepted it).
 *
 * One codec per request: every name the request carries gets a wire-safe alias, unique within the request, and the
 * model's tool calls are mapped back to the real name before anything else sees them. The gate, audit and ledger
 * only ever see real names. A name the codec never issued is passed back unchanged, so the gate refuses it as an
 * unknown tool rather than the codec guessing.
 */
const SAFE = /^[A-Za-z0-9_-]{1,64}$/;

export interface ToolNameCodec { toWire(name: string): string; fromWire(name: string): string }

export function toolNameCodec(names: Iterable<string>): ToolNameCodec {
  const wireOf = new Map<string, string>();
  const realOf = new Map<string, string>();
  for (const name of names) {
    if (wireOf.has(name)) continue;
    let base = SAFE.test(name) ? name : name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60) || 'tool';
    let wire = base, n = 2;
    while (realOf.has(wire) && realOf.get(wire) !== name) wire = `${base}_${n++}`;
    wireOf.set(name, wire);
    realOf.set(wire, name);
  }
  return {
    toWire: (name) => wireOf.get(name) ?? name,
    fromWire: (wire) => realOf.get(wire) ?? wire,
  };
}

/** The identity codec, for APIs that accept the real names as they are. */
export const SAME_NAMES: ToolNameCodec = { toWire: (n) => n, fromWire: (n) => n };
