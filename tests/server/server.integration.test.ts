import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createBlokusServer } from '../../server/src/server.ts';
import type { ClusterCoordinator } from '../../server/src/redisCluster.ts';
import { RemoteRoomSocket, type ClusterEnvelope } from '../../server/src/remoteRoomSocket.ts';
import type { AttemptStore } from '../../server/src/sliAttemptTracker.ts';
import type { ServerMessage } from '../../shared/types.ts';

class WsTestClient {
  public readonly ws: WebSocket;
  private readonly queue: ServerMessage[] = [];
  private readonly waiters: Array<{
    predicate: (msg: ServerMessage) => boolean;
    resolve: (msg: ServerMessage) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  public closed: { code: number; reason: string } | null = null;
  private closeWaiters: Array<(info: { code: number; reason: string }) => void> = [];

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data)) as ServerMessage;
      for (let i = 0; i < this.waiters.length; i++) {
        const w = this.waiters[i];
        if (w.predicate(msg)) {
          this.waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(msg);
          return;
        }
      }
      this.queue.push(msg);
    });
    this.ws.addEventListener('close', (event) => {
      this.closed = { code: event.code, reason: event.reason };
      for (const resolve of this.closeWaiters) resolve(this.closed);
      this.closeWaiters = [];
    });
  }

  async waitOpen(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener('error', (err) => reject(err), { once: true });
    });
  }

  send(msg: unknown): void {
    this.ws.send(JSON.stringify(msg));
  }

  waitFor(predicate: (msg: ServerMessage) => boolean, timeoutMs = 4000): Promise<ServerMessage> {
    for (let i = 0; i < this.queue.length; i++) {
      if (predicate(this.queue[i])) {
        const [found] = this.queue.splice(i, 1);
        return Promise.resolve(found);
      }
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WS message after ${timeoutMs}ms`));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  waitClose(timeoutMs = 4000): Promise<{ code: number; reason: string }> {
    if (this.closed) return Promise.resolve(this.closed);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for WS close')), timeoutMs);
      this.closeWaiters.push((info) => {
        clearTimeout(timer);
        resolve(info);
      });
    });
  }

  close(): void {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close();
    }
  }
}

function createInMemoryClusterHub() {
  const nodes = new Map<string, (env: ClusterEnvelope) => void>();
  const rooms = new Map<string, string>();
  const pendingAttempts = new Set<string>();
  const timedOutAttempts = new Set<string>();

  function createNode(selfId: string): ClusterCoordinator {
    let handler: ((env: ClusterEnvelope) => void) | null = null;
    let active = false;

    const attemptStore: AttemptStore = {
      isActive: () => active,
      markPending: async (id) => {
        pendingAttempts.add(id);
      },
      claimPending: async (id) => pendingAttempts.delete(id),
      markTimedOut: async (id) => {
        timedOutAttempts.add(id);
      },
      consumeTimedOut: async (id) => timedOutAttempts.delete(id),
    };

    return {
      selfId,
      isEnabled: () => true,
      isReady: () => active,
      onMessage: (h) => {
        handler = h;
      },
      start: async () => {
        active = true;
        nodes.set(selfId, (env) => handler?.(env));
      },
      claimRoom: async (roomId) => {
        const key = roomId.toUpperCase();
        if (rooms.has(key)) return false;
        rooms.set(key, selfId);
        return true;
      },
      refreshRoom: (roomId) => {
        rooms.set(roomId.toUpperCase(), selfId);
      },
      releaseRoom: (roomId) => {
        const key = roomId.toUpperCase();
        if (rooms.get(key) === selfId) rooms.delete(key);
      },
      getRoomOwner: async (roomId) => {
        const owner = rooms.get(roomId.toUpperCase()) || null;
        return owner && nodes.has(owner) ? owner : null;
      },
      isNodeAlive: async (nodeId) => nodes.has(nodeId),
      publishToNode: (targetNodeId, envelope) => {
        const targetHandler = nodes.get(targetNodeId);
        if (targetHandler) {
          queueMicrotask(() => targetHandler(envelope));
        }
      },
      createRemoteSocket: (remoteNodeId, connId, onClosed) =>
        new RemoteRoomSocket(
          remoteNodeId,
          connId,
          (target, env) => {
            const targetHandler = nodes.get(target);
            if (targetHandler) {
              queueMicrotask(() => targetHandler(env));
            }
          },
          onClosed
        ),
      createAttemptStore: () => attemptStore,
      shutdown: async () => {
        active = false;
        nodes.delete(selfId);
        for (const [r, owner] of Array.from(rooms.entries())) {
          if (owner === selfId) rooms.delete(r);
        }
      },
    };
  }

  return { createNode };
}

describe('server HTTP & WebSocket integration', () => {
  it('handles auth lifecycle, input limits, profiler guard, telemetry beacons, and /metrics', async () => {
    const srv = createBlokusServer({ dbPath: ':memory:' });
    const { port } = await srv.start(0, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${port}`;
    const prevProfilerToken = process.env.PROFILER_TOKEN;

    try {
      // Health
      const health = await fetch(`${baseUrl}/health`);
      assert.equal(health.status, 200);
      assert.equal((await health.json()).status, 'ok');

      // Register -> /api/me -> Logout -> 401 -> Login -> Profile -> Leaderboard
      const regRes = await fetch(`${baseUrl}/api/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'int_user', password: 'pw12345', displayName: 'IntUser' }),
      });
      assert.equal(regRes.status, 200);
      const regJson = await regRes.json();
      assert.equal(regJson.success, true);
      const token = regJson.token as string;
      const userId = regJson.user.id as string;

      const meRes = await fetch(`${baseUrl}/api/me`, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(meRes.status, 200);
      assert.equal((await meRes.json()).user.username, 'int_user');

      await fetch(`${baseUrl}/api/logout`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
      const unauthRes = await fetch(`${baseUrl}/api/me`, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(unauthRes.status, 401);

      const loginRes = await fetch(`${baseUrl}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'int_user', password: 'pw12345' }),
      });
      assert.equal(loginRes.status, 200);

      const profileRes = await fetch(`${baseUrl}/api/profile/${userId}`);
      assert.equal(profileRes.status, 200);
      assert.equal((await profileRes.json()).user.displayName, 'IntUser');

      const lbRes = await fetch(`${baseUrl}/api/leaderboard`);
      assert.equal(lbRes.status, 200);

      // Malformed JSON -> 400
      const badJson = await fetch(`${baseUrl}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid_json',
      });
      assert.equal(badJson.status, 400);

      // Oversized > 10kb JSON -> 413
      const huge = await fetch(`${baseUrl}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'a', password: 'b', pad: 'x'.repeat(12000) }),
      });
      assert.equal(huge.status, 413);

      // Profiler access control: x-forwarded-for blocked (403); PROFILER_TOKEN accepted
      const proxied = await fetch(`${baseUrl}/api/debug/profile/status`, {
        headers: { 'x-forwarded-for': '1.2.3.4' },
      });
      assert.equal(proxied.status, 403);

      process.env.PROFILER_TOKEN = 'secret_prof_tok';
      const badTok = await fetch(`${baseUrl}/api/debug/profile/status`, {
        headers: { Authorization: 'Bearer wrong' },
      });
      assert.equal(badTok.status, 403);
      const goodTok = await fetch(`${baseUrl}/api/debug/profile/status`, {
        headers: { Authorization: 'Bearer secret_prof_tok' },
      });
      assert.equal(goodTok.status, 200);

      // SLI beacons + /metrics
      await fetch(`${baseUrl}/api/metrics/attempt-start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ attemptId: 'int_att_1', action: 'login' }),
      });
      await fetch(`${baseUrl}/api/metrics/attempt-finish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ attemptId: 'int_att_1', outcome: 'success' }),
      });
      await fetch(`${baseUrl}/api/metrics/join-duration`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ durationMs: 120 }),
      });
      await fetch(`${baseUrl}/api/metrics/move-duration`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ durationMs: 35 }),
      });
      await fetch(`${baseUrl}/api/metrics/page-duration`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ durationMs: 80 }),
      });

      const metricsRes = await fetch(`${baseUrl}/metrics`);
      assert.equal(metricsRes.status, 200);
      const metricsText = await metricsRes.text();
      assert.match(metricsText, /blokus_app_actions_total/);
      assert.match(metricsText, /blokus_move_duration_ms_bucket\{le="200"\}/);
      assert.match(metricsText, /blokus_active_ws_connections/);
    } finally {
      if (prevProfilerToken === undefined) {
        delete process.env.PROFILER_TOKEN;
      } else {
        process.env.PROFILER_TOKEN = prevProfilerToken;
      }
      await srv.stop();
    }
  });

  it('plays a real WebSocket match, enforces cooldowns & kicks (4002), and closes rate-limit abusers (1008)', async () => {
    const srv = createBlokusServer({ dbPath: ':memory:' });
    const { port } = await srv.start(0, '127.0.0.1');
    const wsUrl = `ws://127.0.0.1:${port}/ws`;

    const c1 = new WsTestClient(wsUrl);
    const c2 = new WsTestClient(wsUrl);
    const c3 = new WsTestClient(wsUrl);

    try {
      await Promise.all([c1.waitOpen(), c2.waitOpen(), c3.waitOpen()]);

      c1.send({ type: 'CREATE_ROOM', playerName: 'Host' });
      const created = await c1.waitFor((m) => m.type === 'ROOM_CREATED');
      assert.equal(created.type, 'ROOM_CREATED');
      const roomId = created.roomId;

      c2.send({ type: 'JOIN_ROOM', roomId, playerName: 'Player2' });
      const joined2 = await c2.waitFor((m) => m.type === 'ROOM_JOINED');
      assert.equal(joined2.type, 'ROOM_JOINED');

      c3.send({ type: 'JOIN_ROOM', roomId, playerName: 'ToKick' });
      const joined3 = await c3.waitFor((m) => m.type === 'ROOM_JOINED');
      assert.equal(joined3.type, 'ROOM_JOINED');

      // Host kicks c3 -> c3 gets ERROR + 4002 close
      c1.send({ type: 'KICK_PLAYER', roomId, playerId: joined3.playerId });
      const kickedErr = await c3.waitFor((m) => m.type === 'ERROR');
      assert.equal(kickedErr.type, 'ERROR');
      const closeInfo3 = await c3.waitClose();
      assert.equal(closeInfo3.code, 4002);

      // Start 2P match and play first moves
      c1.send({ type: 'START_GAME', roomId });
      await c1.waitFor((m) => m.type === 'ROOM_STATE_SYNC' && m.state.status === 'IN_PROGRESS');
      await c2.waitFor((m) => m.type === 'ROOM_STATE_SYNC' && m.state.status === 'IN_PROGRESS');

      c1.send({ type: 'PLACE_PIECE', roomId, pieceId: 'O1', rotation: 0, flip: false, originX: 0, originY: 19 });
      const move1 = await c2.waitFor((m) => m.type === 'MOVE_ACCEPTED');
      assert.equal(move1.type, 'MOVE_ACCEPTED');
      assert.equal(move1.nextTurn, 'YELLOW');

      c2.send({ type: 'PLACE_PIECE', roomId, pieceId: 'O1', rotation: 0, flip: false, originX: 0, originY: 0 });
      const move2 = await c1.waitFor((m) => m.type === 'MOVE_ACCEPTED' && m.move.color === 'YELLOW');
      assert.equal(move2.type, 'MOVE_ACCEPTED');
      assert.equal(move2.nextTurn, 'RED');

      // Rate limit check: flood >20 PINGs across 3 consecutive 1-second windows -> 1008 close
      const floodClient = new WsTestClient(wsUrl);
      await floodClient.waitOpen();
      for (let w = 0; w < 3; w++) {
        for (let i = 0; i < 25; i++) {
          if (floodClient.ws.readyState === WebSocket.OPEN) {
            floodClient.send({ type: 'PING', clientTs: Date.now() });
          }
        }
        if (w < 2) await new Promise((r) => setTimeout(r, 1050));
      }
      const floodClosed = await floodClient.waitClose();
      assert.equal(floodClosed.code, 1008);
    } finally {
      c1.close();
      c2.close();
      c3.close();
      await srv.stop();
    }
  });

  it('relays rooms, moves, reconnect replacement (4001), and SLI-1 claims across two backend instances', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blokus-xnode-'));
    const sharedDbPath = path.join(tmpDir, 'shared.db');
    const hub = createInMemoryClusterHub();

    const node1 = createBlokusServer({ dbPath: sharedDbPath, cluster: hub.createNode('node-1') });
    const node2 = createBlokusServer({ dbPath: sharedDbPath, cluster: hub.createNode('node-2') });

    const { port: port1 } = await node1.start(0, '127.0.0.1');
    const { port: port2 } = await node2.start(0, '127.0.0.1');

    const hostClient = new WsTestClient(`ws://127.0.0.1:${port1}/ws`);
    const remoteJoiner = new WsTestClient(`ws://127.0.0.1:${port2}/ws`);
    let replacedJoiner: WsTestClient | null = null;

    try {
      await Promise.all([hostClient.waitOpen(), remoteJoiner.waitOpen()]);

      // 1. Host creates room on node1; Joiner joins same room via node2
      hostClient.send({ type: 'CREATE_ROOM', playerName: 'Node1Host' });
      const created = await hostClient.waitFor((m) => m.type === 'ROOM_CREATED');
      assert.equal(created.type, 'ROOM_CREATED');

      remoteJoiner.send({ type: 'JOIN_ROOM', roomId: created.roomId, playerName: 'Node2Joiner' });
      const joined = await remoteJoiner.waitFor((m) => m.type === 'ROOM_JOINED');
      assert.equal(joined.type, 'ROOM_JOINED');
      assert.equal(joined.roomId, created.roomId);

      // Host on node1 receives ROOM_STATE_SYNC with both players
      const syncOnHost = await hostClient.waitFor(
        (m) => m.type === 'ROOM_STATE_SYNC' && m.state.players.length === 2
      );
      assert.equal(syncOnHost.type, 'ROOM_STATE_SYNC');

      // 2. Start match and play across nodes
      hostClient.send({ type: 'START_GAME', roomId: created.roomId });
      await hostClient.waitFor((m) => m.type === 'ROOM_STATE_SYNC' && m.state.status === 'IN_PROGRESS');
      await remoteJoiner.waitFor((m) => m.type === 'ROOM_STATE_SYNC' && m.state.status === 'IN_PROGRESS');

      // Node1 plays BLUE -> Node2 receives MOVE_ACCEPTED
      hostClient.send({ type: 'PLACE_PIECE', roomId: created.roomId, pieceId: 'O1', rotation: 0, flip: false, originX: 0, originY: 19 });
      const remoteSawMove = await remoteJoiner.waitFor((m) => m.type === 'MOVE_ACCEPTED' && m.move.color === 'BLUE');
      assert.equal(remoteSawMove.type, 'MOVE_ACCEPTED');

      // Node2 plays YELLOW -> Node1 receives MOVE_ACCEPTED
      remoteJoiner.send({ type: 'PLACE_PIECE', roomId: created.roomId, pieceId: 'O1', rotation: 0, flip: false, originX: 0, originY: 0 });
      const hostSawMove = await hostClient.waitFor((m) => m.type === 'MOVE_ACCEPTED' && m.move.color === 'YELLOW');
      assert.equal(hostSawMove.type, 'MOVE_ACCEPTED');

      // 3. Reconnect replacement across nodes: new tab reconnects on node2 -> old remote socket closes with 4001
      replacedJoiner = new WsTestClient(`ws://127.0.0.1:${port2}/ws`);
      await replacedJoiner.waitOpen();
      replacedJoiner.send({
        type: 'JOIN_ROOM',
        roomId: created.roomId,
        playerName: 'Node2Joiner',
        existingPlayerId: joined.playerId,
        playerToken: joined.playerToken,
      });

      const oldClosed = await remoteJoiner.waitClose();
      assert.equal(oldClosed.code, 4001);
      const reconnectedMsg = await replacedJoiner.waitFor((m) => m.type === 'ROOM_JOINED');
      assert.equal(reconnectedMsg.type, 'ROOM_JOINED');

      // 4. Cross-node SLI-1: attempt-start on node1, attempt-finish on node2 -> counted once
      await fetch(`http://127.0.0.1:${port1}/api/metrics/attempt-start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ attemptId: 'xnode_sli1', action: 'join' }),
      });
      await fetch(`http://127.0.0.1:${port2}/api/metrics/attempt-finish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ attemptId: 'xnode_sli1', outcome: 'success' }),
      });

      assert.equal(
        node1.attemptTracker.counters.attempts + node2.attemptTracker.counters.attempts,
        1
      );
      assert.equal(
        node1.attemptTracker.counters.success + node2.attemptTracker.counters.success,
        1
      );
    } finally {
      hostClient.close();
      remoteJoiner.close();
      replacedJoiner?.close();
      await node1.stop();
      await node2.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
