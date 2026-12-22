import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { joinMetrics } from '../client/src/utils/joinMetrics.ts';

const origWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
const origNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const origLocalStorageDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
const origFetchDesc = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
const origBlobDesc = Object.getOwnPropertyDescriptor(globalThis, 'Blob');

interface SentCall {
  via: 'beacon' | 'fetch';
  url: string;
  body: Record<string, any>;
}

const storageMap = new Map<string, string>();
const windowListeners = new Map<string, Array<() => void>>();
let sentCalls: SentCall[] = [];
let mockOnline = true;
let beaconReturn = true;
let fetchImpl: (url: string, init?: any) => Promise<any>;

function installMocks() {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
      setItem: (k: string, v: string) => {
        storageMap.set(k, String(v));
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
      clear: () => storageMap.clear(),
    },
  });

  Object.defineProperty(globalThis, 'Blob', {
    configurable: true,
    writable: true,
    value: class MockBlob {
      public readonly raw: string;
      constructor(parts: unknown[]) {
        this.raw = parts.map(String).join('');
      }
    },
  });

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      get onLine() {
        return mockOnline;
      },
      sendBeacon: (url: string, blob: { raw: string }) => {
        if (!beaconReturn) return false;
        sentCalls.push({ via: 'beacon', url, body: JSON.parse(blob.raw) });
        return true;
      },
    },
  });

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { protocol: 'http:', host: 'localhost:3000', hostname: 'localhost', port: '3000' },
      addEventListener: (event: string, cb: () => void) => {
        const list = windowListeners.get(event) || [];
        list.push(cb);
        windowListeners.set(event, list);
      },
    },
  });

  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    value: (url: string, init?: any) => fetchImpl(url, init),
  });
}

function restoreDescriptor(key: string, desc: PropertyDescriptor | undefined) {
  if (desc) {
    Object.defineProperty(globalThis, key, desc);
  } else {
    delete (globalThis as Record<string, unknown>)[key];
  }
}

const flushMicrotasks = () => new Promise((r) => setTimeout(r, 5));

