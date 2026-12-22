// ─── Redis Cluster Coordinator (Room Registry & Cross-Node Pub/Sub Relay) ───
// Optional horizontal-scaling layer controlled by REDIS_URL (e.g. redis://127.0.0.1:6379).
// When REDIS_URL is unset, operates cleanly as a single-node no-op so local dev needs no Redis.

import crypto from 'crypto';
import { Redis } from 'ioredis';
import type { AttemptStore } from './sliAttemptTracker.ts';
import { RemoteRoomSocket, type ClusterEnvelope } from './remoteRoomSocket.ts';

export { RemoteRoomSocket, type ClusterEnvelope };

const NODE_HEARTBEAT_INTERVAL_MS = 5_000;
const NODE_HEARTBEAT_TTL_MS = 15_000;
const DEFAULT_ROOM_REGISTRY_TTL_MS = 35 * 60 * 1000; // slightly above 30m WAITING TTL

const RELEASE_ROOM_LUA = `
  if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
  else
    return 0
  end
`;

export type ClusterMessageHandler = (envelope: ClusterEnvelope) => void;

export interface ClusterCoordinator {
  readonly selfId: string;
  isEnabled(): boolean;
  isReady(): boolean;
  onMessage(handler: ClusterMessageHandler): void;
  start(): Promise<void>;
  claimRoom(roomId: string, ttlMs?: number): Promise<boolean>;
  refreshRoom(roomId: string, ttlMs?: number): void;
  releaseRoom(roomId: string): void;
  getRoomOwner(roomId: string): Promise<string | null>;
  isNodeAlive(nodeId: string): Promise<boolean>;
  publishToNode(targetNodeId: string, envelope: ClusterEnvelope): void;
  createRemoteSocket(
    remoteNodeId: string,
    connId: string,
    onClosed?: (connId: string) => void
  ): RemoteRoomSocket;
  createAttemptStore(): AttemptStore;
  shutdown(): Promise<void>;
}

function inboxChannel(nodeId: string): string {
  return `blokus:node:${nodeId}:inbox`;
}

function nodeKey(nodeId: string): string {
  return `blokus:node:${nodeId}`;
}

function roomKey(roomId: string): string {
  return `blokus:room:${roomId.toUpperCase()}`;
}

function attemptKey(attemptId: string): string {
  return `blokus:sli1:attempt:${attemptId}`;
}

function timedOutKey(attemptId: string): string {
  return `blokus:sli1:timedout:${attemptId}`;
}

export class RedisClusterCoordinator implements ClusterCoordinator {
  public readonly selfId: string;
  private readonly redisUrl: string | null;
  private pub: Redis | null = null;
  private sub: Redis | null = null;
  private pubReady = false;
  private subReady = false;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private messageHandler: ClusterMessageHandler | null = null;
  private readonly ownedRooms = new Set<string>();

  constructor() {
    const port = process.env.PORT || '3001';
    this.selfId = process.env.INSTANCE_ID?.trim() || `node-${port}-${crypto.randomBytes(3).toString('hex')}`;
    this.redisUrl = process.env.REDIS_URL?.trim() || null;
  }

  public isEnabled(): boolean {
    return Boolean(this.redisUrl);
  }

  public isReady(): boolean {
    return Boolean(this.redisUrl && this.pubReady && this.subReady);
  }

  public onMessage(handler: ClusterMessageHandler): void {
    this.messageHandler = handler;
  }

  public async start(): Promise<void> {
    if (!this.redisUrl) {
      console.log('[Cluster] REDIS_URL not set — running in single-instance local mode');
      return;
    }

    if (this.pub) return;

    const pub = new Redis(this.redisUrl, {
      maxRetriesPerRequest: 2,
      enableReadyCheck: true,
    });
    const sub = pub.duplicate();
    this.pub = pub;
    this.sub = sub;

    pub.on('ready', () => {
      this.pubReady = true;
      void this.refreshHeartbeat();
    });
    pub.on('close', () => {
      this.pubReady = false;
    });
    pub.on('error', (err) => {
      console.error('[Redis pub error]', err?.message || err);
    });

    sub.on('ready', () => {
      this.subReady = true;
    });
    sub.on('close', () => {
      this.subReady = false;
    });
    sub.on('error', (err) => {
      console.error('[Redis sub error]', err?.message || err);
    });

    sub.on('message', (_channel, raw) => {
      try {
        const envelope = JSON.parse(raw) as ClusterEnvelope;
        if (!envelope || typeof envelope.kind !== 'string') return;
        this.messageHandler?.(envelope);
      } catch (err) {
        console.error('[Cluster] Failed to parse Pub/Sub message:', err);
      }
    });

    try {
      await sub.subscribe(inboxChannel(this.selfId));
      await this.refreshHeartbeat();
    } catch (err) {
      console.error('[Cluster] Initial Redis setup failed (will retry in background):', err);
    }

    this.heartbeatTimer = setInterval(() => {
      void this.refreshHeartbeat();
    }, NODE_HEARTBEAT_INTERVAL_MS);
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();

    console.log(`[Cluster] Redis coordination active (${this.selfId})`);
  }

