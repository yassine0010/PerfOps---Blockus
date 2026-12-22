// ─── SLI-1 Cross-Instance Attempt Tracker ────────────────────
// Tracks client-started actions (Host/Join, Login, Register, Profile, Leaderboard)
// with a 15s watchdog so closed tabs / lost responses count as failures.
// When an AttemptStore (Redis GETDEL) is active, attempt-start and attempt-finish
// can land on different backend processes and each attempt is still counted once.

export type AttemptOutcome = 'success' | 'failure' | 'excluded';

export interface AttemptCounters {
  attempts: number;
  success: number;
}

export interface AttemptStore {
  isActive(): boolean;
  markPending(attemptId: string, ttlMs: number): Promise<void>;
  claimPending(attemptId: string): Promise<boolean>;
  markTimedOut(attemptId: string, ttlMs: number): Promise<void>;
  consumeTimedOut(attemptId: string): Promise<boolean>;
}

interface PendingAttempt {
  action: string;
  startedAt: number;
  timer: NodeJS.Timeout;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const REDIS_PENDING_BUFFER_MS = 10_000;
const REDIS_TIMEDOUT_TTL_MS = 60_000;
const MAX_PENDING_ATTEMPTS = 10_000;
const MAX_LOCAL_TIMEDOUT_IDS = 1_000;

export class SliAttemptTracker {
  public readonly counters: AttemptCounters = { attempts: 0, success: 0 };
  private readonly pendingAttempts = new Map<string, PendingAttempt>();
  private readonly recentlyTimedOut = new Set<string>();
  private readonly timeoutMs: number;
  private readonly maxPendingAttempts: number;
  private readonly store?: AttemptStore;

  constructor(options?: { timeoutMs?: number; maxPendingAttempts?: number; store?: AttemptStore }) {
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxPendingAttempts = Math.max(1, options?.maxPendingAttempts ?? MAX_PENDING_ATTEMPTS);
    this.store = options?.store;
  }

  private recordOutcome(outcome: AttemptOutcome): void {
    if (outcome === 'success') {
      this.counters.attempts++;
      this.counters.success++;
    } else if (outcome === 'failure') {
      this.counters.attempts++;
    }
    // 'excluded' (user typos, wrong room code, bad password) does not increment counters
  }

  private rememberLocalTimedOut(attemptId: string): void {
    this.recentlyTimedOut.add(attemptId);
    if (this.recentlyTimedOut.size > MAX_LOCAL_TIMEDOUT_IDS) {
      const first = this.recentlyTimedOut.values().next().value;
      if (first) this.recentlyTimedOut.delete(first);
    }
  }

  public async startAttempt(attemptId: string, action: string): Promise<void> {
    if (this.pendingAttempts.size >= this.maxPendingAttempts) {
      const firstKey = this.pendingAttempts.keys().next().value;
      if (firstKey) {
        const old = this.pendingAttempts.get(firstKey);
        if (old) clearTimeout(old.timer);
        this.pendingAttempts.delete(firstKey);
      }
    }

    const existing = this.pendingAttempts.get(attemptId);
    if (existing) {
      clearTimeout(existing.timer);
    }

    const useRedis = Boolean(this.store?.isActive());
    if (useRedis && this.store) {
      try {
        await this.store.markPending(attemptId, this.timeoutMs + REDIS_PENDING_BUFFER_MS);
      } catch (err) {
        console.error('[SLI-1] Redis markPending error, falling back to local:', err);
      }
    }

    const timer = setTimeout(() => {
      void this.handleTimeout(attemptId);
    }, this.timeoutMs);

    if (timer.unref) timer.unref();

    this.pendingAttempts.set(attemptId, {
      action: String(action || 'unknown'),
      startedAt: Date.now(),
      timer,
    });
  }

  private async handleTimeout(attemptId: string): Promise<void> {
    this.pendingAttempts.delete(attemptId);

    if (this.store?.isActive()) {
      try {
        const claimed = await this.store.claimPending(attemptId);
        if (!claimed) {
          // Another backend instance already processed attempt-finish
          return;
        }
        await this.store.markTimedOut(attemptId, REDIS_TIMEDOUT_TTL_MS);
        this.counters.attempts++;
        return;
      } catch (err) {
        console.error('[SLI-1] Redis handleTimeout error:', err);
      }
    }

    this.rememberLocalTimedOut(attemptId);
    this.counters.attempts++;
  }

  public async finishAttempt(attemptId: string, outcome: AttemptOutcome): Promise<void> {
    const localPending = this.pendingAttempts.get(attemptId);
    if (localPending) {
      clearTimeout(localPending.timer);
      this.pendingAttempts.delete(attemptId);
    }

    if (this.store?.isActive()) {
      try {
        const claimed = await this.store.claimPending(attemptId);
        if (claimed) {
          this.recordOutcome(outcome);
          return;
        }

        const wasTimedOut = await this.store.consumeTimedOut(attemptId);
        if (wasTimedOut) {
          // Already timed out and counted as failure on the starting backend
          return;
        }

        if (!localPending && !this.recentlyTimedOut.has(attemptId)) {
          // Finished directly without prior pending start
          this.recordOutcome(outcome);
          return;
        }

        this.recentlyTimedOut.delete(attemptId);
        return;
      } catch (err) {
        console.error('[SLI-1] Redis finishAttempt error, falling back to local:', err);
      }
    }

    if (localPending) {
      this.recordOutcome(outcome);
    } else if (!this.recentlyTimedOut.has(attemptId)) {
      this.recordOutcome(outcome);
    } else {
      this.recentlyTimedOut.delete(attemptId);
    }
  }

  public recordBatchOutcomes(outcomes: Array<'success' | 'failure'>): void {
    for (const outcome of outcomes) {
      this.recordOutcome(outcome);
    }
  }

  public destroy(): void {
    for (const entry of this.pendingAttempts.values()) {
      clearTimeout(entry.timer);
    }
    this.pendingAttempts.clear();
    this.recentlyTimedOut.clear();
  }
}
