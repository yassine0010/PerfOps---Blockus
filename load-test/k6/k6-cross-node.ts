import { WebSocket } from 'k6/websockets';
import { setTimeout } from 'k6/timers';
import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import { findFirstLegalMove } from '../../shared/validator.ts';
import { ALL_PIECE_IDS } from '../../shared/pieces.ts';
import type { RoomState, ServerMessage } from '../../shared/types.ts';

// ─── Cross-Node 2-Player Match Scenario (Host + Joiner via Nginx) ───
// Uses async k6/websockets so each VU opens two concurrent WebSockets.
// Behind Nginx least_conn (:3001 + :3002), ~50% of matches span two backend nodes via Redis Pub/Sub.

export const crossNodeJoinDurationMs = new Trend('blokus_cross_node_join_ms', true);
export const crossNodeMoveRttMs = new Trend('blokus_cross_node_move_rtt_ms', true);
export const crossNodeJoinSuccess = new Rate('blokus_cross_node_join_success');
export const crossNodeGamesCompleted = new Counter('blokus_cross_node_games_completed');
export const crossNodeErrors = new Rate('blokus_cross_node_ws_errors');

export const options = {
  scenarios: {
    cross_node_2p: {
      executor: 'ramping-vus',
      startVUs: 1,
      stages: [
        { duration: __ENV.RAMP_UP || '15s', target: parseInt(__ENV.TARGET_VUS || '5', 10) },
        { duration: __ENV.HOLD || '30s', target: parseInt(__ENV.TARGET_VUS || '5', 10) },
        { duration: __ENV.RAMP_DOWN || '10s', target: 0 },
      ],
      gracefulRampDown: '10s',
    },
  },
  thresholds: {
    blokus_cross_node_join_success: ['rate>0.98'],
    blokus_cross_node_ws_errors: ['rate<0.02'],
    blokus_cross_node_move_rtt_ms: ['p(95)<200'],
    blokus_cross_node_join_ms: ['p(95)<1000'],
  },
};

