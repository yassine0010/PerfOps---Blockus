import crypto from 'crypto';
import { GameRoom } from "./gameRoom.js";
import { redisCluster } from "./redisCluster.js";
const FINISHED_ROOM_TTL_MS = 10 * 60 * 1000; // 10 minutes
const IDLE_WAITING_TTL_MS = 30 * 60 * 1000; // 30 minutes
const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export class RoomManager {
    rooms = new Map();
    playerSessions = new Map();
    cleanupTimer;
    registry;
    constructor(registry = redisCluster) {
        this.registry = registry;
        // Periodic room and session cleanup check every 60 seconds
        this.cleanupTimer = setInterval(() => this.cleanupInactiveRooms(), 60000);
        if (this.cleanupTimer.unref)
            this.cleanupTimer.unref();
    }
    createRoom() {
        let roomId = this.generateRoomCode();
        while (this.rooms.has(roomId)) {
            roomId = this.generateRoomCode();
        }
        const room = this.registerLocalRoom(roomId);
        this.registry.refreshRoom(roomId);
        return room;
    }
    async createRoomAsync() {
        for (let attempt = 0; attempt < 10; attempt++) {
            const roomId = this.generateRoomCode();
            if (this.rooms.has(roomId))
                continue;
            const claimed = await this.registry.claimRoom(roomId);
            if (claimed) {
                return this.registerLocalRoom(roomId);
            }
        }
        throw new Error('Unable to allocate a unique room code');
    }
    registerLocalRoom(roomId) {
        const room = new GameRoom(roomId);
        room.onPlayerRemoved = (id, playerId) => this.removePlayerSessions(id, playerId);
        room.onRoomAbandoned = (id) => this.removeRoom(id);
        this.rooms.set(roomId, room);
        console.log(`[RoomManager] Room created: ${roomId}`);
        return room;
    }
    getRoom(roomId) {
        if (typeof roomId !== 'string')
            return undefined;
        return this.rooms.get(roomId.toUpperCase());
    }
    registerSession(token, roomId, playerId) {
        this.playerSessions.set(token, { roomId, playerId, createdAt: Date.now() });
    }
    getSession(token) {
        if (typeof token !== 'string' || !token)
            return undefined;
        const session = this.playerSessions.get(token);
        if (!session)
            return undefined;
        if (Date.now() - session.createdAt > SESSION_TTL_MS || !this.rooms.has(session.roomId)) {
            this.playerSessions.delete(token);
            return undefined;
        }
        return { roomId: session.roomId, playerId: session.playerId };
    }
    removePlayerSessions(roomId, playerId) {
        for (const [token, session] of this.playerSessions.entries()) {
            if (session.roomId === roomId && session.playerId === playerId) {
                this.playerSessions.delete(token);
            }
        }
    }
    removeRoom(roomId) {
        const room = this.rooms.get(roomId);
        if (room) {
            room.destroy();
            this.rooms.delete(roomId);
            this.registry.releaseRoom(roomId);
        }
        for (const [token, session] of this.playerSessions.entries()) {
            if (session.roomId === roomId) {
                this.playerSessions.delete(token);
            }
        }
        console.log(`[RoomManager] Room removed: ${roomId}`);
    }
    shutdown() {
        clearInterval(this.cleanupTimer);
        for (const roomId of Array.from(this.rooms.keys())) {
            this.removeRoom(roomId);
        }
        this.playerSessions.clear();
    }
    getRoomStatusCounts() {
        const counts = { WAITING: 0, IN_PROGRESS: 0, FINISHED: 0 };
        for (const room of this.rooms.values()) {
            if (room.status in counts) {
                counts[room.status]++;
            }
        }
        return counts;
    }
    cleanupInactiveRooms() {
        const now = Date.now();
        for (const [roomId, room] of Array.from(this.rooms.entries())) {
            const players = Array.from(room.players.values());
            const hasAnyHuman = players.some(p => !p.isBot);
            const hasActiveHuman = players.some(p => !p.isBot && !p.forfeited);
            const hasConnectedHuman = players.some(p => !p.isBot && p.isConnected);
            if (players.length === 0 || !hasAnyHuman) {
                this.removeRoom(roomId);
            }
            else if (room.status === 'IN_PROGRESS' && !hasActiveHuman) {
                this.removeRoom(roomId);
            }
            else if (room.status === 'FINISHED' &&
                (!hasConnectedHuman || now - (room.finishedAt ?? room.lastActivityAt) > FINISHED_ROOM_TTL_MS)) {
                this.removeRoom(roomId);
            }
            else if (room.status === 'WAITING' && now - room.lastActivityAt > IDLE_WAITING_TTL_MS) {
                this.removeRoom(roomId);
            }
        }
        for (const [token, session] of this.playerSessions.entries()) {
            if (now - session.createdAt > SESSION_TTL_MS || !this.rooms.has(session.roomId)) {
                this.playerSessions.delete(token);
            }
        }
    }
    generateRoomCode() {
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        let code = '';
        for (let i = 0; i < 6; i++) {
            code += chars.charAt(crypto.randomInt(chars.length));
        }
        return code;
    }
}