describe('client/utils/joinMetrics', () => {
  beforeEach(() => {
    storageMap.clear();
    windowListeners.clear();
    sentCalls = [];
    mockOnline = true;
    beaconReturn = true;
    fetchImpl = async (url: string, init?: any) => {
      sentCalls.push({ via: 'fetch', url, body: JSON.parse(init?.body || '{}') });
      return { ok: true, status: 204 };
    };
    installMocks();
  });

  after(() => {
    restoreDescriptor('window', origWindowDesc);
    restoreDescriptor('navigator', origNavigatorDesc);
    restoreDescriptor('localStorage', origLocalStorageDesc);
    restoreDescriptor('fetch', origFetchDesc);
    restoreDescriptor('Blob', origBlobDesc);
  });

  it('tracks host/join success, excluded typos, network errors, and timeout fallback', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    t.mock.timers.setTime(1_000_000);

    // 1. Successful host flow emits attempt-start, join-duration, attempt-finish(success)
    joinMetrics.start('host');
    // Duplicate start while active should be ignored
    joinMetrics.start('join');
    t.mock.timers.tick(250);
    joinMetrics.success();
    await Promise.resolve();
    await Promise.resolve();

    const successCalls = [...sentCalls];
    assert.equal(successCalls.length, 3);
    assert.equal(successCalls[0].url, '/api/metrics/attempt-start');
    assert.equal(successCalls[0].body.action, 'host');
    assert.equal(successCalls[1].url, '/api/metrics/join-duration');
    assert.equal(successCalls[1].body.durationMs, 250);
    assert.equal(successCalls[2].url, '/api/metrics/attempt-finish');
    assert.equal(successCalls[2].body.outcome, 'success');
    assert.equal(successCalls[2].body.attemptId, successCalls[0].body.attemptId);

    // 2. Excluded typos (wrongCode / rejected) emit excluded without join-duration
    sentCalls = [];
    joinMetrics.start('join');
    joinMetrics.wrongCode();
    await Promise.resolve();
    assert.equal(sentCalls.length, 2);
    assert.equal(sentCalls[1].body.outcome, 'excluded');

    sentCalls = [];
    joinMetrics.start('join');
    joinMetrics.rejected();
    await Promise.resolve();
    assert.equal(sentCalls[1].body.outcome, 'excluded');

    // 3. Network error emits failure
    sentCalls = [];
    joinMetrics.start('join');
    joinMetrics.networkError();
    await Promise.resolve();
    assert.equal(sentCalls[1].body.outcome, 'failure');

    // 4. Unfinished join times out after 15s and emits failure
    sentCalls = [];
    joinMetrics.start('join');
    t.mock.timers.tick(15_000);
    await Promise.resolve();
    assert.equal(sentCalls.length, 2);
    assert.equal(sentCalls[1].url, '/api/metrics/attempt-finish');
    assert.equal(sentCalls[1].body.outcome, 'failure');
  });

  it('tracks page actions (SLI-6), ignores duplicate finish calls, and filters client events', async () => {
    const finishLogin = joinMetrics.startAction('login');
    finishLogin('success');
    finishLogin('failure'); // duplicate finish must be ignored

    const finishRegister = joinMetrics.startAction('register');
    finishRegister('excluded'); // must not emit page-duration

    joinMetrics.recordMoveDuration(42);
    joinMetrics.recordMoveDuration(-5); // ignored
    joinMetrics.recordClientWsDisconnect(1006);
    joinMetrics.recordClientMoveRejected('edge_touch');
    joinMetrics.recordClientMessagesReceived(0); // ignored
    joinMetrics.recordClientMessagesReceived(12);

    await flushMicrotasks();

    const urls = sentCalls.map((c) => c.url);
    assert.equal(urls.filter((u) => u === '/api/metrics/page-duration').length, 1);
    assert.equal(
      sentCalls.filter((c) => c.url === '/api/metrics/attempt-finish').map((c) => c.body.outcome).join(','),
      'success,excluded'
    );
    assert.equal(sentCalls.some((c) => c.url === '/api/metrics/move-duration' && c.body.durationMs === 42), true);
    assert.equal(
      sentCalls.some((c) => c.url === '/api/metrics/client-events' && c.body.type === 'messages_received' && c.body.count === 12),
      true
    );
    assert.equal(
      sentCalls.some((c) => c.url === '/api/metrics/client-events' && c.body.type === 'messages_received' && c.body.count === 0),
      false
    );
  });

  it('queues offline beacons (capped at 50) and flushes them FIFO when back online', async () => {
    mockOnline = false;
    for (let i = 0; i < 55; i++) {
      joinMetrics.recordMoveDuration(i + 1);
    }

    const queuedRaw = storageMap.get('blokus_offline_beacons_queue');
    assert.ok(queuedRaw);
    const queued = JSON.parse(queuedRaw);
    assert.equal(queued.length, 50);
    // Oldest 5 were trimmed; first remaining item is durationMs = 6
    assert.equal(queued[0].data.durationMs, 6);
    assert.equal(queued[49].data.durationMs, 55);

    // Go online and initialize window listener, then trigger 'online' flush
    mockOnline = true;
    joinMetrics.init();
    const onlineListeners = windowListeners.get('online') || [];
    for (const cb of onlineListeners) cb();

    await new Promise((r) => setTimeout(r, 30));

    const remaining = JSON.parse(storageMap.get('blokus_offline_beacons_queue') || '[]');
    assert.equal(remaining.length, 0);
    assert.equal(sentCalls.filter((c) => c.via === 'fetch' && c.url === '/api/metrics/move-duration').length, 50);
    assert.equal(sentCalls[0].body.durationMs, 6);
    assert.equal(sentCalls[49].body.durationMs, 55);
  });

  it('enqueues beacons when sendBeacon fails and fetch returns 5xx', async () => {
    beaconReturn = false;
    fetchImpl = async () => ({ ok: false, status: 503 });

    joinMetrics.recordMoveDuration(123);
    await flushMicrotasks();

    const queued = JSON.parse(storageMap.get('blokus_offline_beacons_queue') || '[]');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].endpoint, '/api/metrics/move-duration');
    assert.equal(queued[0].data.durationMs, 123);
  });
});
