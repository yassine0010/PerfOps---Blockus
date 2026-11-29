"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.PLAYER_COLORS = exports.STARTING_CORNERS = exports.BOARD_SIZE = void 0;
exports.createEmptyBoard = createEmptyBoard;
exports.rotateMatrix = rotateMatrix;
exports.flipMatrix = flipMatrix;
exports.transformShape = transformShape;
exports.getShapeCells = getShapeCells;
exports.getPieceAbsoluteCoords = getPieceAbsoluteCoords;
exports.sanitizeDisplayText = sanitizeDisplayText;
exports.BOARD_SIZE = 20;
exports.STARTING_CORNERS = {
    YELLOW: [0, 0], // Top-Left
    RED: [19, 0], // Top-Right
    GREEN: [19, 19], // Bottom-Right
    BLUE: [0, 19] // Bottom-Left
};
exports.PLAYER_COLORS = ['BLUE', 'YELLOW', 'RED', 'GREEN'];
function createEmptyBoard() {
    const board = [];
    for (let y = 0; y < exports.BOARD_SIZE; y++) {
        const row = [];
        for (let x = 0; x < exports.BOARD_SIZE; x++) {
            row.push(null);
        }
        board.push(row);
    }
    return board;
}
function rotateMatrix(matrix, rotation) {
    const normalizedRot = ((rotation % 360) + 360) % 360;
    let result = matrix.map(row => [...row]);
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
    if (!flip)
        return matrix.map(row => [...row]);
    // Horizontal flip: mirror each row
    return matrix.map(row => [...row].reverse());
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
                cells.push([c, r]); // [deltaX, deltaY]
            }
        }
    }
    return cells;
}
// Cache transformed relative [dx, dy] cells per shape matrix across the 8 (flip, rotation) variants.
const shapeCellsCache = new WeakMap();
function getRelativeShapeCells(baseShape, rotation, flip) {
    const normalizedRot = ((rotation % 360) + 360) % 360;
    const step = Math.floor(normalizedRot / 90) % 4;
    const cacheIdx = (flip ? 4 : 0) + step;
    let variants = shapeCellsCache.get(baseShape);
    if (!variants) {
        variants = new Array(8);
        shapeCellsCache.set(baseShape, variants);
    }
    let cached = variants[cacheIdx];
    if (!cached) {
        const transformed = transformShape(baseShape, step * 90, flip);
        cached = getShapeCells(transformed);
        variants[cacheIdx] = cached;
    }
    return cached;
}
function getPieceAbsoluteCoords(baseShape, rotation, flip, originX, originY) {
    const relativeCells = getRelativeShapeCells(baseShape, rotation, flip);
    const coords = new Array(relativeCells.length);
    for (let i = 0; i < relativeCells.length; i++) {
        const [dx, dy] = relativeCells[i];
        coords[i] = [originX + dx, originY + dy];
    }
    return coords;
}
/**
 * Sanitizes user-supplied display text (player names, bot names, avatar seeds, chat messages)
 * by stripping HTML tags, trimming whitespace, enforcing max length, and falling back if empty.
 */
function sanitizeDisplayText(raw, maxLen, fallback) {
    const str = typeof raw === 'string' ? raw : '';
    return str.trim().replace(/<[^>]*>/g, '').substring(0, Math.max(0, maxLen)).trim() || fallback;
}