  private async refreshHeartbeat(): Promise<void> {
    if (!this.pub || !this.pubReady) return;
    try {
      const pipeline = this.pub.pipeline();
      pipeline.set(nodeKey(this.selfId), '1', 'PX', NODE_HEARTBEAT_TTL_MS);
      for (const roomId of this.ownedRooms) {
        pipeline.set(roomKey(roomId), this.selfId, 'PX', DEFAULT_ROOM_REGISTRY_TTL_MS);
      }
      await pipeline.exec();
    } catch (err) {
      console.error('[Cluster] Heartbeat refresh failed:', err);
    }
  }

  public async claimRoom(roomId: string, ttlMs: number = DEFAULT_ROOM_REGISTRY_TTL_MS): Promise<boolean> {
    const normalized = roomId.toUpperCase();
    this.ownedRooms.add(normalized);
    if (!this.pub || !this.pubReady) return true;
    try {
      const res = await this.pub.set(roomKey(normalized), this.selfId, 'PX', ttlMs, 'NX');
      if (res !== 'OK') {
        this.ownedRooms.delete(normalized);
        return false;
      }
      return true;
    } catch (err) {
      console.error('[Cluster] claimRoom failed:', err);
      return true;
    }
  }

  public refreshRoom(roomId: string, ttlMs: number = DEFAULT_ROOM_REGISTRY_TTL_MS): void {
    const normalized = roomId.toUpperCase();
    this.ownedRooms.add(normalized);
    if (!this.pub || !this.pubReady) return;
    this.pub.set(roomKey(normalized), this.selfId, 'PX', ttlMs).catch((err) => {
      console.error('[Cluster] refreshRoom failed:', err);
    });
  }

  public releaseRoom(roomId: string): void {
    const normalized = roomId.toUpperCase();
    this.ownedRooms.delete(normalized);
    if (!this.pub || !this.pubReady) return;
    this.pub.eval(RELEASE_ROOM_LUA, 1, roomKey(normalized), this.selfId).catch((err) => {
      console.error('[Cluster] releaseRoom failed:', err);
    });
  }

  public async getRoomOwner(roomId: string): Promise<string | null> {
    if (!this.pub || !this.pubReady) return null;
    const normalized = roomId.toUpperCase();
    try {
      const ownerId = await this.pub.get(roomKey(normalized));
      if (!ownerId) return null;
      if (ownerId === this.selfId) return ownerId;

      const alive = await this.pub.exists(nodeKey(ownerId));
      if (!alive) {
        // Owner crashed without graceful cleanup — prune stale key
        await this.pub.eval(RELEASE_ROOM_LUA, 1, roomKey(normalized), ownerId);
        return null;
      }
      return ownerId;
    } catch (err) {
      console.error('[Cluster] getRoomOwner failed:', err);
      return null;
    }
  }

  public async isNodeAlive(nodeId: string): Promise<boolean> {
    if (!this.pub || !this.pubReady) return false;
    if (nodeId === this.selfId) return true;
    try {
      return (await this.pub.exists(nodeKey(nodeId))) === 1;
    } catch {
      return true; // Avoid prematurely dropping players on transient Redis blips
    }
  }

  public publishToNode(targetNodeId: string, envelope: ClusterEnvelope): void {
    if (!this.pub || !this.pubReady) return;
    this.pub.publish(inboxChannel(targetNodeId), JSON.stringify(envelope)).catch((err) => {
      console.error(`[Cluster] Publish to ${targetNodeId} (${envelope.kind}) failed:`, err);
    });
  }

  public createRemoteSocket(
    remoteNodeId: string,
    connId: string,
    onClosed?: (connId: string) => void
  ): RemoteRoomSocket {
    return new RemoteRoomSocket(
      remoteNodeId,
      connId,
      (targetNodeId, envelope) => {
        this.publishToNode(targetNodeId, envelope);
      },
      onClosed
    );
  }

  public createAttemptStore(): AttemptStore {
    return {
      isActive: () => this.isReady(),
      markPending: async (attemptId: string, ttlMs: number) => {
        if (!this.pub) return;
        await this.pub.set(attemptKey(attemptId), '1', 'PX', ttlMs);
      },
      claimPending: async (attemptId: string) => {
        if (!this.pub) return false;
        const val = await this.pub.getdel(attemptKey(attemptId));
        return val === '1';
      },
      markTimedOut: async (attemptId: string, ttlMs: number) => {
        if (!this.pub) return;
        await this.pub.set(timedOutKey(attemptId), '1', 'PX', ttlMs);
      },
      consumeTimedOut: async (attemptId: string) => {
        if (!this.pub) return false;
        const val = await this.pub.getdel(timedOutKey(attemptId));
        return val === '1';
      },
    };
  }

  public async shutdown(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    if (this.pub && this.pubReady) {
      try {
        const pipeline = this.pub.pipeline();
        for (const roomId of this.ownedRooms) {
          pipeline.eval(RELEASE_ROOM_LUA, 1, roomKey(roomId), this.selfId);
        }
        pipeline.del(nodeKey(this.selfId));
        await pipeline.exec();
      } catch {
        // Best-effort cleanup on shutdown
      }
    }

    this.ownedRooms.clear();
    this.pubReady = false;
    this.subReady = false;

    await Promise.allSettled([
      this.sub?.quit(),
      this.pub?.quit(),
    ]);
    this.sub = null;
    this.pub = null;
  }
}

export const redisCluster = new RedisClusterCoordinator();
