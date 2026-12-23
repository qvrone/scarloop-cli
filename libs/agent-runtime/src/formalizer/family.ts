/**
 * Model families: the reviewer must come from another family than the formalizer, because same-family models share
 * errors. An EXACT-MATCH table the owner can read: no pattern, no guess. A provider name that is not in the table is
 * `unknown`, and `unknown` never counts as different from anything (the check refuses, `bt.same_family`).
 */
export type Family = 'anthropic' | 'google' | 'openai' | 'local-qwen' | 'unknown';

export const FAMILY_TABLE: Readonly<Record<string, Exclude<Family, 'unknown'>>> = Object.freeze({
  'acp:claude': 'anthropic',
  anthropic: 'anthropic',
  'acp:antigravity': 'google',
  'acp:gemini': 'google',
  gemini: 'google',
  'acp:codex': 'openai',
  openai: 'openai',
  'local-qwen': 'local-qwen',
  qwen: 'local-qwen',
});

/**
 * A model reached THROUGH Antigravity is named `acp:antigravity:<model id>`, and its family is the MODEL's, not Google's:
 * Antigravity also offers Claude and GPT-OSS models. The same exact-match rule: the ids Antigravity offered in the real probe
 * (agy 1.5.x, 2026-11-20), each written out; an id not listed here is `unknown`.
 */
export const ANTIGRAVITY_PROVIDER_PREFIX = 'acp:antigravity:';
export const ANTIGRAVITY_MODEL_FAMILY: Readonly<Record<string, Exclude<Family, 'unknown'>>> = Object.freeze({
  'claude-opus-5-5-low': 'anthropic',
  'claude-opus-5-5-medium': 'anthropic',
  'claude-opus-5-5-high': 'anthropic',
  'claude-sonnet-5-5-low': 'anthropic',
  'claude-sonnet-5-5-medium': 'anthropic',
  'claude-sonnet-5-5-high': 'anthropic',
  'gpt-oss-120b-medium': 'openai',
  'gemini-4-neon-high': 'google',
  'gemini-4-neon-xhigh': 'google',
  'gemini-4-neon-medium': 'google',
  'gemini-4-neon-low': 'google',
  'gemini-4-argon-medium': 'google',
  'gemini-4-argon-high': 'google',
  'gemini-4-argon-low': 'google',
  'gemini-4-hydrogen-high': 'google',
  'gemini-4-hydrogen-xhigh': 'google',
  'gemini-4-hydrogen-medium': 'google',
  'gemini-4-hydrogen-low': 'google',
  'gemini-pro-orchestrator-neon': 'google',
  'gemini-pro-orchestrator-g1-pro': 'google',
  'gemini-3.8-flash-high': 'google',
  'gemini-3.8-flash-medium': 'google',
  'gemini-3.8-flash-low': 'google',
});

const has = (table: object, key: string): boolean => Object.prototype.hasOwnProperty.call(table, key);

export function familyOf(provider: string): Family {
  if (typeof provider !== 'string') return 'unknown';
  if (provider.startsWith(ANTIGRAVITY_PROVIDER_PREFIX)) {
    const id = provider.slice(ANTIGRAVITY_PROVIDER_PREFIX.length);
    return has(ANTIGRAVITY_MODEL_FAMILY, id) ? ANTIGRAVITY_MODEL_FAMILY[id]! : 'unknown';
  }
  return has(FAMILY_TABLE, provider) ? FAMILY_TABLE[provider]! : 'unknown';
}

/** True only when both families are known and differ. */
export function differentFamilies(a: string, b: string): boolean {
  const fa = familyOf(a);
  const fb = familyOf(b);
  return fa !== 'unknown' && fb !== 'unknown' && fa !== fb;
}
