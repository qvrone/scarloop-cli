/**
 * WR-2 / CE-4 — the task-state ledger (arXiv 2608.00808, "Turning Interaction
 * History into Execution State").
 *
 * The paper's point: an agent's history is execution state, not prompt text.
 * Every observation is tied to the exact bytes it was made on, so the agent can
 * tell a still-true fact from a stale one, skip work whose inputs have not
 * changed, and notice when it is going in a circle. All of it without a single
 * extra model call — this module only does bookkeeping.
 *
 * The rule that makes it safe: a recorded result is reused only after the
 * CURRENT hash of every file it depended on has been re-read and found equal.
 * The ledger never trusts a caller's idea of "unchanged"; `reuseCheck` reads
 * the hashes itself, so a file changed by any route (not only through
 * `noteFile`) is a miss and the check runs again.
 */

/** One file's exact content, by path and sha256. */
export interface FileStamp {
  path: string;
  sha256: string;
}

export interface LedgerObservation {
  id: number;
  kind: string;
  stamps: readonly FileStamp[];
  value: string;
  attempt: number;
}

export interface ReusedCheck<T> {
  result: T;
  /** The attempt whose run produced the reused result. */
  attempt: number;
}

export interface WorkNote {
  repeated: boolean;
  /** The first attempt that did this same work (equal to `attempt` when not repeated). */
  firstAttempt: number;
}

export interface TaskStateLedgerStats {
  observations: number;
  checks: number;
  dropped: number;
  reused: number;
  repeated: number;
}

export interface TaskStateLedgerOptions {
  maxObservations?: number;
  maxChecks?: number;
  maxWork?: number;
}

/** Reads a file's current sha256; null when it cannot be read (treated as changed). */
export type ReadSha = (path: string) => Promise<string | null>;

export const MAX_OBSERVATION_VALUE_BYTES = 8 * 1024;
const DEFAULT_MAX_OBSERVATIONS = 256;
const DEFAULT_MAX_CHECKS = 64;
const DEFAULT_MAX_WORK = 512;
const SHA256 = /^[0-9a-f]{64}$/;

interface CheckEntry<T> {
  stamps: readonly FileStamp[];
  result: T;
  attempt: number;
}

function cleanStamps(stamps: readonly FileStamp[]): FileStamp[] {
  const byPath = new Map<string, string>();
  for (const stamp of stamps) {
    if (typeof stamp.path !== 'string' || stamp.path.length === 0 || !SHA256.test(stamp.sha256)) {
      throw new TypeError('a file stamp needs a path and a 64-hex sha256');
    }
    const earlier = byPath.get(stamp.path);
    if (earlier !== undefined && earlier !== stamp.sha256) throw new TypeError(`file ${stamp.path} is stamped with two hashes`);
    byPath.set(stamp.path, stamp.sha256);
  }
  return [...byPath.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([path, sha256]) => ({ path, sha256 }));
}

/** A stable key for a set of file stamps: equal iff the same files have the same bytes. */
export function stampKey(stamps: readonly FileStamp[]): string {
  return cleanStamps(stamps).map((stamp) => `${stamp.path}@${stamp.sha256}`).join('\n');
}

function evictOldest<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const first = map.keys().next();
    if (first.done) return;
    map.delete(first.value);
  }
}

export class TaskStateLedger<T = unknown> {
  private readonly current = new Map<string, string>();
  private readonly observed = new Map<number, LedgerObservation>();
  private readonly checks = new Map<string, CheckEntry<T>>();
  private readonly work = new Map<string, number>();
  private readonly maxObservations: number;
  private readonly maxChecks: number;
  private readonly maxWork: number;
  private nextId = 1;
  private dropped = 0;
  private reused = 0;
  private repeated = 0;

  constructor(options: TaskStateLedgerOptions = {}) {
    this.maxObservations = options.maxObservations ?? DEFAULT_MAX_OBSERVATIONS;
    this.maxChecks = options.maxChecks ?? DEFAULT_MAX_CHECKS;
    this.maxWork = options.maxWork ?? DEFAULT_MAX_WORK;
  }

  /**
   * The file now has these bytes. Every observation stamped with a different
   * hash for it is dropped; returns how many. Check results are not dropped
   * here: they are content-addressed (a result belongs to exact input bytes),
   * so a file that returns to those bytes may reuse it — and `reuseCheck`
   * re-reads every hash before it does.
   */
  noteFile(path: string, sha256: string): number {
    const [stamp] = cleanStamps([{ path, sha256 }]);
    this.current.set(stamp.path, stamp.sha256);
    const stale = (stamps: readonly FileStamp[]) => stamps.some((s) => s.path === stamp.path && s.sha256 !== stamp.sha256);
    let count = 0;
    for (const [id, observation] of this.observed) {
      if (stale(observation.stamps)) { this.observed.delete(id); count += 1; }
    }
    this.dropped += count;
    return count;
  }

  /** Records what was seen on exactly these file bytes. */
  observe(kind: string, stamps: readonly FileStamp[], value: string, attempt: number): LedgerObservation {
    const observation: LedgerObservation = {
      id: this.nextId++,
      kind,
      stamps: cleanStamps(stamps),
      value: value.length > MAX_OBSERVATION_VALUE_BYTES ? value.slice(0, MAX_OBSERVATION_VALUE_BYTES) : value,
      attempt,
    };
    this.observed.set(observation.id, observation);
    evictOldest(this.observed, this.maxObservations);
    return observation;
  }

  /** Observations still true of every file as last noted, oldest first. */
  observations(kind?: string): LedgerObservation[] {
    return [...this.observed.values()].filter((observation) =>
      (kind === undefined || observation.kind === kind) &&
      observation.stamps.every((stamp) => {
        const now = this.current.get(stamp.path);
        return now === undefined || now === stamp.sha256;
      }));
  }

  /** Records a check result whose inputs were exactly these files. */
  recordCheck(key: string, stamps: readonly FileStamp[], result: T, attempt: number): void {
    this.checks.delete(key);
    this.checks.set(key, { stamps: cleanStamps(stamps), result, attempt });
    evictOldest(this.checks, this.maxChecks);
  }

  /**
   * The earlier result for `key`, only if every file it depended on still has
   * the same bytes, read now through `readSha`. Any difference, or a file that
   * cannot be read, drops the entry and returns null: the check must run again.
   */
  async reuseCheck(key: string, readSha: ReadSha): Promise<ReusedCheck<T> | null> {
    const entry = this.checks.get(key);
    if (!entry) return null;
    for (const stamp of entry.stamps) {
      let now: string | null;
      try {
        now = await readSha(stamp.path);
      } catch {
        now = null;
      }
      if (now !== stamp.sha256) {
        this.checks.delete(key);
        this.dropped += 1;
        return null;
      }
    }
    this.reused += 1;
    return { result: entry.result, attempt: entry.attempt };
  }

  /** Notes a unit of work by signature; flags it when the same work was done before. */
  noteWork(signature: string, attempt: number): WorkNote {
    const first = this.work.get(signature);
    if (first !== undefined) {
      this.repeated += 1;
      return { repeated: true, firstAttempt: first };
    }
    this.work.set(signature, attempt);
    evictOldest(this.work, this.maxWork);
    return { repeated: false, firstAttempt: attempt };
  }

  stats(): TaskStateLedgerStats {
    return { observations: this.observed.size, checks: this.checks.size, dropped: this.dropped, reused: this.reused, repeated: this.repeated };
  }
}