export default function () {
  const wsHost = __ENV.WS_HOST || 'localhost';
  const httpProtocol = __ENV.HTTP_PROTOCOL || 'http';
  const wsProtocol = __ENV.WS_PROTOCOL || (httpProtocol === 'https' ? 'wss' : 'ws');
  const url = `${wsProtocol}://${wsHost}/ws`;
  const thinkDelayMs = Math.max(550, Math.round(parseFloat(__ENV.THINK_DELAY_SEC || '0.6') * 1000));

  const vuId = __VU;
  const iterId = __ITER;

  const hostSock = new WebSocket(url);
  let joinerSock: WebSocket | null = null;
  let roomId: string | null = null;
  let hostPlayerId: string | null = null;
  let joinerPlayerId: string | null = null;
  let joinStartedAt = 0;
  let gameFinished = false;

  const setupPlayerLoop = (
    sock: WebSocket,
    getPlayerId: () => string | null,
    onRoomJoinedOrCreated: (msg: ServerMessage) => void
  ) => {
    let state: RoomState | null = null;
    let pendingMoveAt: number | null = null;
    let turnScheduled = false;

    const scheduleTurn = () => {
      if (gameFinished || turnScheduled || !state || state.status !== 'IN_PROGRESS' || !roomId) return;
      const myId = getPlayerId();
      if (!myId || state.activePlayerId !== myId) return;

      turnScheduled = true;
      const color = state.currentTurn;
      const colorState = state.colorStates?.[color];

      if (!colorState || colorState.remainingPieces.length === 0 || colorState.hasPassed) {
        setTimeout(() => {
          turnScheduled = false;
          if (!gameFinished && sock.readyState === 1 && roomId) {
            sock.send(JSON.stringify({ type: 'PASS_TURN', roomId }));
          }
        }, 1050);
        return;
      }

      setTimeout(() => {
        turnScheduled = false;
        if (gameFinished || sock.readyState !== 1 || !state || !roomId) return;
        if (state.activePlayerId !== getPlayerId()) return;

        const activeColor = state.currentTurn;
        const activeColorState = state.colorStates?.[activeColor];
        if (!activeColorState) return;

        const isFirst = activeColorState.remainingPieces.length === ALL_PIECE_IDS.length;
        const candidate = findFirstLegalMove(state.board, activeColorState.remainingPieces, activeColor, isFirst);
        if (candidate) {
          pendingMoveAt = Date.now();
          sock.send(JSON.stringify({
            type: 'PLACE_PIECE',
            roomId,
            pieceId: candidate.pieceId,
            rotation: candidate.rotation,
            flip: candidate.flip,
            originX: candidate.originX,
            originY: candidate.originY,
          }));
        } else {
          setTimeout(() => {
            if (!gameFinished && sock.readyState === 1 && roomId) {
              sock.send(JSON.stringify({ type: 'PASS_TURN', roomId }));
            }
          }, 500);
        }
      }, thinkDelayMs);
    };

    sock.onmessage = (event) => {
      try {
        const msg: ServerMessage = JSON.parse(String(event.data));
        onRoomJoinedOrCreated(msg);

        switch (msg.type) {
          case 'ROOM_CREATED':
          case 'ROOM_JOINED':
            state = msg.state;
            scheduleTurn();
            break;
          case 'ROOM_STATE_SYNC':
            state = msg.state;
            scheduleTurn();
            break;
          case 'MOVE_ACCEPTED':
            if (pendingMoveAt !== null && msg.move.playerId === getPlayerId()) {
              crossNodeMoveRttMs.add(Date.now() - pendingMoveAt);
              pendingMoveAt = null;
            }
            state = msg.state;
            scheduleTurn();
            break;
          case 'GAME_OVER':
            if (!gameFinished) {
              gameFinished = true;
              crossNodeGamesCompleted.add(1);
            }
            hostSock.close(1000, 'Match finished');
            joinerSock?.close(1000, 'Match finished');
            break;
          case 'ERROR':
            crossNodeErrors.add(1);
            if (msg.code === 'ROOM_NOT_FOUND' && joinStartedAt > 0) {
              crossNodeJoinSuccess.add(0);
              joinStartedAt = 0;
            }
            break;
        }
      } catch {
        crossNodeErrors.add(1);
      }
    };

    sock.onerror = () => {
      crossNodeErrors.add(1);
    };
  };

  hostSock.onopen = () => {
    hostSock.send(JSON.stringify({
      type: 'CREATE_ROOM',
      playerName: `host-${vuId}-${iterId}`,
    }));
  };

  setupPlayerLoop(
    hostSock,
    () => hostPlayerId,
    (msg) => {
      if (msg.type === 'ROOM_CREATED') {
        roomId = msg.roomId;
        hostPlayerId = msg.playerId;

        joinerSock = new WebSocket(url);
        setupPlayerLoop(
          joinerSock,
          () => joinerPlayerId,
          (jMsg) => {
            if (jMsg.type === 'ROOM_JOINED') {
              joinerPlayerId = jMsg.playerId;
              if (joinStartedAt > 0) {
                crossNodeJoinDurationMs.add(Date.now() - joinStartedAt);
                crossNodeJoinSuccess.add(1);
                joinStartedAt = 0;
              }
              check(jMsg, { 'Joiner entered same room': (m) => m.roomId === roomId });
              setTimeout(() => {
                if (hostSock.readyState === 1 && roomId) {
                  hostSock.send(JSON.stringify({ type: 'START_GAME', roomId }));
                }
              }, 100);
            }
          }
        );

        joinerSock.onopen = () => {
          joinStartedAt = Date.now();
          joinerSock?.send(JSON.stringify({
            type: 'JOIN_ROOM',
            roomId: msg.roomId,
            playerName: `join-${vuId}-${iterId}`,
          }));
        };
      }
    }
  );
}
