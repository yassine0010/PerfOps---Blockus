// load-test/k6/k6-cross-node.ts
import { WebSocket } from "k6/websockets";
import { setTimeout } from "k6/timers";
import { check } from "k6";
import { Counter, Rate, Trend } from "k6/metrics";

// shared/board.ts
var BOARD_SIZE = 20;
var STARTING_CORNERS = {
  YELLOW: [0, 0],
  // Top-Left
  RED: [19, 0],
  // Top-Right
  GREEN: [19, 19],
  // Bottom-Right
  BLUE: [0, 19]
  // Bottom-Left
};
function rotateMatrix(matrix, rotation) {
  const normalizedRot = (rotation % 360 + 360) % 360;
  let result = matrix.map((row) => [...row]);
  const steps = Math.floor(normalizedRot / 90) % 4;
  for (let s = 0; s < steps; s++) {
    const rows = result.length;
    const cols = result[0].length;
    const rotated = [];
    for (let c = 0; c < cols; c++) {
      rotated.push(new Array(rows).fill(0));
    }
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        rotated[c][rows - 1 - r] = result[r][c];
      }
    }
    result = rotated;
  }
  return result;
}
function flipMatrix(matrix, flip) {
  if (!flip) return matrix.map((row) => [...row]);
  return matrix.map((row) => [...row].reverse());
}
function transformShape(matrix, rotation, flip) {
  const flipped = flipMatrix(matrix, flip);
  return rotateMatrix(flipped, rotation);
}
function getShapeCells(matrix) {
  const cells = [];
  for (let r = 0; r < matrix.length; r++) {
    for (let c = 0; c < matrix[r].length; c++) {
      if (matrix[r][c] === 1) {
        cells.push([c, r]);
      }
    }
  }
  return cells;
}

// shared/pieces.ts
var PIECES = {
  O1: {
    id: "O1",
    name: "1-Square (Monomino)",
    size: 1,
    shape: [
      [1]
    ]
  },
  I2: {
    id: "I2",
    name: "2-Bar (Domino)",
    size: 2,
    shape: [
      [1, 1]
    ]
  },
  I3: {
    id: "I3",
    name: "3-Bar",
    size: 3,
    shape: [
      [1, 1, 1]
    ]
  },
  V3: {
    id: "V3",
    name: "3-Corner",
    size: 3,
    shape: [
      [1, 0],
      [1, 1]
    ]
  },
  I4: {
    id: "I4",
    name: "4-Bar",
    size: 4,
    shape: [
      [1, 1, 1, 1]
    ]
  },
  L4: {
    id: "L4",
    name: "4-L",
    size: 4,
    shape: [
      [1, 0],
      [1, 0],
      [1, 1]
    ]
  },
  T4: {
    id: "T4",
    name: "4-T",
    size: 4,
    shape: [
      [1, 1, 1],
      [0, 1, 0]
    ]
  },
  O4: {
    id: "O4",
    name: "4-Square",
    size: 4,
    shape: [
      [1, 1],
      [1, 1]
    ]
  },
  Z4: {
    id: "Z4",
    name: "4-Z",
    size: 4,
    shape: [
      [1, 1, 0],
      [0, 1, 1]
    ]
  },
  F5: {
    id: "F5",
    name: "5-F",
    size: 5,
    shape: [
      [0, 1, 1],
      [1, 1, 0],
      [0, 1, 0]
    ]
  },
  I5: {
    id: "I5",
    name: "5-Bar",
    size: 5,
    shape: [
      [1, 1, 1, 1, 1]
    ]
  },
  L5: {
    id: "L5",
    name: "5-L",
    size: 5,
    shape: [
      [1, 0],
      [1, 0],
      [1, 0],
      [1, 1]
    ]
  },
  P5: {
    id: "P5",
    name: "5-P",
    size: 5,
    shape: [
      [1, 1],
      [1, 1],
      [1, 0]
    ]
  },
  N5: {
    id: "N5",
    name: "5-N",
    size: 5,
    shape: [
      [1, 0],
      [1, 1],
      [0, 1],
      [0, 1]
    ]
  },
  T5: {
    id: "T5",
    name: "5-T",
    size: 5,
    shape: [
      [1, 1, 1],
      [0, 1, 0],
      [0, 1, 0]
    ]
  },
  U5: {
    id: "U5",
    name: "5-U",
    size: 5,
    shape: [
      [1, 0, 1],
      [1, 1, 1]
    ]
  },
  V5: {
    id: "V5",
    name: "5-V",
    size: 5,
    shape: [
      [1, 0, 0],
      [1, 0, 0],
      [1, 1, 1]
    ]
  },
  W5: {
    id: "W5",
    name: "5-W",
    size: 5,
    shape: [
      [1, 0, 0],
      [1, 1, 0],
      [0, 1, 1]
    ]
  },
  X5: {
    id: "X5",
    name: "5-Cross",
    size: 5,
    shape: [
      [0, 1, 0],
      [1, 1, 1],
      [0, 1, 0]
    ]
  },
  Y5: {
    id: "Y5",
    name: "5-Y",
    size: 5,
    shape: [
      [0, 1],
      [1, 1],
      [0, 1],
      [0, 1]
    ]
  },
  Z5: {
    id: "Z5",
    name: "5-Z",
    size: 5,
    shape: [
      [1, 1, 0],
      [0, 1, 0],
      [0, 1, 1]
    ]
  }
};
var ALL_PIECE_IDS = Object.keys(PIECES);

