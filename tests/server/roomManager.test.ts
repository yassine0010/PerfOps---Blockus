import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RoomManager, type RoomRegistry } from '../../server/src/roomManager.ts';

function createMockRegistry(collideCount = 0): {
  registry: RoomRegistry;
  claimed: string[];
  refreshed: string[];
  released: string[];
} {
  let collisionsRemaining = collideCount;
  const claimed: string[] = [];
  const refreshed: string[] = [];
  const released: string[] = [];
  return {
    claimed,
    refreshed,
    released,
    registry: {
      claimRoom: async (roomId: string) => {
        if (collisionsRemaining > 0) {
          collisionsRemaining--;
          return false;
        }
        claimed.push(roomId);
        return true;
      },
      refreshRoom: (roomId: string) => {
        refreshed.push(roomId);
      },
      releaseRoom: (roomId: string) => {
        released.push(roomId);
      },
    },
  };
}

describe('server/roomManager', () => {
  it('creates rooms with unique 6-char codes and supports case-insensitive lookup', async () => {
    const mock = createMockRegistry(2);
    const mgr = new RoomManager(mock.registry);

    try {
      const r1 = mgr.createRoom();
      assert.match(r1.roomId, /^[A-Z0-9]{6}$/);
      assert.equal(mgr.getRoom(r1.roomId.toLowerCase()), r1);
      assert.deepEqual(mock.refreshed, [r1.roomId]);

      const r2 = await mgr.createRoomAsync();
      assert.match(r2.roomId, /^[A-Z0-9]{6}$/);
      assert.notEqual(r2.roomId, r1.roomId);
      assert.deepEqual(mock.claimed, [r2.roomId]);
    } finally {
      mgr.shutdown();
    }
  });

  it('tracks sessions, expires after 24h, and cleans up on player/room removal', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
    t.mock.timers.setTime(1_000_000);

    const mock = createMockRegistry();
    const mgr = new RoomManager(mock.registry);
    try {
      const room = mgr.createRoom();
      room.addPlayer('P1', true);
      room.addPlayer('P2', false);
      room.startGame(); // Keep room IN_PROGRESS so cleanup sweep doesn't expire it during 24h session test
      mgr.registerSession('tok_1', room.roomId, 'p_1');
      mgr.registerSession('tok_2', room.roomId, 'p_2');

      assert.deepEqual(mgr.getSession('tok_1'), { roomId: room.roomId, playerId: 'p_1' });

      mgr.removePlayerSessions(room.roomId, 'p_1');
      assert.equal(mgr.getSession('tok_1'), undefined);
      assert.deepEqual(mgr.getSession('tok_2'), { roomId: room.roomId, playerId: 'p_2' });

      // Advance > 24h -> session expires
      t.mock.timers.tick(24 * 60 * 60 * 1000 + 1000);
      assert.equal(mgr.getSession('tok_2'), undefined);

      mgr.removeRoom(room.roomId);
      assert.equal(mgr.getRoom(room.roomId), undefined);
      assert.deepEqual(mock.released, [room.roomId]);
    } finally {
      mgr.shutdown();
    }
  });

  it('sweeps idle WAITING, stale FINISHED, and bot-only rooms while keeping active rooms', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] });
    t.mock.timers.setTime(10_000_000);

    const mock = createMockRegistry();
    const mgr = new RoomManager(mock.registry);

    try {
      const idleWaiting = mgr.createRoom();
      idleWaiting.addPlayer('IdleHost', true);

      const botOnly = mgr.createRoom();
      botOnly.addBot('OnlyBot');

      const activeGame = mgr.createRoom();
      activeGame.addPlayer('H1', true);
      activeGame.addPlayer('H2', false);
      activeGame.startGame();

      assert.deepEqual(mgr.getRoomStatusCounts(), {
        WAITING: 2,
        IN_PROGRESS: 1,
        FINISHED: 0,
      });

      // After 1 minute: botOnly room is removed, activeGame + recent waiting stay
      t.mock.timers.tick(60_000);
      assert.equal(mgr.getRoom(botOnly.roomId), undefined);
      assert.ok(mgr.getRoom(idleWaiting.roomId));
      assert.ok(mgr.getRoom(activeGame.roomId));

      // Advance past 30m idle WAITING TTL -> idleWaiting is cleaned up, activeGame remains
      t.mock.timers.tick(30 * 60 * 1000);
      assert.equal(mgr.getRoom(idleWaiting.roomId), undefined);
      assert.ok(mgr.getRoom(activeGame.roomId));
    } finally {
      mgr.shutdown();
    }
  });
});
