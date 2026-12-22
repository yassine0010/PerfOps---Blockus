import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SliAttemptTracker, type AttemptStore } from '../server/src/sliAttemptTracker.ts';

function createMemoryAttemptStore(): AttemptStore {
  const pending = new Set<string>();
  const timedOut = new Set<string>();
  return {
    isActive: () => true,
    markPending: async (attemptId: string) => {
      pending.add(attemptId);
    },
    claimPending: async (attemptId: string) => {
      return pending.delete(attemptId);
    },
    markTimedOut: async (attemptId: string) => {
      timedOut.add(attemptId);
    },
    consumeTimedOut: async (attemptId: string) => {
      return timedOut.delete(attemptId);
    },
  };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('server/sliAttemptTracker (local mode)', () => {
  it('tracks success, failure, and excluded outcomes without double counting', async () => {
    const tracker = new SliAttemptTracker({ timeoutMs: 30 });
    try {
      await tracker.startAttempt('a1', 'join');
      await tracker.finishAttempt('a1', 'success');

      await tracker.startAttempt('a2', 'login');
      await tracker.finishAttempt('a2', 'failure');

      await tracker.startAttempt('a3', 'join');
      await tracker.finishAttempt('a3', 'excluded');

      // Direct finish without prior start
      await tracker.finishAttempt('a4', 'success');

      await delay(50);

      assert.deepEqual(tracker.counters, { attempts: 3, success: 2 });
    } finally {
      tracker.destroy();
    }
  });

  it('counts timed-out attempts as failures and ignores late completions', async () => {
    const tracker = new SliAttemptTracker({ timeoutMs: 25 });
    try {
      await tracker.startAttempt('a_timeout', 'host');
      await delay(45);
      await tracker.finishAttempt('a_timeout', 'success');

      assert.deepEqual(tracker.counters, { attempts: 1, success: 0 });
    } finally {
      tracker.destroy();
    }
  });
});

describe('server/sliAttemptTracker (cross-instance store)', () => {
  it('claims attempt across two instances exactly once and prevents false timeout failure', async () => {
    const sharedStore = createMemoryAttemptStore();
    const nodeA = new SliAttemptTracker({ timeoutMs: 30, store: sharedStore });
    const nodeB = new SliAttemptTracker({ timeoutMs: 30, store: sharedStore });

    try {
      // Split across nodes: start hits nodeA, finish hits nodeB
      await nodeA.startAttempt('split_ok', 'join');
      await nodeB.finishAttempt('split_ok', 'success');

      await nodeA.startAttempt('split_excluded', 'login');
      await nodeB.finishAttempt('split_excluded', 'excluded');

      // Wait past nodeA's watchdog timeout — nodeA must NOT count split_ok or split_excluded as failures
      await delay(55);

      const totalAttempts = nodeA.counters.attempts + nodeB.counters.attempts;
      const totalSuccess = nodeA.counters.success + nodeB.counters.success;
      assert.equal(totalAttempts, 1);
      assert.equal(totalSuccess, 1);
    } finally {
      nodeA.destroy();
      nodeB.destroy();
    }
  });

  it('prevents nodeB from counting a late finish after nodeA timed out', async () => {
    const sharedStore = createMemoryAttemptStore();
    const nodeA = new SliAttemptTracker({ timeoutMs: 25, store: sharedStore });
    const nodeB = new SliAttemptTracker({ timeoutMs: 25, store: sharedStore });

    try {
      await nodeA.startAttempt('split_timeout', 'profile');
      await delay(50);

      // Late completion arrives on nodeB after nodeA's 15s watchdog already fired
      await nodeB.finishAttempt('split_timeout', 'success');

      assert.equal(nodeA.counters.attempts + nodeB.counters.attempts, 1);
      assert.equal(nodeA.counters.success + nodeB.counters.success, 0);
    } finally {
      nodeA.destroy();
      nodeB.destroy();
    }
  });

  it('evicts oldest pending attempt at cap, resets duplicate timers, and handles batch outcomes', async () => {
    const tracker = new SliAttemptTracker({ timeoutMs: 40, maxPendingAttempts: 2 });
    try {
      await tracker.startAttempt('old_1', 'join');
      await tracker.startAttempt('keep_1', 'join');
      // Starting 3rd attempt evicts old_1 before its timer can fire
      await tracker.startAttempt('keep_2', 'join');

      // Re-arm keep_1; finishing both keeps counters clean
      await tracker.startAttempt('keep_1', 'join');
      await tracker.finishAttempt('keep_1', 'success');
      await tracker.finishAttempt('keep_2', 'failure');

      tracker.recordBatchOutcomes(['success', 'failure', 'success']);

      await delay(60);
      assert.deepEqual(tracker.counters, { attempts: 5, success: 3 });
    } finally {
      tracker.destroy();
    }
  });

  it('falls back gracefully to local mode when Redis store throws transient errors', async () => {
    const failingStore: AttemptStore = {
      isActive: () => true,
      markPending: async () => {
        throw new Error('ECONNREFUSED');
      },
      claimPending: async () => {
        throw new Error('ECONNREFUSED');
      },
      markTimedOut: async () => {
        throw new Error('ECONNREFUSED');
      },
      consumeTimedOut: async () => {
        throw new Error('ECONNREFUSED');
      },
    };
    const tracker = new SliAttemptTracker({ timeoutMs: 30, store: failingStore });
    const origErr = console.error;
    console.error = () => {};
    try {
      await tracker.startAttempt('err_1', 'login');
      await tracker.finishAttempt('err_1', 'success');
      assert.deepEqual(tracker.counters, { attempts: 1, success: 1 });
    } finally {
      console.error = origErr;
      tracker.destroy();
    }
  });
});
