/**
 * Pick at most one playbook per turn and say how it narrows the run.
 *
 * Deterministic first: a playbook is a candidate only when every word of one of its `intentTriggers` is in the prompt,
 * and only the candidates with the longest matching trigger survive. A model (`pick`) may choose among those survivors
 * and nothing else, and is never asked on voice. The playbook's tool list only ever narrows the run (`narrowTools`).
 */
import type { PlaybookStore } from '../playbook/store.js';
import type { StoredPlaybook } from '../playbook/types.js';
import type { RiskClass } from '../types.js';
import { cutToBytes, fenceAdvisory } from './fence.js';

/** Every read has a LIMIT: at most this many active playbooks are indexed or matched per turn. */
export const MAX_ACTIVE_PLAYBOOKS = 50;
/** The index block's text, header and overflow line included, in UTF-8 bytes (the fenced block is ~1,000 tokens by the bytes/3 ceiling). */
export const MAX_INDEX_BYTES = 2_900;
const INDEX_HEADER = 'Workspace playbooks:';
const OVERFLOW_RESERVE = 16;
/** 50 entries of this size plus the header fit in MAX_INDEX_BYTES, so 50 active playbooks are never dropped. */
export const MAX_INDEX_ENTRY_BYTES = 56;
/** The chosen body, in UTF-8 bytes (~450 tokens). Longer is cut and flagged. */
export const MAX_PLAYBOOK_BODY_BYTES = 1_350;

/** Risk classes a playbook may keep on a run that named no tools of its own. Anything else it lists is dropped. */
const KEPT_WITHOUT_BASE: ReadonlySet<RiskClass> = new Set<RiskClass>(['read', 'reversible_write', 'committing_write']);

export type PlaybookPicker = (
  prompt: string,
  candidates: { playbookKey: string; title: string; description?: string }[],
) => Promise<string | null>;

export type SelectionRule =
  | `trigger:${string}`
  | 'model-pick'
  | 'ambiguous-none'
  | 'ambiguous-voice'
  | 'no-match'
  | 'none-active'
  | 'store-error';

export interface PlaybookSelection {
  playbook: StoredPlaybook | null;
  rule: SelectionRule;
  /** Keys the deterministic matcher produced, sorted. */
  candidates: string[];
  /** This workspace's active playbooks, sorted by key: the index is built from these. */
  active: StoredPlaybook[];
  flags: string[];
}

const normalise = (word: string) => (word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word);

export function words(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map(normalise);
}

