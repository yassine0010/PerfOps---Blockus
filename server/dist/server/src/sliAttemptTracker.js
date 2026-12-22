// ─── SLI-1 Cross-Instance Attempt Tracker ────────────────────
// Tracks client-started actions (Host/Join, Login, Register, Profile, Leaderboard)
// with a 15s watchdog so closed tabs / lost responses count as failures.
// When an AttemptStore (Redis GETDEL) is active, attempt-start and attempt-finish
// can land on different backend processes and each attempt is still counted once.
const DEFAULT_TIMEOUT_MS = 15_000;
const REDIS_PENDING_BUFFER_MS = 10_000;
const REDIS_TIMEDOUT_TTL_MS = 60_000;
const MAX_PENDING_ATTEMPTS = 10_000;
const MAX_LOCAL_TIMEDOUT_IDS = 1_000;
export class SliAttemptTracker {
    counters = { attempts: 0, success: 0 };
    pendingAttempts = new Map();
    recentlyTimedOut = new Set();
    timeoutMs;
    maxPendingAttempts;
    store;
    constructor(options) {
        this.timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        this.maxPendingAttempts = Math.max(1, options?.maxPendingAttempts ?? MAX_PENDING_ATTEMPTS);
        this.store = options?.store;
    }
    recordOutcome(outcome) {
        if (outcome === 'success') {
            this.counters.attempts++;
            this.counters.success++;
        }
        else if (outcome === 'failure') {
            this.counters.attempts++;
        }
        // 'excluded' (user typos, wrong room code, bad password) does not increment counters
    }
    rememberLocalTimedOut(attemptId) {
        this.recentlyTimedOut.add(attemptId);
        if (this.recentlyTimedOut.size > MAX_LOCAL_TIMEDOUT_IDS) {
            const first = this.recentlyTimedOut.values().next().value;
            if (first)
                this.recentlyTimedOut.delete(first);
        }
    }
    async startAttempt(attemptId, action) {
        if (this.pendingAttempts.size >= this.maxPendingAttempts) {
            const firstKey = this.pendingAttempts.keys().next().value;
            if (firstKey) {
                const old = this.pendingAttempts.get(firstKey);
                if (old)
                    clearTimeout(old.timer);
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
            }
            catch (err) {
                console.error('[SLI-1] Redis markPending error, falling back to local:', err);
            }
        }
        const timer = setTimeout(() => {
            void this.handleTimeout(attemptId);
        }, this.timeoutMs);
        if (timer.unref)
            timer.unref();
        this.pendingAttempts.set(attemptId, {
            action: String(action || 'unknown'),
            startedAt: Date.now(),
            timer,
        });
    }
    async handleTimeout(attemptId) {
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
            }
            catch (err) {
                console.error('[SLI-1] Redis handleTimeout error:', err);
            }
        }
        this.rememberLocalTimedOut(attemptId);
        this.counters.attempts++;
    }
    async finishAttempt(attemptId, outcome) {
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
            }
            catch (err) {
                console.error('[SLI-1] Redis finishAttempt error, falling back to local:', err);
            }
        }
        if (localPending) {
            this.recordOutcome(outcome);
        }
        else if (!this.recentlyTimedOut.has(attemptId)) {
            this.recordOutcome(outcome);
        }
        else {
            this.recentlyTimedOut.delete(attemptId);
        }
    }
    recordBatchOutcomes(outcomes) {
        for (const outcome of outcomes) {
            this.recordOutcome(outcome);
        }
    }
    destroy() {
        for (const entry of this.pendingAttempts.values()) {
            clearTimeout(entry.timer);
        }
        this.pendingAttempts.clear();
        this.recentlyTimedOut.clear();
    }
}
