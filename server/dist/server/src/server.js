import crypto from 'crypto';
import fs from 'fs';
import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocket, WebSocketServer } from 'ws';
import { PLAYER_COLORS, sanitizeDisplayText } from "../../shared/board.js";
import { RoomManager } from "./roomManager.js";
import { createUserStore, getDefaultUserStore } from "./userStore.js";
import { sliMetrics } from "./sliMetrics.js";
import { customMetrics } from "./customMetrics.js";
import { cpuProfiler } from "./profiler.js";
import { SliAttemptTracker } from "./sliAttemptTracker.js";
import { redisCluster } from "./redisCluster.js";
function createRateState() {
    return {
        msgCount: 0,
        windowStart: Date.now(),
        violations: 0,
        throttledInWindow: false,
        actionTimestamps: new Map(),
        turnActionState: new Map(),
    };
}
const WS_GLOBAL_LIMIT = 20; // max messages per second per connection
const WS_MAX_VIOLATIONS = 3; // terminate after this many consecutive violations
// Per-action minimum intervals (ms)
const ACTION_COOLDOWNS = {
    PLACE_PIECE: 500, // no human places faster than 500ms on the same turn
    PASS_TURN: 1000,
    CREATE_ROOM: 5000,
    JOIN_ROOM: 2000,
    START_GAME: 3000,
    RETURN_TO_LOBBY: 2000,
    ADD_BOT: 1000,
    REMOVE_BOT: 1000,
};
function checkWsRate(state) {
    const now = Date.now();
    const elapsed = now - state.windowStart;
    if (elapsed > 1000) {
        if (state.msgCount <= WS_GLOBAL_LIMIT || elapsed > 2000) {
            state.violations = 0;
        }
        state.msgCount = 1;
        state.windowStart = now;
        state.throttledInWindow = false;
    }
    else {
        state.msgCount++;
    }
    if (state.msgCount > WS_GLOBAL_LIMIT) {
        if (!state.throttledInWindow) {
            state.violations++;
            state.throttledInWindow = true;
            if (state.violations >= WS_MAX_VIOLATIONS)
                return 'terminate';
            return 'throttled';
        }
        return state.violations >= WS_MAX_VIOLATIONS ? 'terminate' : 'throttled_silent';
    }
    return 'ok';
}
function isActionOnCooldown(state, action) {
    const cooldown = ACTION_COOLDOWNS[action];
    if (!cooldown)
        return false;
    const now = Date.now();
    const last = state.actionTimestamps.get(action) || 0;
    return now - last < cooldown;
}
function recordActionCooldown(state, action) {
    if (!ACTION_COOLDOWNS[action])
        return;
    state.actionTimestamps.set(action, Date.now());
}
function isTurnActionOnCooldown(state, action, turnKey) {
    const cooldown = ACTION_COOLDOWNS[action];
    if (!cooldown)
        return false;
    const prev = state.turnActionState.get(action);
    if (!prev || prev.turnKey !== turnKey)
        return false;
    return Date.now() - prev.timestamp < cooldown;
}
function recordTurnActionCooldown(state, action, turnKey) {
    if (!ACTION_COOLDOWNS[action])
        return;
    state.turnActionState.set(action, { turnKey, timestamp: Date.now() });
}
function isLoopbackAddress(addr) {
    if (!addr)
        return false;
    return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}
