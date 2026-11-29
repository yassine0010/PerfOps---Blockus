"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isValidPlacement = isValidPlacement;
exports.findFirstLegalMove = findFirstLegalMove;
exports.findBotLegalMove = findBotLegalMove;
const board_ts_1 = require("./board.js");
const pieces_ts_1 = require("./pieces.js");
function isValidPlacement(board, coords, color, isFirstMove) {
    if (coords.length === 0) {
        return { valid: false, reason: 'Empty piece coordinates' };
    }
    // 1. In-bounds check
    for (const [x, y] of coords) {
        if (x < 0 || x >= board_ts_1.BOARD_SIZE || y < 0 || y >= board_ts_1.BOARD_SIZE) {
            return { valid: false, reason: `Cell (${x}, ${y}) is out of bounds` };
        }
    }
    // 2. Cell vacancy check
    for (const [x, y] of coords) {
        if (board[y][x] !== null) {
            return { valid: false, reason: `Cell (${x}, ${y}) is already occupied` };
        }
    }
    // 3. First-move corner check
    if (isFirstMove) {
        const [startX, startY] = board_ts_1.STARTING_CORNERS[color];
        const touchesStart = coords.some(([x, y]) => x === startX && y === startY);
        if (!touchesStart) {
            return {
                valid: false,
                reason: `First move must cover your starting corner (${startX}, ${startY})`
            };
        }
        return { valid: true };
    }
    // 4. Edge-collision check (Must NOT touch same color on edges)
    const orthogonalOffsets = [
        [0, -1],
        [0, 1],
        [-1, 0],
        [1, 0]
    ];
    for (const [x, y] of coords) {
        for (const [dx, dy] of orthogonalOffsets) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx >= 0 && nx < board_ts_1.BOARD_SIZE && ny >= 0 && ny < board_ts_1.BOARD_SIZE) {
                if (board[ny][nx] === color) {
                    return {
                        valid: false,
                        reason: `Pieces cannot touch existing ${color} pieces along edges`
                    };
                }
            }
        }
    }
    // 5. Corner-connectivity check (MUST touch >= 1 corner of same color)
    const diagonalOffsets = [
        [-1, -1],
        [1, -1],
        [-1, 1],
        [1, 1]
    ];
    let touchesFriendlyCorner = false;
    for (const [x, y] of coords) {
        for (const [dx, dy] of diagonalOffsets) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx >= 0 && nx < board_ts_1.BOARD_SIZE && ny >= 0 && ny < board_ts_1.BOARD_SIZE) {
                if (board[ny][nx] === color) {
                    touchesFriendlyCorner = true;
                    break;
                }
            }
        }
        if (touchesFriendlyCorner)
            break;
    }
    if (!touchesFriendlyCorner) {
        return {
            valid: false,
            reason: `Move must connect corner-to-corner with at least one existing ${color} piece`
        };
    }
    return { valid: true };
}
const UNIQUE_ORIENTATIONS = (() => {
    const map = new Map();
    const rotations = [0, 90, 180, 270];
    const flips = [false, true];
    for (const pieceId of Object.keys(pieces_ts_1.PIECES)) {
        const piece = pieces_ts_1.PIECES[pieceId];
        const seenSignatures = new Set();
        const list = [];
        for (const flip of flips) {
            for (const rot of rotations) {
                const transformed = (0, board_ts_1.transformShape)(piece.shape, rot, flip);
                const cells = (0, board_ts_1.getShapeCells)(transformed);
                // Canonical signature handles identical orientations produced by symmetry
                const signature = cells.map(([dx, dy]) => `${dx},${dy}`).join(';');
                if (seenSignatures.has(signature))
                    continue;
                seenSignatures.add(signature);
                let minDx = board_ts_1.BOARD_SIZE, minDy = board_ts_1.BOARD_SIZE, maxDx = 0, maxDy = 0;
                for (const [dx, dy] of cells) {
                    if (dx < minDx)
                        minDx = dx;
                    if (dy < minDy)
                        minDy = dy;
                    if (dx > maxDx)
                        maxDx = dx;
                    if (dy > maxDy)
                        maxDy = dy;
                }
                list.push({ rotation: rot, flip, cells, minDx, minDy, maxDx, maxDy });
            }
        }
        map.set(pieceId, list);
    }
    return map;
})();
// Module-level scratch buffers reused across synchronous findLegalMoveInternal() calls.
const SCRATCH_FORBIDDEN = new Uint8Array(board_ts_1.BOARD_SIZE * board_ts_1.BOARD_SIZE);
const SCRATCH_SEEN = new Uint8Array(board_ts_1.BOARD_SIZE * board_ts_1.BOARD_SIZE);
const SCRATCH_TESTED = new Uint8Array(board_ts_1.BOARD_SIZE * board_ts_1.BOARD_SIZE);
const DIAGONAL_OFFSETS = [[-1, -1], [1, -1], [-1, 1], [1, 1]];
function findLegalMoveInternal(board, remainingPieces, color, isFirstMove, preferLargest) {
    if (remainingPieces.length === 0)
        return null;
    // Build flat 20x20 forbidden-cell lookup: occupied OR orthogonally adjacent to same color
    const forbidden = SCRATCH_FORBIDDEN;
    forbidden.fill(0);
    for (let y = 0; y < board_ts_1.BOARD_SIZE; y++) {
        const row = board[y];
        const rowOffset = y * board_ts_1.BOARD_SIZE;
        for (let x = 0; x < board_ts_1.BOARD_SIZE; x++) {
            const cell = row[x];
            if (cell !== null) {
                forbidden[rowOffset + x] = 1;
                if (!isFirstMove && cell === color) {
                    if (x > 0)
                        forbidden[rowOffset + x - 1] = 1;
                    if (x + 1 < board_ts_1.BOARD_SIZE)
                        forbidden[rowOffset + x + 1] = 1;
                    if (y > 0)
                        forbidden[rowOffset - board_ts_1.BOARD_SIZE + x] = 1;
                    if (y + 1 < board_ts_1.BOARD_SIZE)
                        forbidden[rowOffset + board_ts_1.BOARD_SIZE + x] = 1;
                }
            }
        }
    }
    let candidateTargets = null;
    if (isFirstMove) {
        const [cornerX, cornerY] = board_ts_1.STARTING_CORNERS[color];
        if (forbidden[cornerY * board_ts_1.BOARD_SIZE + cornerX])
            return null;
        candidateTargets = [[cornerX, cornerY]];
    }
    else {
        candidateTargets = [];
        const seen = SCRATCH_SEEN;
        seen.fill(0);
        for (let y = 0; y < board_ts_1.BOARD_SIZE; y++) {
            const row = board[y];
            for (let x = 0; x < board_ts_1.BOARD_SIZE; x++) {
                if (row[x] === color) {
                    for (const [dx, dy] of DIAGONAL_OFFSETS) {
                        const nx = x + dx;
                        const ny = y + dy;
                        if (nx >= 0 && nx < board_ts_1.BOARD_SIZE && ny >= 0 && ny < board_ts_1.BOARD_SIZE) {
                            const key = ny * board_ts_1.BOARD_SIZE + nx;
                            if (!seen[key] && !forbidden[key]) {
                                seen[key] = 1;
                                candidateTargets.push([nx, ny]);
                            }
                        }
                    }
                }
            }
        }
        if (candidateTargets.length === 0)
            return null;
    }
    const orderedPieces = preferLargest
        ? [...remainingPieces].sort((a, b) => (pieces_ts_1.PIECES[b]?.size || 0) - (pieces_ts_1.PIECES[a]?.size || 0))
        : remainingPieces;
    const tested = SCRATCH_TESTED;
    for (const pieceId of orderedPieces) {
        const orientations = UNIQUE_ORIENTATIONS.get(pieceId);
        if (!orientations)
            continue;
        for (const orient of orientations) {
            const { rotation, flip, cells, minDx, minDy, maxDx, maxDy } = orient;
            const minOx = -minDx;
            const minOy = -minDy;
            const limitX = board_ts_1.BOARD_SIZE - maxDx;
            const limitY = board_ts_1.BOARD_SIZE - maxDy;
            tested.fill(0);
            for (const [tx, ty] of candidateTargets) {
                for (const [dx, dy] of cells) {
                    const ox = tx - dx;
                    const oy = ty - dy;
                    if (ox < minOx || ox >= limitX || oy < minOy || oy >= limitY)
                        continue;
                    const originKey = oy * board_ts_1.BOARD_SIZE + ox;
                    if (tested[originKey])
                        continue;
                    tested[originKey] = 1;
                    let blocked = false;
                    for (let i = 0; i < cells.length; i++) {
                        const [cx, cy] = cells[i];
                        if (forbidden[(oy + cy) * board_ts_1.BOARD_SIZE + (ox + cx)]) {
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
/**
 * Checks if the player has at least one valid move remaining on the board.
 * Uses deduplicated piece orientations (91 unique) and a flat 400-cell
 * occupancy/orthogonal bitmask to eliminate inner-loop allocations.
 */
function findFirstLegalMove(board, remainingPieces, color, isFirstMove) {
    return findLegalMoveInternal(board, remainingPieces, color, isFirstMove, false);
}
/**
 * Finds a legal move prioritizing larger pieces first (pentominoes -> monomino),
 * saving smaller flexible pieces for late-game tight spots.
 */
function findBotLegalMove(board, remainingPieces, color, isFirstMove) {
    return findLegalMoveInternal(board, remainingPieces, color, isFirstMove, true);
}
