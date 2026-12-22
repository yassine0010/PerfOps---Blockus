// ─── Redis Cluster Coordinator (Room Registry & Cross-Node Pub/Sub Relay) ───
// Optional horizontal-scaling layer controlled by REDIS_URL (e.g. redis://127.0.0.1:6379).
// When REDIS_URL is unset, operates cleanly as a single-node no-op so local dev needs no Redis.
import crypto from 'crypto';
import { Redis } from 'ioredis';
import { RemoteRoomSocket } from "./remoteRoomSocket.js";
export { RemoteRoomSocket };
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
function inboxChannel(nodeId) {
    return `blokus:node:${nodeId}:inbox`;
}
function nodeKey(nodeId) {
    return `blokus:node:${nodeId}`;
}
function roomKey(roomId) {
    return `blokus:room:${roomId.toUpperCase()}`;
}
function attemptKey(attemptId) {
    return `blokus:sli1:attempt:${attemptId}`;
}
function timedOutKey(attemptId) {
    return `blokus:sli1:timedout:${attemptId}`;
}
export class RedisClusterCoordinator {
    selfId;
    redisUrl;
    pub = null;
    sub = null;
    pubReady = false;
    subReady = false;
    heartbeatTimer = null;
    messageHandler = null;
    ownedRooms = new Set();
    constructor() {
        const port = process.env.PORT || '3001';
        this.selfId = process.env.INSTANCE_ID?.trim() || `node-${port}-${crypto.randomBytes(3).toString('hex')}`;
        this.redisUrl = process.env.REDIS_URL?.trim() || null;
    }
    isEnabled() {
        return Boolean(this.redisUrl);
    }
    isReady() {
        return Boolean(this.redisUrl && this.pubReady && this.subReady);
    }
    onMessage(handler) {
        this.messageHandler = handler;
    }
    async start() {
        if (!this.redisUrl) {
            console.log('[Cluster] REDIS_URL not set — running in single-instance local mode');
            return;
        }
        if (this.pub)
            return;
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
                const envelope = JSON.parse(raw);
                if (!envelope || typeof envelope.kind !== 'string')
                    return;
                this.messageHandler?.(envelope);
            }
            catch (err) {
                console.error('[Cluster] Failed to parse Pub/Sub message:', err);
            }
        });
        try {
            await sub.subscribe(inboxChannel(this.selfId));
            await this.refreshHeartbeat();
        }
        catch (err) {
            console.error('[Cluster] Initial Redis setup failed (will retry in background):', err);
        }
        this.heartbeatTimer = setInterval(() => {
            void this.refreshHeartbeat();
        }, NODE_HEARTBEAT_INTERVAL_MS);
        if (this.heartbeatTimer.unref)
            this.heartbeatTimer.unref();
        console.log(`[Cluster] Redis coordination active (${this.selfId})`);
    }
    async refreshHeartbeat() {
        if (!this.pub || !this.pubReady)
            return;
        try {
            const pipeline = this.pub.pipeline();
            pipeline.set(nodeKey(this.selfId), '1', 'PX', NODE_HEARTBEAT_TTL_MS);
            for (const roomId of this.ownedRooms) {
                pipeline.set(roomKey(roomId), this.selfId, 'PX', DEFAULT_ROOM_REGISTRY_TTL_MS);
            }
            await pipeline.exec();
        }
        catch (err) {
            console.error('[Cluster] Heartbeat refresh failed:', err);
        }
    }
    async claimRoom(roomId, ttlMs = DEFAULT_ROOM_REGISTRY_TTL_MS) {
        const normalized = roomId.toUpperCase();
        this.ownedRooms.add(normalized);
        if (!this.pub || !this.pubReady)
            return true;
        try {
            const res = await this.pub.set(roomKey(normalized), this.selfId, 'PX', ttlMs, 'NX');
            if (res !== 'OK') {
                this.ownedRooms.delete(normalized);
                return false;
            }
            return true;
        }
        catch (err) {
            console.error('[Cluster] claimRoom failed:', err);
            return true;
        }
    }
    refreshRoom(roomId, ttlMs = DEFAULT_ROOM_REGISTRY_TTL_MS) {
        const normalized = roomId.toUpperCase();
        this.ownedRooms.add(normalized);
        if (!this.pub || !this.pubReady)
            return;
        this.pub.set(roomKey(normalized), this.selfId, 'PX', ttlMs).catch((err) => {
            console.error('[Cluster] refreshRoom failed:', err);
        });
    }
    releaseRoom(roomId) {
        const normalized = roomId.toUpperCase();
        this.ownedRooms.delete(normalized);
        if (!this.pub || !this.pubReady)
            return;
        this.pub.eval(RELEASE_ROOM_LUA, 1, roomKey(normalized), this.selfId).catch((err) => {
            console.error('[Cluster] releaseRoom failed:', err);
        });
    }
    async getRoomOwner(roomId) {
        if (!this.pub || !this.pubReady)
            return null;
        const normalized = roomId.toUpperCase();
        try {
            const ownerId = await this.pub.get(roomKey(normalized));
            if (!ownerId)
                return null;
            if (ownerId === this.selfId)
                return ownerId;
            const alive = await this.pub.exists(nodeKey(ownerId));
            if (!alive) {
                // Owner crashed without graceful cleanup — prune stale key
                await this.pub.eval(RELEASE_ROOM_LUA, 1, roomKey(normalized), ownerId);
                return null;
            }
            return ownerId;
        }
        catch (err) {
            console.error('[Cluster] getRoomOwner failed:', err);
            return null;
        }
    }
    async isNodeAlive(nodeId) {
        if (!this.pub || !this.pubReady)
            return false;
        if (nodeId === this.selfId)
            return true;
        try {
            return (await this.pub.exists(nodeKey(nodeId))) === 1;
        }
        catch {
            return true; // Avoid prematurely dropping players on transient Redis blips
        }
    }
    publishToNode(targetNodeId, envelope) {
        if (!this.pub || !this.pubReady)
            return;
        this.pub.publish(inboxChannel(targetNodeId), JSON.stringify(envelope)).catch((err) => {
            console.error(`[Cluster] Publish to ${targetNodeId} (${envelope.kind}) failed:`, err);
        });
    }
    createRemoteSocket(remoteNodeId, connId, onClosed) {
        return new RemoteRoomSocket(remoteNodeId, connId, (targetNodeId, envelope) => {
            this.publishToNode(targetNodeId, envelope);
        }, onClosed);
    }
    createAttemptStore() {
        return {
            isActive: () => this.isReady(),
            markPending: async (attemptId, ttlMs) => {
                if (!this.pub)
                    return;
                await this.pub.set(attemptKey(attemptId), '1', 'PX', ttlMs);
            },
            claimPending: async (attemptId) => {
                if (!this.pub)
                    return false;
                const val = await this.pub.getdel(attemptKey(attemptId));
                return val === '1';
            },
            markTimedOut: async (attemptId, ttlMs) => {
                if (!this.pub)
                    return;
                await this.pub.set(timedOutKey(attemptId), '1', 'PX', ttlMs);
            },
            consumeTimedOut: async (attemptId) => {
                if (!this.pub)
                    return false;
                const val = await this.pub.getdel(timedOutKey(attemptId));
                return val === '1';
            },
        };
    }
    async shutdown() {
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
            }
            catch {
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
