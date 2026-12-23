/**
 * The skills a bounded tool set can be declared for (`SkillRegistry`).
 *
 * The chat router that classified a message into one of these was deleted on 2026-10-29: progressive tool disclosure
 * in `agent.ts` holds Main chat to 8 tools without a classifier call. The type stays because `SkillRegistry` and
 * `createSkillRegistry()` key on it.
 */
export type Route = 'ask' | 'build' | 'schedule' | 'unclear';