// shared/validator.ts
var UNIQUE_ORIENTATIONS = (() => {
  const map = /* @__PURE__ */ new Map();
  const rotations = [0, 90, 180, 270];
  const flips = [false, true];
  for (const pieceId of Object.keys(PIECES)) {
    const piece = PIECES[pieceId];
    const seenSignatures = /* @__PURE__ */ new Set();
    const list = [];
    for (const flip of flips) {
      for (const rot of rotations) {
        const transformed = transformShape(piece.shape, rot, flip);
        const cells = getShapeCells(transformed);
        const signature = cells.map(([dx, dy]) => `${dx},${dy}`).join(";");
        if (seenSignatures.has(signature)) continue;
        seenSignatures.add(signature);
        let minDx = BOARD_SIZE, minDy = BOARD_SIZE, maxDx = 0, maxDy = 0;
        for (const [dx, dy] of cells) {
          if (dx < minDx) minDx = dx;
          if (dy < minDy) minDy = dy;
          if (dx > maxDx) maxDx = dx;
          if (dy > maxDy) maxDy = dy;
        }
        list.push({ rotation: rot, flip, cells, minDx, minDy, maxDx, maxDy });
      }
    }
    map.set(pieceId, list);
  }
  return map;
})();
var SCRATCH_FORBIDDEN = new Uint8Array(BOARD_SIZE * BOARD_SIZE);
var SCRATCH_SEEN = new Uint8Array(BOARD_SIZE * BOARD_SIZE);
var SCRATCH_TESTED = new Uint8Array(BOARD_SIZE * BOARD_SIZE);
var DIAGONAL_OFFSETS = [[-1, -1], [1, -1], [-1, 1], [1, 1]];
function findLegalMoveInternal(board, remainingPieces, color, isFirstMove, preferLargest) {
  if (remainingPieces.length === 0) return null;
  const forbidden = SCRATCH_FORBIDDEN;
  forbidden.fill(0);
  for (let y = 0; y < BOARD_SIZE; y++) {
    const row = board[y];
    const rowOffset = y * BOARD_SIZE;
    for (let x = 0; x < BOARD_SIZE; x++) {
      const cell = row[x];
      if (cell !== null) {
        forbidden[rowOffset + x] = 1;
        if (!isFirstMove && cell === color) {
          if (x > 0) forbidden[rowOffset + x - 1] = 1;
          if (x + 1 < BOARD_SIZE) forbidden[rowOffset + x + 1] = 1;
          if (y > 0) forbidden[rowOffset - BOARD_SIZE + x] = 1;
          if (y + 1 < BOARD_SIZE) forbidden[rowOffset + BOARD_SIZE + x] = 1;
        }
      }
    }
  }
  let candidateTargets = null;
  if (isFirstMove) {
    const [cornerX, cornerY] = STARTING_CORNERS[color];
    if (forbidden[cornerY * BOARD_SIZE + cornerX]) return null;
    candidateTargets = [[cornerX, cornerY]];
  } else {
    candidateTargets = [];
    const seen = SCRATCH_SEEN;
    seen.fill(0);
    for (let y = 0; y < BOARD_SIZE; y++) {
      const row = board[y];
      for (let x = 0; x < BOARD_SIZE; x++) {
        if (row[x] === color) {
          for (const [dx, dy] of DIAGONAL_OFFSETS) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx >= 0 && nx < BOARD_SIZE && ny >= 0 && ny < BOARD_SIZE) {
              const key = ny * BOARD_SIZE + nx;
              if (!seen[key] && !forbidden[key]) {
                seen[key] = 1;
                candidateTargets.push([nx, ny]);
              }
            }
          }
        }
      }
    }
    if (candidateTargets.length === 0) return null;
  }
  const orderedPieces = preferLargest ? [...remainingPieces].sort((a, b) => (PIECES[b]?.size || 0) - (PIECES[a]?.size || 0)) : remainingPieces;
  const tested = SCRATCH_TESTED;
  for (const pieceId of orderedPieces) {
    const orientations = UNIQUE_ORIENTATIONS.get(pieceId);
    if (!orientations) continue;
    for (const orient of orientations) {
      const { rotation, flip, cells, minDx, minDy, maxDx, maxDy } = orient;
      const minOx = -minDx;
      const minOy = -minDy;
      const limitX = BOARD_SIZE - maxDx;
      const limitY = BOARD_SIZE - maxDy;
      tested.fill(0);
      for (const [tx, ty] of candidateTargets) {
        for (const [dx, dy] of cells) {
          const ox = tx - dx;
          const oy = ty - dy;
          if (ox < minOx || ox >= limitX || oy < minOy || oy >= limitY) continue;
          const originKey = oy * BOARD_SIZE + ox;
          if (tested[originKey]) continue;
          tested[originKey] = 1;
          let blocked = false;
          for (let i = 0; i < cells.length; i++) {
            const [cx, cy] = cells[i];
            if (forbidden[(oy + cy) * BOARD_SIZE + (ox + cx)]) {
              blocked = true;
              break;
            }
          }
          if (!blocked) {
            const coords = cells.map(([cx, cy]) => [ox + cx, oy + cy]);
            return { pieceId, rotation, flip, originX: ox, originY: oy, coords };
          }
        }
      }
    }
  }
  return null;
}
function findFirstLegalMove(board, remainingPieces, color, isFirstMove) {
  return findLegalMoveInternal(board, remainingPieces, color, isFirstMove, false);
}