/** The keys whose longest fully-present trigger is the longest of all, with that trigger. Sorted by key. */
export function matchPlaybooks(
  prompt: string,
  playbooks: readonly Pick<StoredPlaybook, 'playbookKey' | 'intentTriggers'>[],
): { key: string; trigger: string }[] {
  const said = new Set(words(prompt));
  let top = 0;
  let hits: { key: string; trigger: string }[] = [];
  for (const p of playbooks) {
    let best: { score: number; trigger: string } | null = null;
    for (const trigger of p.intentTriggers) {
      const need = words(trigger);
      if (need.length === 0 || !need.every((w) => said.has(w))) continue;
      if (!best || need.length > best.score) best = { score: need.length, trigger };
    }
    if (!best) continue;
    if (best.score > top) {
      top = best.score;
      hits = [];
    }
    if (best.score === top) hits.push({ key: p.playbookKey, trigger: best.trigger });
  }
  return hits.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export async function selectPlaybook(args: {
  store: PlaybookStore;
  workspaceId: string;
  prompt: string;
  channel?: string;
  pick?: PlaybookPicker;
}): Promise<PlaybookSelection> {
  const flags: string[] = [];
  let rows: StoredPlaybook[];
  try {
    rows = await args.store.listActive(args.workspaceId, MAX_ACTIVE_PLAYBOOKS);
  } catch {
    return { playbook: null, rule: 'store-error', candidates: [], active: [], flags: ['STORE_ERROR'] };
  }
  // RLS already scopes the store; this is the second wall. A row from another workspace is never indexed or chosen.
  const active = rows
    .filter((p) => p.workspaceId === args.workspaceId && p.validTo === null)
    .slice(0, MAX_ACTIVE_PLAYBOOKS)
    .sort((a, b) => (a.playbookKey < b.playbookKey ? -1 : a.playbookKey > b.playbookKey ? 1 : 0));
  const foreign = rows.filter((p) => p.workspaceId !== args.workspaceId).length;
  if (foreign > 0) flags.push(`FOREIGN_WORKSPACE_DROPPED:${foreign}`);
  if (active.length === 0) return { playbook: null, rule: 'none-active', candidates: [], active, flags };

  const hits = matchPlaybooks(args.prompt, active);
  const candidates = hits.map((h) => h.key);
  const byKey = (key: string) => active.find((p) => p.playbookKey === key) ?? null;
  if (hits.length === 0) return { playbook: null, rule: 'no-match', candidates, active, flags };
  if (hits.length === 1) return { playbook: byKey(hits[0].key), rule: `trigger:${hits[0].trigger}`, candidates, active, flags };
  if (args.channel === 'voice') return { playbook: null, rule: 'ambiguous-voice', candidates, active, flags };
  if (!args.pick) return { playbook: null, rule: 'ambiguous-none', candidates, active, flags };

  let picked: string | null = null;
  try {
    picked = await args.pick(
      args.prompt,
      candidates.map((key) => {
        const p = byKey(key)!;
        return { playbookKey: p.playbookKey, title: p.title, ...(p.description ? { description: p.description } : {}) };
      }),
    );
  } catch {
    picked = null;
  }
  if (picked === null || !candidates.includes(picked)) {
    if (picked !== null) flags.push('PICK_OUTSIDE_CANDIDATES');
    return { playbook: null, rule: 'ambiguous-none', candidates, active, flags };
  }
  return { playbook: byKey(picked), rule: 'model-pick', candidates, active, flags };
}

/** The capped index: one line per active playbook, sorted by key, so the same set gives the same bytes. '' when none. */
export function playbookIndex(active: readonly StoredPlaybook[]): { block: string; dropped: number } {
  if (active.length === 0) return { block: '', dropped: 0 };
  const lines: string[] = [];
  let bytes = Buffer.byteLength(INDEX_HEADER, 'utf8') + OVERFLOW_RESERVE;
  let dropped = 0;
  for (const p of active) {
    const raw = `- ${p.playbookKey}: ${p.title}${p.description ? ` — ${p.description}` : ''}`.replace(/\s+/g, ' ');
    const line = cutToBytes(raw, MAX_INDEX_ENTRY_BYTES).text;
    const n = Buffer.byteLength(line, 'utf8') + 1;
    if (bytes + n > MAX_INDEX_BYTES) {
      dropped++;
      continue;
    }
    lines.push(line);
    bytes += n;
  }
  if (dropped > 0) lines.push(`(+${dropped} more)`);
  const { block } = fenceAdvisory({ source: 'playbook-index', text: `${INDEX_HEADER}\n${lines.join('\n')}`, maxBytes: MAX_INDEX_BYTES });
  return { block, dropped };
}

/** The chosen playbook's body as a fenced user-turn block, cut at the cap. */
export function playbookBody(p: StoredPlaybook): { block: string; cut: boolean } {
  return fenceAdvisory({
    source: 'playbook',
    id: p.playbookKey,
    version: p.version,
    text: `${p.title}\n${p.body}`,
    maxBytes: MAX_PLAYBOOK_BODY_BYTES,
  });
}

/**
 * Intersect, never union. With a base list, the result is `base ∩ list`. Without one (a run offered every registered
 * tool) the result is the list minus every tool whose risk class is high_risk, escalate or unknown: a playbook is
 * never the only thing naming a high-risk tool. An empty list leaves the run as it is.
 */
export function narrowTools(
  base: ReadonlySet<string> | undefined,
  list: readonly string[],
  riskOf: (name: string) => RiskClass | undefined,
): { tools: Set<string> | undefined; dropped: string[] } {
  if (list.length === 0) return { tools: base === undefined ? undefined : new Set(base), dropped: [] };
  const tools = new Set<string>();
  const dropped: string[] = [];
  for (const name of new Set(list)) {
    if (base !== undefined) {
      if (base.has(name)) tools.add(name);
      else dropped.push(`${name}:not-in-base`);
      continue;
    }
    const risk = riskOf(name);
    if (risk !== undefined && KEPT_WITHOUT_BASE.has(risk)) tools.add(name);
    else dropped.push(`${name}:risk:${risk ?? 'unknown'}`);
  }
  return { tools, dropped };
}
