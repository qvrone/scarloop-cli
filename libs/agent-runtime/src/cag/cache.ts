import type { CompiledReference } from './types.js';

/**
 * A compiled block is found by workspace id + source version + model id, and by nothing else.
 *
 *   - workspace id: a block of one workspace is never found by another's lookup, even with the same version and model.
 *   - source version (CAG-VER-1): an edit changes it, so the edited workspace asks for a key nothing has been stored under.
 *   - model id: the cap is sized to the model and the provider's prompt cache is per model; one model's entry is not reused
 *     for another.
 *
 * The three parts are joined as a JSON array, so no part can run into the next ("a|b" + "c" is not "a" + "b|c").
 */
export function cagKey(workspaceId: string, version: string, modelId: string): string {
  if (!workspaceId) throw new Error('cagKey requires a workspace id');
  if (!version) throw new Error('cagKey requires a source version');
  if (!modelId) throw new Error('cagKey requires a model id');
  return JSON.stringify(['cag1', workspaceId, version, modelId]);
}

/**
 * In-process, least recently used. Not shared between replicas on purpose: each compiles its own copy, the compile is cheap
 * and deterministic, and the provider's prompt cache (which holds the expensive part) is keyed by the text itself.
 */
export class ReferenceBlockCache {
  private readonly entries = new Map<string, CompiledReference>();
  constructor(private readonly maxEntries = 256) {}

  get(key: string): CompiledReference | undefined {
    const hit = this.entries.get(key);
    if (hit) {
      this.entries.delete(key);
      this.entries.set(key, hit);
    }
    return hit;
  }

  set(key: string, value: CompiledReference): void {
    this.entries.delete(key);
    this.entries.set(key, value);
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}