// load-test/k6/k6-cross-node.ts
var crossNodeJoinDurationMs = new Trend("blokus_cross_node_join_ms", true);
var crossNodeMoveRttMs = new Trend("blokus_cross_node_move_rtt_ms", true);
var crossNodeJoinSuccess = new Rate("blokus_cross_node_join_success");
var crossNodeGamesCompleted = new Counter("blokus_cross_node_games_completed");
var crossNodeErrors = new Rate("blokus_cross_node_ws_errors");
var options = {
  scenarios: {
    cross_node_2p: {
      executor: "ramping-vus",
      startVUs: 1,
      stages: [
        { duration: __ENV.RAMP_UP || "15s", target: parseInt(__ENV.TARGET_VUS || "5", 10) },
        { duration: __ENV.HOLD || "30s", target: parseInt(__ENV.TARGET_VUS || "5", 10) },
        { duration: __ENV.RAMP_DOWN || "10s", target: 0 }
      ],
      gracefulRampDown: "10s"
    }
  },
  thresholds: {
    blokus_cross_node_join_success: ["rate>0.98"],
    blokus_cross_node_ws_errors: ["rate<0.02"],
    blokus_cross_node_move_rtt_ms: ["p(95)<200"],
    blokus_cross_node_join_ms: ["p(95)<1000"]
  }
};
function k6_cross_node_default() {
  const wsHost = __ENV.WS_HOST || "localhost";
  const httpProtocol = __ENV.HTTP_PROTOCOL || "http";
  const wsProtocol = __ENV.WS_PROTOCOL || (httpProtocol === "https" ? "wss" : "ws");
  const url = `${wsProtocol}://${wsHost}/ws`;
  const thinkDelayMs = Math.max(550, Math.round(parseFloat(__ENV.THINK_DELAY_SEC || "0.6") * 1e3));
  const vuId = __VU;
  const iterId = __ITER;
  const hostSock = new WebSocket(url);
  let joinerSock = null;
  let roomId = null;
  let hostPlayerId = null;
  let joinerPlayerId = null;
  let joinStartedAt = 0;
  let gameFinished = false;
  const setupPlayerLoop = (sock, getPlayerId, onRoomJoinedOrCreated) => {
    let state = null;
    let pendingMoveAt = null;
    let turnScheduled = false;
    const scheduleTurn = () => {
      if (gameFinished || turnScheduled || !state || state.status !== "IN_PROGRESS" || !roomId) return;
      const myId = getPlayerId();
      if (!myId || state.activePlayerId !== myId) return;
      turnScheduled = true;
      const color = state.currentTurn;
      const colorState = state.colorStates?.[color];
      if (!colorState || colorState.remainingPieces.length === 0 || colorState.hasPassed) {
        setTimeout(() => {
          turnScheduled = false;
          if (!gameFinished && sock.readyState === 1 && roomId) {
            sock.send(JSON.stringify({ type: "PASS_TURN", roomId }));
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
            type: "PLACE_PIECE",
            roomId,
            pieceId: candidate.pieceId,
            rotation: candidate.rotation,
            flip: candidate.flip,
            originX: candidate.originX,
            originY: candidate.originY
          }));
        } else {
          setTimeout(() => {
            if (!gameFinished && sock.readyState === 1 && roomId) {
              sock.send(JSON.stringify({ type: "PASS_TURN", roomId }));
            }
          }, 500);
        }
      }, thinkDelayMs);
    };
    sock.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data));
        onRoomJoinedOrCreated(msg);
        switch (msg.type) {
          case "ROOM_CREATED":
          case "ROOM_JOINED":
            state = msg.state;
            scheduleTurn();
            break;
          case "ROOM_STATE_SYNC":
            state = msg.state;
            scheduleTurn();
            break;
          case "MOVE_ACCEPTED":
            if (pendingMoveAt !== null && msg.move.playerId === getPlayerId()) {
              crossNodeMoveRttMs.add(Date.now() - pendingMoveAt);
              pendingMoveAt = null;
            }
            state = msg.state;
            scheduleTurn();
            break;
          case "GAME_OVER":
            if (!gameFinished) {
              gameFinished = true;
              crossNodeGamesCompleted.add(1);
            }
            hostSock.close(1e3, "Match finished");
            joinerSock?.close(1e3, "Match finished");
            break;
          case "ERROR":
            crossNodeErrors.add(1);
            if (msg.code === "ROOM_NOT_FOUND" && joinStartedAt > 0) {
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
      type: "CREATE_ROOM",
      playerName: `host-${vuId}-${iterId}`
    }));
  };
  setupPlayerLoop(
    hostSock,
    () => hostPlayerId,
    (msg) => {
      if (msg.type === "ROOM_CREATED") {
        roomId = msg.roomId;
        hostPlayerId = msg.playerId;
        joinerSock = new WebSocket(url);
        setupPlayerLoop(
          joinerSock,
          () => joinerPlayerId,
          (jMsg) => {
            if (jMsg.type === "ROOM_JOINED") {
              joinerPlayerId = jMsg.playerId;
              if (joinStartedAt > 0) {
                crossNodeJoinDurationMs.add(Date.now() - joinStartedAt);
                crossNodeJoinSuccess.add(1);
                joinStartedAt = 0;
              }
              check(jMsg, { "Joiner entered same room": (m) => m.roomId === roomId });
              setTimeout(() => {
                if (hostSock.readyState === 1 && roomId) {
                  hostSock.send(JSON.stringify({ type: "START_GAME", roomId }));
                }
              }, 100);
            }
          }
        );
        joinerSock.onopen = () => {
          joinStartedAt = Date.now();
          joinerSock?.send(JSON.stringify({
            type: "JOIN_ROOM",
            roomId: msg.roomId,
            playerName: `join-${vuId}-${iterId}`
          }));
        };
      }
    }
  );
}
export {
  crossNodeErrors,
  crossNodeGamesCompleted,
  crossNodeJoinDurationMs,
  crossNodeJoinSuccess,
  crossNodeMoveRttMs,
  k6_cross_node_default as default,
  options
};