function hasProxyForwardingHeaders(req) {
    return Boolean(req.headers['x-forwarded-for'] ||
        req.headers['forwarded'] ||
        req.headers['x-real-ip']);
}
function requireProfilerAccess(req, res, next) {
    const configuredToken = process.env.PROFILER_TOKEN;
    if (configuredToken) {
        const authHeader = req.headers.authorization || '';
        if (authHeader === `Bearer ${configuredToken}`) {
            return next();
        }
        return res.status(403).json({ error: 'Forbidden: invalid profiler token' });
    }
    if (process.env.NODE_ENV !== 'production' &&
        isLoopbackAddress(req.socket.remoteAddress) &&
        !hasProxyForwardingHeaders(req)) {
        return next();
    }
    return res.status(403).json({ error: 'Forbidden: profiler endpoints are restricted to localhost' });
}
function parseMetricBody(req) {
    if (typeof req.body === 'object' && req.body !== null)
        return req.body;
    if (typeof req.body === 'string') {
        try {
            return JSON.parse(req.body);
        }
        catch {
            return {};
        }
    }
    return {};
}
export function createBlokusServer(options) {
    const app = express();
    const server = http.createServer(app);
    // ─── Anti-Slowloris & Connection Timeouts ─────────────────────
    // Mitigates Slowloris attacks where malicious clients trickle HTTP headers slowly.
    server.headersTimeout = 6000; // Max 6s to receive complete HTTP headers (Node default: 60s)
    server.requestTimeout = 15000; // Max 15s for total HTTP request lifecycle (Node default: 300s)
    server.keepAliveTimeout = 5000; // 5s idle keep-alive interval between requests
    // Handle premature client disconnects and header timeouts cleanly
    server.on('clientError', (err, socket) => {
        if (err.code === 'ECONNRESET' || !socket.writable) {
            return;
        }
        if (err.code === 'ERR_HTTP_REQUEST_TIMEOUT') {
            socket.end('HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n');
            return;
        }
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    });
    const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 }); // 4 KB max per WS message
    const cluster = options?.cluster ?? redisCluster;
    const ownsStore = !options?.userStore && Boolean(options?.dbPath);
    const store = options?.userStore ?? (options?.dbPath ? createUserStore(options.dbPath) : getDefaultUserStore());
    const roomManager = new RoomManager(cluster);
    const attemptTracker = new SliAttemptTracker({
        timeoutMs: options?.attemptTimeoutMs,
        store: cluster.createAttemptStore(),
    });
    const MAX_JOIN_BATCH = 50;
    app.use(express.json({ limit: '10kb' })); // Reject oversized HTTP bodies
    app.use(express.text({ type: ['text/plain', 'text/*'], limit: '10kb' }));
    // CORS — allow cross-origin from the Vite dev server (and LAN IPs)
    app.use((req, res, next) => {
        res.header('Access-Control-Allow-Origin', '*');
        res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        res.header('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
        if (req.method === 'OPTIONS')
            return res.sendStatus(204);
        next();
    });
    // ─── HTTP API ROUTES (Phase 2: §9.2) ────────────────────────
    app.get('/health', (req, res) => {
        res.json({
            status: 'ok',
            timestamp: Date.now()
        });
    });
    // ─── On-Demand V8 CPU Profiler Endpoints (for Load Testing) ───
    app.post('/api/debug/profile/start', requireProfilerAccess, async (req, res) => {
        try {
            const result = await cpuProfiler.start();
            res.json(result);
        }
        catch (err) {
            console.error('[Profiler] Failed to start:', err);
            res.status(500).json({ error: err?.message || 'Failed to start profiler' });
        }
    });
    app.post('/api/debug/profile/stop', requireProfilerAccess, async (req, res) => {
        try {
            const rawFilename = req.body?.filename;
            if (rawFilename !== undefined && typeof rawFilename !== 'string') {
                return res.status(400).json({ error: 'Invalid filename' });
            }
            const result = await cpuProfiler.stop(rawFilename || 'load-test.cpuprofile');
            res.json(result);
        }
        catch (err) {
            console.error('[Profiler] Failed to stop:', err);
            const status = err?.message?.includes('Invalid') ? 400 : 500;
            res.status(status).json({ error: err?.message || 'Failed to stop profiler' });
        }
    });
    app.get('/api/debug/profile/status', requireProfilerAccess, (req, res) => {
        res.json(cpuProfiler.getStatus());
    });
    // POST /api/register
    app.post('/api/register', async (req, res) => {
        try {
            const { username, password, displayName } = req.body || {};
            if (typeof username !== 'string' ||
                typeof password !== 'string' ||
                !username ||
                !password ||
                (displayName !== undefined && typeof displayName !== 'string')) {
                return res.status(400).json({ success: false, error: 'Valid username and password strings are required' });
            }
            const result = await store.register(username, password, displayName);
            if (!result.success) {
                return res.status(result.statusCode || 400).json({ success: false, error: result.error });
            }
            res.json({ success: true, token: result.token, user: result.user });
        }
        catch (err) {
            console.error('[API] Register error:', err);
            res.status(500).json({ success: false, error: 'Internal server error' });
        }
    });
    // POST /api/login
    app.post('/api/login', async (req, res) => {
        try {
            const { username, password } = req.body || {};
            if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
                return res.status(400).json({ success: false, error: 'Valid username and password strings are required' });
            }
            const result = await store.login(username, password);
            if (!result.success) {
                return res.status(result.statusCode || 401).json({ success: false, error: result.error });
            }
            res.json({ success: true, token: result.token, user: result.user });
        }
        catch (err) {
            console.error('[API] Login error:', err);
            res.status(500).json({ success: false, error: 'Internal server error' });
        }
    });
    // POST /api/logout
    app.post('/api/logout', (req, res) => {
        const token = (req.headers.authorization || '').replace('Bearer ', '');
        if (token)
            store.logout(token);
        res.json({ success: true });
    });
    // GET /api/me — current authenticated user
    app.get('/api/me', (req, res) => {
        const token = (req.headers.authorization || '').replace('Bearer ', '');
        const user = store.getUserByToken(token);
        if (!user)
            return res.status(401).json({ error: 'Not authenticated' });
        res.json({ user });
    });
    // GET /api/profile/:id
    app.get('/api/profile/:id', (req, res) => {
        const profile = store.getProfile(req.params.id);
        if (!profile)
            return res.status(404).json({ error: 'User not found' });
        res.json(profile);
    });
    // GET /api/leaderboard
    app.get('/api/leaderboard', (req, res) => {
        const players = store.getLeaderboard(25);
        res.json({ players });
    });
    // POST /api/metrics/attempt-start
    app.post('/api/metrics/attempt-start', async (req, res) => {
        try {
            const body = parseMetricBody(req);
            const { attemptId, action } = body;
            if (!attemptId || typeof attemptId !== 'string') {
                return res.status(400).json({ error: 'Missing or invalid attemptId' });
            }
            await attemptTracker.startAttempt(attemptId, String(action || 'unknown'));
            res.sendStatus(204);
        }
        catch (err) {
            console.error('[SLI-1] Error starting attempt:', err);
            res.sendStatus(500);
        }
    });
    // POST /api/metrics/attempt-finish
    app.post('/api/metrics/attempt-finish', async (req, res) => {
        try {
            const body = parseMetricBody(req);
            const { attemptId, outcome } = body;
            if (!attemptId || typeof attemptId !== 'string') {
                return res.status(400).json({ error: 'Missing or invalid attemptId' });
            }
            if (outcome !== 'success' && outcome !== 'failure' && outcome !== 'excluded') {
                return res.status(400).json({ error: 'Invalid outcome' });
            }
            await attemptTracker.finishAttempt(attemptId, outcome);
            res.sendStatus(204);
        }
        catch (err) {
            console.error('[SLI-1] Error finishing attempt:', err);
            res.sendStatus(500);
        }
    });
    // POST /api/metrics/join-duration
    app.post('/api/metrics/join-duration', (req, res) => {
        const body = parseMetricBody(req);
        const durationMs = Number(body.durationMs);
        if (!isFinite(durationMs) || durationMs < 0 || durationMs > 60000) {
            return res.status(400).json({ error: 'Invalid durationMs' });
        }
        sliMetrics.recordJoinDuration(durationMs);
        res.sendStatus(204);
    });
    // POST /api/metrics/move-duration
    app.post('/api/metrics/move-duration', (req, res) => {
        const body = parseMetricBody(req);
        const durationMs = Number(body.durationMs);
        if (!isFinite(durationMs) || durationMs < 0 || durationMs > 60000) {
            return res.status(400).json({ error: 'Invalid durationMs' });
        }
        sliMetrics.recordMoveDuration(durationMs);
        res.sendStatus(204);
    });
    // POST /api/metrics/page-duration
    app.post('/api/metrics/page-duration', (req, res) => {
        const body = parseMetricBody(req);
        const durationMs = Number(body.durationMs);
        if (!isFinite(durationMs) || durationMs < 0 || durationMs > 60000) {
            return res.status(400).json({ error: 'Invalid durationMs' });
        }
        sliMetrics.recordPageDuration(durationMs);
        res.sendStatus(204);
    });
    // POST /api/metrics/join
    app.post('/api/metrics/join', (req, res) => {
        const outcomes = req.body?.outcomes;
        if (!Array.isArray(outcomes) || outcomes.length === 0 || outcomes.length > MAX_JOIN_BATCH) {
            return res.status(400).json({ error: 'Invalid outcomes' });
        }
        for (const outcome of outcomes) {
            if (outcome !== 'success' && outcome !== 'failure') {
                return res.status(400).json({ error: 'Invalid outcome' });
            }
        }
        attemptTracker.recordBatchOutcomes(outcomes);
        res.sendStatus(204);
    });
    // POST /api/metrics/client-events
    app.post('/api/metrics/client-events', (req, res) => {
        const body = parseMetricBody(req);
        if (Array.isArray(body?.events)) {
            for (const ev of body.events) {
                customMetrics.recordClientEvent(ev);
            }
        }
        else if (body && body.type) {
            customMetrics.recordClientEvent(body);
        }
        res.sendStatus(204);
    });
    // GET /metrics (Prometheus text format)
    app.get('/metrics', async (req, res) => {
        try {
            customMetrics.setActiveRooms(roomManager.getRoomStatusCounts());
            let totalBuffered = 0;
            wss.clients.forEach((c) => {
                totalBuffered += c.bufferedAmount || 0;
            });
            customMetrics.setWsBufferedAmount(totalBuffered);
            const customText = await customMetrics.toPrometheusText();
            const { attempts, success } = attemptTracker.counters;
            const sliText = [
                '# HELP blokus_app_actions_total Key user actions across the app (Host/Join, login, menus).',
                '# TYPE blokus_app_actions_total counter',
                `blokus_app_actions_total ${attempts}`,
                '# HELP blokus_app_actions_success_total Successful key user actions.',
                '# TYPE blokus_app_actions_success_total counter',
                `blokus_app_actions_success_total ${success}`,
                '# HELP blokus_join_attempts_total Alias for compatibility with join queries.',
                '# TYPE blokus_join_attempts_total counter',
                `blokus_join_attempts_total ${attempts}`,
                '# HELP blokus_join_success_total Alias for compatibility with join queries.',
                '# TYPE blokus_join_success_total counter',
                `blokus_join_success_total ${success}`,
                '',
                sliMetrics.toPrometheusText(),
                '',
                customText,
                ''
            ].join('\n');
            res.type('text/plain; version=0.0.4').send(sliText);
        }
        catch (err) {
            console.error('[Metrics] Error generating metrics:', err);
            res.status(500).send('# Error collecting metrics\n');
        }
    });
    // Handle malformed JSON request bodies without exposing stack traces
    app.use((err, _req, res, next) => {
        if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
            return res.status(400).json({ error: 'Invalid JSON request body' });
        }
        next(err);
    });
    const localSockets = new Map();
    const remoteRateStates = new Map();
    const pendingRemoteJoins = new Map();
    const REMOTE_JOIN_TIMEOUT_MS = 5000;
    function processJoinRoomOnOwner(room, msg, socket, rateState, joinUserId) {
        if (!room.onGameEnd) {
            room.onGameEnd = (roomId, results) => {
                store.recordGame(roomId, results);
            };
        }
        // Check authenticated session token when reconnecting to an existing player slot
        if (typeof msg.existingPlayerId === 'string' && msg.existingPlayerId) {
            if (!room.players.has(msg.existingPlayerId)) {
                return {
                    ok: false,
                    errorMessage: { type: 'ERROR', message: 'Session expired. Room slot no longer exists.', code: 'ROOM_NOT_FOUND' },
                };
            }
            const session = typeof msg.playerToken === 'string' ? roomManager.getSession(msg.playerToken) : undefined;
            if (!session || session.roomId !== room.roomId || session.playerId !== msg.existingPlayerId) {
                return {
                    ok: false,
                    errorMessage: { type: 'ERROR', message: 'Invalid reconnect token.', code: 'ROOM_NOT_FOUND' },
                };
            }
            if (isActionOnCooldown(rateState, 'JOIN_ROOM')) {
                return {
                    ok: false,
                    errorMessage: { type: 'ERROR', message: 'Action too fast — please wait' },
                };
            }
            const reconnected = room.reconnectPlayer(msg.existingPlayerId, socket);
            if (!reconnected) {
                return {
                    ok: false,
                    errorMessage: { type: 'ERROR', message: 'Cannot rejoin after forfeiting this match.', code: 'ROOM_NOT_FOUND' },
                };
            }
            recordActionCooldown(rateState, 'JOIN_ROOM');
            return {
                ok: true,
                isReconnect: true,
                playerId: msg.existingPlayerId,
                playerToken: msg.playerToken,
                stateMessage: {
                    type: 'ROOM_JOINED',
                    roomId: room.roomId,
                    playerId: msg.existingPlayerId,
                    playerToken: msg.playerToken,
                    state: room.getRoomState(),
                },
            };
        }
        if (room.status !== 'WAITING') {
            return {
                ok: false,
                errorMessage: { type: 'ERROR', message: 'Game has already started.' },
            };
        }
        if (room.getPlayerCount() >= 4) {
            return {
                ok: false,
                errorMessage: { type: 'ERROR', message: 'Room is already full (max 4 players).' },
            };
        }
        if (joinUserId && Array.from(room.players.values()).some(p => p.userId === joinUserId)) {
            return {
                ok: false,
                errorMessage: { type: 'ERROR', message: 'You are already in this room.' },
            };
        }
        if (isActionOnCooldown(rateState, 'JOIN_ROOM')) {
            return {
                ok: false,
                errorMessage: { type: 'ERROR', message: 'Action too fast — please wait' },
            };
        }
        const safeJoinName = typeof msg.playerName === 'string' ? msg.playerName : 'Player';
        const safeJoinSeed = typeof msg.avatarSeed === 'string' ? msg.avatarSeed : undefined;
        const player = room.addPlayer(safeJoinName, false, safeJoinSeed, socket, joinUserId);
        const token = `tok_${crypto.randomBytes(16).toString('hex')}`;
        roomManager.registerSession(token, room.roomId, player.id);
        recordActionCooldown(rateState, 'JOIN_ROOM');
        return {
            ok: true,
            isReconnect: false,
            playerId: player.id,
            playerToken: token,
            stateMessage: {
                type: 'ROOM_JOINED',
                roomId: room.roomId,
                playerId: player.id,
                playerToken: token,
                state: room.getRoomState(),
            },
        };
    }
    function dispatchRoomAction(room, playerId, msg, rateState, sendReply) {
        switch (msg.type) {
            case 'TOGGLE_READY': {
                room.setPlayerReady(playerId);
                break;
            }
            case 'CHANGE_COLOR': {
                if (!PLAYER_COLORS.includes(msg.requestedColor)) {
                    sendReply({ type: 'ERROR', message: 'Invalid color selection.' });
                    return;
                }
                const success = room.changePlayerColor(playerId, msg.requestedColor);
                if (!success) {
                    sendReply({ type: 'ERROR', message: `Color ${msg.requestedColor} is already chosen.` });
                }
                break;
            }
            case 'ADD_BOT': {
                if (room.hostId === playerId && room.status === 'WAITING') {
                    if (isActionOnCooldown(rateState, 'ADD_BOT')) {
                        sendReply({ type: 'ERROR', message: 'Action too fast — please wait' });
                        return;
                    }
                    const added = room.addBot(typeof msg.botName === 'string' ? msg.botName : undefined);
                    if (added) {
                        recordActionCooldown(rateState, 'ADD_BOT');
                    }
                }
                break;
            }
            case 'REMOVE_BOT': {
                if (room.hostId === playerId && room.status === 'WAITING' && typeof msg.botId === 'string') {
                    if (isActionOnCooldown(rateState, 'REMOVE_BOT')) {
                        sendReply({ type: 'ERROR', message: 'Action too fast — please wait' });
                        return;
                    }
                    if (room.removeBot(msg.botId)) {
                        recordActionCooldown(rateState, 'REMOVE_BOT');
                    }
                }
                break;
            }
            case 'KICK_PLAYER': {
                if (typeof msg.playerId !== 'string' || !msg.playerId) {
                    sendReply({ type: 'ERROR', message: 'Invalid target player ID.' });
                    return;
                }
                const kickResult = room.kickPlayer(playerId, msg.playerId);
                if (!kickResult.success) {
                    sendReply({ type: 'ERROR', message: kickResult.error || 'Unable to kick player.' });
                    return;
                }
                if (kickResult.ws && kickResult.ws.readyState === WebSocket.OPEN) {
                    if (kickResult.ws.connId) {
                        remoteRateStates.delete(kickResult.ws.connId);
                    }
                    kickResult.ws.send(JSON.stringify({ type: 'ERROR', message: 'You were removed from the room by the host.' }));
                    kickResult.ws.close(4002, 'Kicked by host');
                }
                break;
            }
            case 'START_GAME': {
                if (room.hostId !== playerId) {
                    sendReply({ type: 'ERROR', message: 'Only the party host can start the game.' });
                    return;
                }
                if (room.status === 'IN_PROGRESS') {
                    sendReply({ type: 'ERROR', message: 'Game is already in progress.' });
                    return;
                }
                if (room.status === 'WAITING' && Array.from(room.players.values()).some(p => !p.isConnected && !p.isBot)) {
                    sendReply({ type: 'ERROR', message: 'Waiting for disconnected player to reconnect before starting.' });
                    return;
                }
                if (isActionOnCooldown(rateState, 'START_GAME')) {
                    sendReply({ type: 'ERROR', message: 'Action too fast — please wait' });
                    return;
                }
                if (!room.startGame()) {
                    sendReply({ type: 'ERROR', message: 'Need at least 2 active players to start a game.' });
                    return;
                }
                recordActionCooldown(rateState, 'START_GAME');
                break;
            }
            case 'RETURN_TO_LOBBY': {
                if (room.hostId !== playerId) {
                    sendReply({ type: 'ERROR', message: 'Only the party host can return to the lobby.' });
                    return;
                }
                if (isActionOnCooldown(rateState, 'RETURN_TO_LOBBY')) {
                    sendReply({ type: 'ERROR', message: 'Action too fast — please wait' });
                    return;
                }
                if (room.returnToLobby(playerId)) {
                    recordActionCooldown(rateState, 'RETURN_TO_LOBBY');
                }
                break;
            }
            case 'PLACE_PIECE': {
                if (typeof msg.rotation !== 'number' || !Number.isInteger(msg.rotation) || ![0, 90, 180, 270].includes(msg.rotation)) {
                    sendReply({ type: 'MOVE_REJECTED', reason: 'Invalid rotation' });
                    return;
                }
                if (typeof msg.originX !== 'number' || !Number.isInteger(msg.originX) ||
                    typeof msg.originY !== 'number' || !Number.isInteger(msg.originY) ||
                    msg.originX < 0 || msg.originX >= 20 ||
                    msg.originY < 0 || msg.originY >= 20) {
                    sendReply({ type: 'MOVE_REJECTED', reason: 'Coordinates out of bounds' });
                    return;
                }
                const turnKey = `${room.roomId}:${room.round}:${room.currentTurn}`;
                if (isTurnActionOnCooldown(rateState, 'PLACE_PIECE', turnKey)) {
                    sendReply({ type: 'ERROR', message: 'Action too fast — please wait' });
                    return;
                }
                const safeFlip = msg.flip === true;
                const safePieceId = typeof msg.pieceId === 'string' ? msg.pieceId : '';
                const res = room.handleMove(playerId, safePieceId, msg.rotation, safeFlip, msg.originX, msg.originY);
                if (!res.success) {
                    sendReply({ type: 'MOVE_REJECTED', reason: res.reason || 'Invalid move' });
                }
                else {
                    recordTurnActionCooldown(rateState, 'PLACE_PIECE', turnKey);
                }
                break;
            }
            case 'PASS_TURN': {
                if (room.status !== 'IN_PROGRESS' || room.getColorControllerId(room.currentTurn) !== playerId) {
                    return;
                }
                const turnKey = `${room.roomId}:${room.round}:${room.currentTurn}`;
                if (isTurnActionOnCooldown(rateState, 'PASS_TURN', turnKey)) {
                    sendReply({ type: 'ERROR', message: 'Action too fast — please wait' });
                    return;
                }
                room.handlePass(playerId);
                recordTurnActionCooldown(rateState, 'PASS_TURN', turnKey);
                break;
            }
            case 'CHAT': {
                const sender = room.players.get(playerId);
                if (sender) {
                    const safeMessage = sanitizeDisplayText(msg.message, 200, '');
                    if (!safeMessage)
                        break;
                    room.broadcast({
                        type: 'CHAT_MESSAGE',
                        senderName: sender.name,
                        color: sender.color,
                        message: safeMessage,
                        timestamp: Date.now(),
                    });
                }
                break;
            }
            default:
                break;
        }
    }
    cluster.onMessage((envelope) => {
        switch (envelope.kind) {
            case 'REMOTE_JOIN_REQ': {
                const room = roomManager.getRoom(envelope.roomId);
                if (!room) {
                    cluster.publishToNode(envelope.replyNodeId, {
                        kind: 'REMOTE_JOIN_RES',
                        requestId: envelope.requestId,
                        connId: envelope.connId,
                        ok: false,
                        roomId: envelope.roomId,
                        errorMessage: { type: 'ERROR', message: `Room "${envelope.roomId}" not found.`, code: 'ROOM_NOT_FOUND' },
                    });
                    return;
                }
                let joinUserId = envelope.userId;
                if (!joinUserId && typeof envelope.msg.authToken === 'string' && envelope.msg.authToken) {
                    joinUserId = store.getUserIdByToken(envelope.msg.authToken) || undefined;
                }
                const remoteSocket = cluster.createRemoteSocket(envelope.replyNodeId, envelope.connId, (closedConnId) => {
                    remoteRateStates.delete(closedConnId);
                });
                const rateState = remoteRateStates.get(envelope.connId) || createRateState();
                const result = processJoinRoomOnOwner(room, envelope.msg, remoteSocket, rateState, joinUserId);
                if (!result.ok) {
                    cluster.publishToNode(envelope.replyNodeId, {
                        kind: 'REMOTE_JOIN_RES',
                        requestId: envelope.requestId,
                        connId: envelope.connId,
                        ok: false,
                        roomId: room.roomId,
                        errorMessage: result.errorMessage,
                    });
                    return;
                }
                remoteRateStates.set(envelope.connId, rateState);
                cluster.publishToNode(envelope.replyNodeId, {
                    kind: 'REMOTE_JOIN_RES',
                    requestId: envelope.requestId,
                    ownerNodeId: cluster.selfId,
                    connId: envelope.connId,
                    ok: true,
                    roomId: room.roomId,
                    playerId: result.playerId,
                    playerToken: result.playerToken,
                    stateMessage: result.stateMessage,
                });
                if (!result.isReconnect) {
                    room.broadcastSync();
                }
                break;
            }
            case 'REMOTE_JOIN_RES': {
                const pending = pendingRemoteJoins.get(envelope.requestId);
                if (pending) {
                    clearTimeout(pending.timer);
                    pendingRemoteJoins.delete(envelope.requestId);
                }
                const ownerNodeId = pending?.ownerNodeId || envelope.ownerNodeId;
                const localConn = localSockets.get(envelope.connId);
                if (!localConn || localConn.ws.readyState !== WebSocket.OPEN || !pending) {
                    // Client closed or request timed out before join completed — clean up slot on the owner node
                    if (envelope.ok && envelope.playerId && ownerNodeId) {
                        cluster.publishToNode(ownerNodeId, {
                            kind: 'REMOTE_LEAVE',
                            connId: envelope.connId,
                            roomId: envelope.roomId,
                            playerId: envelope.playerId,
                        });
                    }
                    return;
                }
                if (!envelope.ok) {
                    if (envelope.errorMessage) {
                        localConn.send(envelope.errorMessage);
                    }
                    return;
                }
                if (!ownerNodeId || !envelope.playerId || !envelope.stateMessage)
                    return;
                localConn.leavePreviousRoom(envelope.roomId);
                localConn.setRemoteBinding({
                    ownerNodeId,
                    roomId: envelope.roomId,
                    playerId: envelope.playerId,
                });
                localConn.clearIdleTimeout();
                recordActionCooldown(localConn.rateState, 'JOIN_ROOM');
                localConn.send(envelope.stateMessage);
                break;
            }
            case 'REMOTE_CLIENT_MSG': {
                const room = roomManager.getRoom(envelope.roomId);
                const player = room?.players.get(envelope.playerId);
                if (!room || !player || player.ws?.connId !== envelope.connId)
                    return;
                let rateState = remoteRateStates.get(envelope.connId);
                if (!rateState) {
                    rateState = createRateState();
                    remoteRateStates.set(envelope.connId, rateState);
                }
                dispatchRoomAction(room, envelope.playerId, envelope.msg, rateState, (reply) => {
                    if (player.ws && player.ws.readyState === WebSocket.OPEN) {
                        player.ws.send(JSON.stringify(reply));
                    }
                });
                break;
            }
            case 'REMOTE_LEAVE': {
                remoteRateStates.delete(envelope.connId);
                const room = roomManager.getRoom(envelope.roomId);
                const player = room?.players.get(envelope.playerId);
                if (!room || !player || player.ws?.connId !== envelope.connId)
                    return;
                room.removePlayer(envelope.playerId, true);
                break;
            }
            case 'REMOTE_DISCONNECT': {
                remoteRateStates.delete(envelope.connId);
                const room = roomManager.getRoom(envelope.roomId);
                const player = room?.players.get(envelope.playerId);
                if (!room || !player || player.ws?.connId !== envelope.connId)
                    return;
                room.removePlayer(envelope.playerId, false);
                break;
            }
            case 'REMOTE_SEND': {
                const localConn = localSockets.get(envelope.connId);
                if (localConn && localConn.ws.readyState === WebSocket.OPEN) {
                    localConn.ws.send(envelope.payload);
                }
                break;
            }
            case 'REMOTE_CLOSE': {
                const localConn = localSockets.get(envelope.connId);
                if (!localConn)
                    return;
                if (envelope.isReplaced) {
                    localConn.ws.isReplaced = true;
                }
                localConn.clearBinding();
                if (localConn.ws.readyState === WebSocket.OPEN || localConn.ws.readyState === WebSocket.CONNECTING) {
                    localConn.ws.close(envelope.code, envelope.reason);
                }
                break;
            }
        }
    });
    // WebSocket Connection Lifecycle
    wss.on('connection', (ws, req) => {
        customMetrics.recordWsConnection();
        const connId = crypto.randomBytes(8).toString('hex');
        let currentPlayerId = null;
        let currentRoomId = null;
        let remoteBinding = null;
        // 15-minute idle lobby timeout: disconnect if socket is not in a room for 15 minutes
        const IDLE_SOCKET_TIMEOUT_MS = 15 * 60 * 1000;
        let idleTimeout = null;
        const clearIdleTimeout = () => {
            if (idleTimeout) {
                clearTimeout(idleTimeout);
                idleTimeout = null;
            }
        };
        const armIdleTimeout = () => {
            clearIdleTimeout();
            idleTimeout = setTimeout(() => {
                idleTimeout = null;
                if (!currentRoomId && !remoteBinding && ws.readyState === WebSocket.OPEN) {
                    console.log('[Security] Terminating idle socket: not in a room for 15 minutes');
                    ws.close(1008, 'Timed out: Did not join a room within 15 minutes');
                }
            }, IDLE_SOCKET_TIMEOUT_MS);
            if (idleTimeout.unref)
                idleTimeout.unref();
        };
        armIdleTimeout();
        // Per-connection rate state
        const rateState = createRateState();
        ws.missedPongs = 0;
        ws.on('pong', () => {
            ws.missedPongs = 0;
        });
        const send = (msg) => {
            if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify(msg));
            }
        };
        const leavePreviousRoom = (excludeRoomId) => {
            if (remoteBinding && remoteBinding.roomId !== excludeRoomId) {
                cluster.publishToNode(remoteBinding.ownerNodeId, {
                    kind: 'REMOTE_LEAVE',
                    connId,
                    roomId: remoteBinding.roomId,
                    playerId: remoteBinding.playerId,
                });
                remoteBinding = null;
                currentRoomId = null;
                currentPlayerId = null;
            }
            if (currentRoomId && currentPlayerId && currentRoomId !== excludeRoomId) {
                const prevRoom = roomManager.getRoom(currentRoomId);
                if (prevRoom) {
                    prevRoom.removePlayer(currentPlayerId, true);
                }
                currentRoomId = null;
                currentPlayerId = null;
            }
        };
        const localConn = {
            connId,
            ws,
            rateState,
            send,
            getRoomId: () => remoteBinding?.roomId || currentRoomId,
            getPlayerId: () => remoteBinding?.playerId || currentPlayerId,
            getRemoteBinding: () => remoteBinding,
            setLocalRoom: (roomId, playerId) => {
                remoteBinding = null;
                currentRoomId = roomId;
                currentPlayerId = playerId;
            },
            setRemoteBinding: (binding) => {
                remoteBinding = binding;
                currentRoomId = binding.roomId;
                currentPlayerId = binding.playerId;
            },
            clearBinding: () => {
                remoteBinding = null;
                currentRoomId = null;
                currentPlayerId = null;
            },
            leavePreviousRoom,
            clearIdleTimeout,
            armIdleTimeout,
        };
        localSockets.set(connId, localConn);
        ws.on('message', async (data) => {
            customMetrics.recordWsMessage();
            try {
                const msg = JSON.parse(data.toString());
                if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
                    send({ type: 'ERROR', message: 'Invalid message payload.' });
                    return;
                }
                // ── Global rate check ──
                const rateResult = checkWsRate(rateState);
                if (rateResult === 'terminate') {
                    console.warn(`[RateLimit] Terminating abusive connection`);
                    ws.close(1008, 'Rate limit exceeded');
                    return;
                }
                if (rateResult === 'throttled') {
                    send({ type: 'ERROR', message: 'Slow down — too many messages' });
                    return;
                }
                if (rateResult === 'throttled_silent') {
                    return;
                }
                switch (msg.type) {
                    case 'CREATE_ROOM': {
                        if (isActionOnCooldown(rateState, 'CREATE_ROOM')) {
                            send({ type: 'ERROR', message: 'Action too fast — please wait' });
                            return;
                        }
                        leavePreviousRoom();
                        const room = await roomManager.createRoomAsync();
                        if (ws.readyState !== WebSocket.OPEN) {
                            roomManager.removeRoom(room.roomId);
                            return;
                        }
                        // Resolve authenticated user from optional authToken
                        let userId;
                        if (typeof msg.authToken === 'string' && msg.authToken) {
                            userId = store.getUserIdByToken(msg.authToken) || undefined;
                        }
                        const safePlayerName = typeof msg.playerName === 'string' ? msg.playerName : 'Player';
                        const safeAvatarSeed = typeof msg.avatarSeed === 'string' ? msg.avatarSeed : undefined;
                        const player = room.addPlayer(safePlayerName, true, safeAvatarSeed, ws, userId);
                        const token = `tok_${crypto.randomBytes(16).toString('hex')}`;
                        roomManager.registerSession(token, room.roomId, player.id);
                        // Wire up game-end callback for stat recording
                        room.onGameEnd = (roomId, results) => {
                            store.recordGame(roomId, results);
                        };
                        localConn.setLocalRoom(room.roomId, player.id);
                        clearIdleTimeout();
                        recordActionCooldown(rateState, 'CREATE_ROOM');
                        send({
                            type: 'ROOM_CREATED',
                            roomId: room.roomId,
                            playerId: player.id,
                            playerToken: token,
                            state: room.getRoomState()
                        });
                        break;
                    }
                    case 'JOIN_ROOM': {
                        if (typeof msg.roomId !== 'string' || !msg.roomId.trim()) {
                            send({ type: 'ERROR', message: 'Invalid room code.', code: 'ROOM_NOT_FOUND' });
                            return;
                        }
                        const normalizedRoomCode = msg.roomId.trim().toUpperCase();
                        const room = roomManager.getRoom(normalizedRoomCode);
                        // Resolve authenticated user from optional authToken
                        let joinUserId;
                        if (typeof msg.authToken === 'string' && msg.authToken) {
                            joinUserId = store.getUserIdByToken(msg.authToken) || undefined;
                        }
                        if (!room) {
                            if (cluster.isReady()) {
                                const ownerNodeId = await cluster.getRoomOwner(normalizedRoomCode);
                                if (ws.readyState !== WebSocket.OPEN)
                                    return;
                                if (ownerNodeId && ownerNodeId !== cluster.selfId) {
                                    if (isActionOnCooldown(rateState, 'JOIN_ROOM')) {
                                        send({ type: 'ERROR', message: 'Action too fast — please wait' });
                                        return;
                                    }
                                    const requestId = `jr_${crypto.randomBytes(8).toString('hex')}`;
                                    const timer = setTimeout(() => {
                                        pendingRemoteJoins.delete(requestId);
                                        if (ws.readyState === WebSocket.OPEN) {
                                            send({ type: 'ERROR', message: 'Room server timed out while joining.' });
                                        }
                                    }, REMOTE_JOIN_TIMEOUT_MS);
                                    if (timer.unref)
                                        timer.unref();
                                    pendingRemoteJoins.set(requestId, { connId, ownerNodeId, timer });
                                    cluster.publishToNode(ownerNodeId, {
                                        kind: 'REMOTE_JOIN_REQ',
                                        requestId,
                                        replyNodeId: cluster.selfId,
                                        connId,
                                        roomId: normalizedRoomCode,
                                        msg: { ...msg, roomId: normalizedRoomCode },
                                        userId: joinUserId,
                                    });
                                    return;
                                }
                            }
                            send({ type: 'ERROR', message: `Room "${msg.roomId}" not found.`, code: 'ROOM_NOT_FOUND' });
                            return;
                        }
                        const joinResult = processJoinRoomOnOwner(room, msg, ws, rateState, joinUserId);
                        if (!joinResult.ok) {
                            send(joinResult.errorMessage);
                            return;
                        }
                        leavePreviousRoom(room.roomId);
                        localConn.setLocalRoom(room.roomId, joinResult.playerId);
                        clearIdleTimeout();
                        send(joinResult.stateMessage);
                        if (!joinResult.isReconnect) {
                            room.broadcastSync();
                        }
                        break;
                    }
                    case 'LEAVE_ROOM': {
                        if (remoteBinding && typeof msg.roomId === 'string' && msg.roomId.trim().toUpperCase() === remoteBinding.roomId) {
                            cluster.publishToNode(remoteBinding.ownerNodeId, {
                                kind: 'REMOTE_LEAVE',
                                connId,
                                roomId: remoteBinding.roomId,
                                playerId: remoteBinding.playerId,
                            });
                            localConn.clearBinding();
                            armIdleTimeout();
                            break;
                        }
                        const room = typeof msg.roomId === 'string' ? roomManager.getRoom(msg.roomId) : undefined;
                        if (room && currentPlayerId && room.roomId === currentRoomId) {
                            room.removePlayer(currentPlayerId, true);
                            localConn.clearBinding();
                            armIdleTimeout();
                        }
                        break;
                    }
                    case 'TOGGLE_READY':
                    case 'CHANGE_COLOR':
                    case 'ADD_BOT':
                    case 'REMOVE_BOT':
                    case 'KICK_PLAYER':
                    case 'START_GAME':
                    case 'RETURN_TO_LOBBY':
                    case 'PLACE_PIECE':
                    case 'PASS_TURN':
                    case 'CHAT': {
                        if (remoteBinding) {
                            const targetRoomId = typeof msg.roomId === 'string' ? msg.roomId.trim().toUpperCase() : '';
                            if (targetRoomId && targetRoomId === remoteBinding.roomId) {
                                cluster.publishToNode(remoteBinding.ownerNodeId, {
                                    kind: 'REMOTE_CLIENT_MSG',
                                    connId,
                                    roomId: remoteBinding.roomId,
                                    playerId: remoteBinding.playerId,
                                    msg,
                                });
                            }
                            break;
                        }
                        const room = typeof msg.roomId === 'string' ? roomManager.getRoom(msg.roomId) : undefined;
                        if (!room || !currentPlayerId || room.roomId !== currentRoomId)
                            return;
                        dispatchRoomAction(room, currentPlayerId, msg, rateState, send);
                        break;
                    }
                    case 'PING': {
                        ws.missedPongs = 0;
                        send({
                            type: 'PONG',
                            clientTs: Number(msg.clientTs) || Date.now(),
                            serverTs: Date.now()
                        });
                        break;
                    }
                    default:
                        break;
                }
            }
            catch (err) {
                console.error('[Server] Message error:', err);
            }
        });
        ws.on('close', (code) => {
            clearIdleTimeout();
            localSockets.delete(connId);
            for (const [reqId, pending] of pendingRemoteJoins.entries()) {
                if (pending.connId === connId) {
                    clearTimeout(pending.timer);
                    pendingRemoteJoins.delete(reqId);
                }
            }
            customMetrics.recordWsDisconnection();
            customMetrics.recordWsDisconnect(code || 1000);
            if (ws.isReplaced) {
                console.log(`[Server] Socket replaced for player ${currentPlayerId}, skipping disconnect`);
                return;
            }
            if (remoteBinding) {
                cluster.publishToNode(remoteBinding.ownerNodeId, {
                    kind: 'REMOTE_DISCONNECT',
                    connId,
                    roomId: remoteBinding.roomId,
                    playerId: remoteBinding.playerId,
                });
                remoteBinding = null;
                currentRoomId = null;
                currentPlayerId = null;
                return;
            }
            if (currentRoomId && currentPlayerId) {
                const room = roomManager.getRoom(currentRoomId);
                if (room) {
                    room.removePlayer(currentPlayerId, false);
                }
            }
        });
        ws.on('error', (err) => {
            console.error('[Server] WS error:', err);
        });
    });
    // Periodic heartbeat to actively detect dropped/suspended mobile connections
    const heartbeatInterval = setInterval(() => {
        wss.clients.forEach((clientWs) => {
            if (clientWs.readyState !== WebSocket.OPEN)
                return;
            const extWs = clientWs;
            if ((extWs.missedPongs || 0) >= 2) {
                console.log('[Heartbeat] Terminating inactive/hung socket');
                return clientWs.terminate();
            }
            extWs.missedPongs = (extWs.missedPongs || 0) + 1;
            clientWs.ping();
        });
    }, 15000);
    // Detect crashed room-owning nodes for sockets proxied from this instance
    const ownerLivenessInterval = setInterval(async () => {
        if (!cluster.isReady())
            return;
        const ownerCache = new Map();
        for (const localConn of localSockets.values()) {
            const binding = localConn.getRemoteBinding();
            if (!binding)
                continue;
            let alive = ownerCache.get(binding.ownerNodeId);
            if (alive === undefined) {
                alive = await cluster.isNodeAlive(binding.ownerNodeId);
                ownerCache.set(binding.ownerNodeId, alive);
            }
            if (!alive) {
                localConn.clearBinding();
                localConn.armIdleTimeout();
                localConn.send({
                    type: 'ERROR',
                    message: 'Game room server became unavailable.',
                    code: 'ROOM_NOT_FOUND',
                });
            }
        }
    }, 10000);
    if (ownerLivenessInterval.unref)
        ownerLivenessInterval.unref();
    wss.on('close', () => {
        clearInterval(heartbeatInterval);
        clearInterval(ownerLivenessInterval);
    });
    async function start(port = Number(process.env.PORT) || 3001, host = '0.0.0.0') {
        await cluster.start();
        return new Promise((resolve) => {
            server.listen(port, host, () => {
                const addr = server.address();
                const boundPort = addr?.port ?? port;
                resolve({ port: boundPort });
            });
        });
    }
    let stopping = false;
    async function stop() {
        if (stopping)
            return;
        stopping = true;
        clearInterval(heartbeatInterval);
        clearInterval(ownerLivenessInterval);
        for (const pending of pendingRemoteJoins.values()) {
            clearTimeout(pending.timer);
        }
        pendingRemoteJoins.clear();
        remoteRateStates.clear();
        attemptTracker.destroy();
        roomManager.shutdown();
        await cluster.shutdown();
        for (const clientWs of wss.clients) {
            try {
                clientWs.terminate();
            }
            catch {
                // Ignore already-closed sockets
            }
        }
        await new Promise((resolve) => wss.close(() => resolve()));
        if (server.listening) {
            await new Promise((resolve) => server.close(() => resolve()));
        }
        if (ownsStore) {
            store.close();
        }
    }
    return {
        app,
        server,
        wss,
        roomManager,
        userStore: store,
        attemptTracker,
        cluster,
        start,
        stop,
    };
}
function isMainEntrypoint() {
    if (!process.argv[1])
        return false;
    try {
        return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
    }
    catch {
        return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
    }
}
if (isMainEntrypoint()) {
    const blokusServer = createBlokusServer();
    const PORT = Number(process.env.PORT) || 3001;
    const { port } = await blokusServer.start(PORT, '0.0.0.0');
    console.log(`🎮 Blokus Game Server running on port ${port} (0.0.0.0)`);
    console.log(`🔌 WebSocket Endpoint: ws://0.0.0.0:${port}/ws`);
    let shuttingDown = false;
    const gracefulShutdown = async (signal) => {
        if (shuttingDown)
            return;
        shuttingDown = true;
        console.log(`[Server] Received ${signal}, shutting down cleanly...`);
        const forceExitTimer = setTimeout(() => process.exit(0), 2000);
        if (forceExitTimer.unref)
            forceExitTimer.unref();
        await blokusServer.stop();
        process.exit(0);
    };
    process.on('SIGTERM', () => { void gracefulShutdown('SIGTERM'); });
    process.on('SIGINT', () => { void gracefulShutdown('SIGINT'); });
}
