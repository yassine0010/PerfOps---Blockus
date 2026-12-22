import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL_PIECE_IDS,
  BOARD_SIZE,
  PIECES,
  PLAYER_COLORS,
  STARTING_CORNERS,
  createEmptyBoard,
  findBotLegalMove,
  findFirstLegalMove,
  flipMatrix,
  getPieceAbsoluteCoords,
  getShapeCells,
  isValidPlacement,
  rotateMatrix,
  sanitizeDisplayText,
} from '../shared/index.ts';

describe('shared/pieces', () => {
  it('defines all 21 unique Blokus polyominoes totaling 89 squares', () => {
    assert.equal(ALL_PIECE_IDS.length, 21);
    assert.equal(new Set(ALL_PIECE_IDS).size, 21);

    let totalSquares = 0;
    for (const id of ALL_PIECE_IDS) {
      const piece = PIECES[id];
      assert.equal(piece.id, id);
      const cells = getShapeCells(piece.shape);
      assert.equal(cells.length, piece.size, `${id} shape cell count must match size`);
      totalSquares += piece.size;
    }
    assert.equal(totalSquares, 89);
  });
});

describe('shared/board', () => {
  it('creates an independent 20x20 null board', () => {
    const board = createEmptyBoard();
    assert.equal(board.length, BOARD_SIZE);
    assert.equal(board.every((row) => row.length === BOARD_SIZE && row.every((c) => c === null)), true);

    board[0][0] = 'BLUE';
    assert.equal(board[1][0], null);
  });

  it('rotates and flips shapes while preserving cell count', () => {
    const lShape = PIECES.L4.shape; // [[1,0],[1,0],[1,1]]
    const rot90 = rotateMatrix(lShape, 90);
    assert.deepEqual(rot90, [
      [1, 1, 1],
      [1, 0, 0],
    ]);
    assert.deepEqual(rotateMatrix(lShape, 360), lShape);
    assert.deepEqual(rotateMatrix(lShape, -90), rotateMatrix(lShape, 270));

    const flipped = flipMatrix(lShape, true);
    assert.deepEqual(flipped, [
      [0, 1],
      [0, 1],
      [1, 1],
    ]);
  });

  it('computes cached piece absolute coordinates independently per call', () => {
    const shape = PIECES.V3.shape;
    const coordsA = getPieceAbsoluteCoords(shape, 0, false, 2, 3);
    const coordsB = getPieceAbsoluteCoords(shape, 0, false, 5, 7);
    assert.deepEqual(coordsA, [[2, 3], [2, 4], [3, 4]]);
    assert.deepEqual(coordsB, [[5, 7], [5, 8], [6, 8]]);
  });

  it('sanitizes HTML tags, trims whitespace, caps length, and uses fallback when empty', () => {
    assert.equal(sanitizeDisplayText('  <b>Alice</b>  ', 15, 'Player'), 'Alice');
    assert.equal(sanitizeDisplayText('<script></script>', 15, 'Player'), 'Player');
    assert.equal(sanitizeDisplayText('   \t\n  ', 15, 'Player'), 'Player');
    assert.equal(sanitizeDisplayText('Alice', 0, 'Fallback'), 'Fallback');
    assert.equal(sanitizeDisplayText('Alice', -5, 'Fallback'), 'Fallback');
    assert.equal(sanitizeDisplayText('LongPlayerName12345', 10, 'Player'), 'LongPlayer');
    assert.equal(sanitizeDisplayText(12345, 15, 'Fallback'), 'Fallback');
    assert.equal(sanitizeDisplayText(null, 15, 'Fallback'), 'Fallback');
  });
});

