import {
  DEFAULT_CIRCUIT_BREAKER,
  type CircuitBreakerConfig,
  type CircuitBreakerEvent,
  type CircuitBreakerStore,
} from './types.js';

/**
 * Consecutive-failure tracking, per (workspace, playbook).
 *
 * A playbook that fails or is denied N times in a row is broken, misconfigured,
 * or under attack — none of which improve by trying again unattended.
 *
 * Per workspace, NEVER global: one tenant's broken playbook must not stop
 * anybody else's. A global breaker turns a single tenant's bad config into a
 * platform outage.
 *
 * Policy denials count toward the threshold alongside failures. A playbook
 * repeatedly proposing calls the policy layer rejects is disagreeing with its
 * own rules, and that is exactly as broken as one that throws.
 */

export function breakerKey(workspaceId: string, playbookId: string): string {
  if (!workspaceId) throw new Error('circuit breaker requires workspaceId');
  return `breaker ${workspaceId} ${playbookId}`;
}

export class InMemoryCircuitBreakerStore implements CircuitBreakerStore {
  private readonly counts = new Map<string, number>();

  async record(
    workspaceId: string,
    playbookId: string,
    event: CircuitBreakerEvent,
    config: CircuitBreakerConfig = DEFAULT_CIRCUIT_BREAKER,
  ): Promise<{ consecutiveFailures: number; tripped: boolean }> {
    const key = breakerKey(workspaceId, playbookId);

    // A success resets the run. The threshold is about CONSECUTIVE failures:
    // five failures spread across a thousand successful actions is noise, five
    // in a row is a broken playbook.
    if (event === 'success') {
      this.counts.set(key, 0);
      return { consecutiveFailures: 0, tripped: false };
    }

    const next = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, next);
    return { consecutiveFailures: next, tripped: next >= config.threshold };
  }

  async getConsecutiveFailures(workspaceId: string, playbookId: string): Promise<number> {
    return this.counts.get(breakerKey(workspaceId, playbookId)) ?? 0;
  }

  async reset(workspaceId: string, playbookId: string): Promise<void> {
    this.counts.delete(breakerKey(workspaceId, playbookId));
  }
}

/** Minimal ioredis surface for the breaker. */
export interface RedisBreakerLike {
  incr(key: string): Promise<number>;
  set(key: string, value: string): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
}

export class RedisCircuitBreakerStore implements CircuitBreakerStore {
  constructor(private readonly redis: RedisBreakerLike) {}

  async record(
    workspaceId: string,
    playbookId: string,
    event: CircuitBreakerEvent,
    config: CircuitBreakerConfig = DEFAULT_CIRCUIT_BREAKER,
  ): Promise<{ consecutiveFailures: number; tripped: boolean }> {
    const key = breakerKey(workspaceId, playbookId);
    if (event === 'success') {
      await this.redis.set(key, '0');
      return { consecutiveFailures: 0, tripped: false };
    }
    // INCR is atomic, so concurrent failures cannot lose a count and let the
    // breaker trip late.
    const next = await this.redis.incr(key);
    return { consecutiveFailures: next, tripped: next >= config.threshold };
  }

  async getConsecutiveFailures(workspaceId: string, playbookId: string): Promise<number> {
    const v = await this.redis.get(breakerKey(workspaceId, playbookId));
    return v == null ? 0 : Number(v);
  }

  async reset(workspaceId: string, playbookId: string): Promise<void> {
    await this.redis.del(breakerKey(workspaceId, playbookId));
  }
}
