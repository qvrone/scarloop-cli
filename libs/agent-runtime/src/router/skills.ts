import type { Route } from './types.js';

/**
 * Bounded tool sets, one per skill.
 *
 * ── Why a cap exists at all ───────────────────────────────────────────────
 * Run 8b measured tool selection failing at FIVE tools: the model enumerated
 * what it had, concluded none of them looked up customer records, and declined
 * — while `recall`, described as doing exactly that, sat in the list. It picked
 * correctly about one time in three.
 *
 * The published curve this sits on runs from 43% accuracy at 4 tools to 2% at
 * 51, with retrieval-scoping recovering 13.6% → 43.1%. The onset is ~15-20
 * tools. This product's UI already exposes Agents, Automation, Flows,
 * Schedules and Integrations, so the tool count only goes one way. Without a
 * bound the agent gets measurably worse with every feature shipped.
 *
 * ── Why the cap is structural ─────────────────────────────────────────────
 * `SkillRegistry` throws on construction if any skill exceeds the cap. A skill
 * that is too big cannot be built, so it cannot be registered, so it cannot
 * reach a model. A runtime check that merely logs would let the ninth tool
 * ship and be noticed later.
 */
export const MAX_TOOLS_PER_SKILL = 8;

export interface Skill {
  route: Route;
  /** What this skill is for. Documentation for humans, not sent to the model. */
  description: string;
  /** Tool names, by registered name. Order is the order the model sees. */
  tools: string[];
}

export class SkillRegistry {
  private readonly byRoute = new Map<Route, Skill>();

  constructor(skills: Skill[]) {
    for (const skill of skills) {
      if (skill.tools.length > MAX_TOOLS_PER_SKILL) {
        throw new Error(
          `skill "${skill.route}" declares ${skill.tools.length} tools, over the ` +
            `cap of ${MAX_TOOLS_PER_SKILL}. Split the skill; do not raise the cap.`,
        );
      }
      if (new Set(skill.tools).size !== skill.tools.length) {
        throw new Error(`skill "${skill.route}" lists a tool twice`);
      }
      if (this.byRoute.has(skill.route)) {
        throw new Error(`route "${skill.route}" is declared twice`);
      }
      this.byRoute.set(skill.route, skill);
    }
  }

  /**
   * Tools for a route, or `undefined` when this route does not narrow.
   *
   * `undefined` means "no narrowing", NOT "no tools" — the caller passes it
   * straight to `allowedTools`, where undefined means every registered tool.
   * Returning an empty array here would silently disarm the agent.
   */
  toolsFor(route: Route): string[] | undefined {
    return this.byRoute.get(route)?.tools;
  }

  routes(): Route[] {
    return [...this.byRoute.keys()];
  }

  /** Every skill's tool count, for the test that asserts the bound holds. */
  toolCounts(): Array<{ route: Route; count: number }> {
    return [...this.byRoute.values()].map((s) => ({ route: s.route, count: s.tools.length }));
  }
}