describe('shared/validator', () => {
  it('enforces starting corner rule on each color first move', () => {
    const board = createEmptyBoard();

    for (const color of PLAYER_COLORS) {
      const [cx, cy] = STARTING_CORNERS[color];
      const valid = isValidPlacement(board, [[cx, cy]], color, true);
      assert.equal(valid.valid, true, `${color} starting corner (${cx}, ${cy}) should be valid`);

      const offCornerX = cx === 0 ? 1 : cx - 1;
      const invalid = isValidPlacement(board, [[offCornerX, cy]], color, true);
      assert.equal(invalid.valid, false);
      assert.match(invalid.reason || '', /starting corner/i);
    }
  });

  it('rejects empty, out-of-bounds, and occupied coordinates', () => {
    const board = createEmptyBoard();
    board[0][0] = 'YELLOW';

    assert.equal(isValidPlacement(board, [], 'BLUE', true).valid, false);

    const oob = isValidPlacement(board, [[-1, 0]], 'YELLOW', true);
    assert.equal(oob.valid, false);
    assert.match(oob.reason || '', /out of bounds/i);

    const occupied = isValidPlacement(board, [[0, 0]], 'YELLOW', true);
    assert.equal(occupied.valid, false);
    assert.match(occupied.reason || '', /already occupied/i);
  });

  it('requires diagonal same-color corner contact and forbids orthogonal same-color edges after first move', () => {
    const board = createEmptyBoard();
    board[0][0] = 'YELLOW';
    board[0][1] = 'RED'; // (1, 0): opposing color orthogonally adjacent to (1, 1) is allowed

    // Diagonal corner contact at (1, 1) with adjacent RED at (1, 0)
    const valid = isValidPlacement(board, [[1, 1]], 'YELLOW', false);
    assert.equal(valid.valid, true);

    // Orthogonal edge contact with YELLOW at (0, 0) from (0, 1) is forbidden
    const edgeTouch = isValidPlacement(board, [[0, 1]], 'YELLOW', false);
    assert.equal(edgeTouch.valid, false);
    assert.match(edgeTouch.reason || '', /along edges/i);

    // Disconnected placement with no diagonal corner contact
    const noCorner = isValidPlacement(board, [[5, 5]], 'YELLOW', false);
    assert.equal(noCorner.valid, false);
    assert.match(noCorner.reason || '', /corner-to-corner/i);
  });

  it('finds legal moves and prioritizes largest pieces for bots', () => {
    const board = createEmptyBoard();
    const first = findFirstLegalMove(board, ['O1', 'I2'], 'YELLOW', true);
    assert.ok(first);
    assert.equal(isValidPlacement(board, first.coords, 'YELLOW', true).valid, true);

    const botFirst = findBotLegalMove(board, ['O1', 'I5'], 'YELLOW', true);
    assert.ok(botFirst);
    assert.equal(botFirst.pieceId, 'I5');
    assert.equal(isValidPlacement(board, botFirst.coords, 'YELLOW', true).valid, true);

    // Block YELLOW starting corner -> no legal first move exists
    board[0][0] = 'RED';
    assert.equal(findFirstLegalMove(board, ['O1'], 'YELLOW', true), null);

    // Subsequent move with all diagonal corners blocked -> returns null
    const blockedBoard = createEmptyBoard();
    blockedBoard[0][0] = 'YELLOW';
    blockedBoard[1][1] = 'BLUE';
    assert.equal(findFirstLegalMove(blockedBoard, ['O1'], 'YELLOW', false), null);
  });

  it('handles rotated/flipped multi-cell pentominoes, edge overhangs, and solver fallbacks', () => {
    const board = createEmptyBoard();
    board[0][0] = 'YELLOW';

    // Rotated/flipped F5 touching YELLOW diagonally at (1, 1) without touching (1, 0) or (0, 1)
    const f5Coords = getPieceAbsoluteCoords(PIECES.F5.shape, 90, true, 1, 0);
    assert.equal(isValidPlacement(board, f5Coords, 'YELLOW', false).valid, true);

    // Multi-cell piece where one cell connects diagonally at (1, 1) but another touches (0, 1) edge
    const mixedViolation = isValidPlacement(board, [[0, 1], [1, 1]], 'YELLOW', false);
    assert.equal(mixedViolation.valid, false);
    assert.match(mixedViolation.reason || '', /along edges/i);

    // Multi-cell piece overhanging bottom-right edge of 20x20 board
    const overhang = getPieceAbsoluteCoords(PIECES.I5.shape, 0, false, 16, 19);
    const oob = isValidPlacement(board, overhang, 'GREEN', true);
    assert.equal(oob.valid, false);
    assert.match(oob.reason || '', /out of bounds/i);

    // Tight late-game spot around (1, 1): I5 cannot fit if (2, 1) & (1, 2) are blocked, so solver picks O1
    const tightBoard = createEmptyBoard();
    tightBoard[0][0] = 'YELLOW';
    tightBoard[1][2] = 'BLUE';
    tightBoard[2][1] = 'BLUE';
    const fallback = findBotLegalMove(tightBoard, ['I5', 'O1'], 'YELLOW', false);
    assert.ok(fallback);
    assert.equal(fallback.pieceId, 'O1');
    assert.deepEqual(fallback.coords, [[1, 1]]);
  });
});
