import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import { createRequire } from 'node:module';
import os from 'os';
import path from 'path';
import { createUserStore } from '../../server/src/userStore.ts';

const require = createRequire(import.meta.url);
const Database = require('../../server/node_modules/better-sqlite3');

describe('server/userStore', () => {
  it('validates registration inputs, hashes with scrypt, and prevents duplicate usernames', async () => {
    const store = createUserStore(':memory:');
    try {
      const badName = await store.register('ab', 'secret123');
      assert.equal(badName.success, false);
      assert.equal(badName.statusCode, 400);

      const badChars = await store.register('bad-user!', 'secret123');
      assert.equal(badChars.success, false);
      assert.equal(badChars.statusCode, 400);

      const badPw = await store.register('valid_user', '123');
      assert.equal(badPw.success, false);
      assert.equal(badPw.statusCode, 400);

      const ok = await store.register('  Alice_01 ', 'secret123', '<b>Alice</b>');
      assert.equal(ok.success, true);
      assert.ok(ok.token);
      assert.equal(ok.user?.username, 'alice_01');
      assert.equal(ok.user?.displayName, 'Alice');

      const dup = await store.register('ALICE_01', 'other123');
      assert.equal(dup.success, false);
      assert.equal(dup.statusCode, 409);
    } finally {
      store.close();
    }
  });

  it('authenticates, revokes tokens on logout, prunes expired tokens, and upgrades legacy SHA-256 hashes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blokus-ustore-'));
    const dbFile = path.join(tmpDir, 'test.db');
    const store = createUserStore(dbFile);

    try {
      const reg = await store.register('bob_01', 'password123');
      assert.equal(reg.success, true);
      assert.equal(store.getUserByToken(reg.token!)?.username, 'bob_01');

      const badLogin = await store.login('bob_01', 'wrong');
      assert.equal(badLogin.success, false);
      assert.equal(badLogin.statusCode, 401);

      store.logout(reg.token!);
      assert.equal(store.getUserByToken(reg.token!), null);

      // Inject a legacy SHA-256 user and an expired auth token directly to test upgrade & sweep
      const rawDb = new Database(dbFile);
      const legacyHash = crypto.createHash('sha256').update('legacy_pw_blokus_salt').digest('hex');
      rawDb
        .prepare(
          `INSERT INTO users (id, username, password_hash, display_name, avatar_seed, created_at) VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run('u_legacy', 'legacy_user', legacyHash, 'Legacy', 'Legacy', Date.now());
      rawDb
        .prepare(`INSERT INTO auth_tokens (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)`)
        .run('tok_expired', 'u_legacy', Date.now() - 5000, Date.now() - 1000);
      rawDb.close();

      assert.equal(store.getUserIdByToken('tok_expired'), null);

      const upgraded = await store.login('legacy_user', 'legacy_pw');
      assert.equal(upgraded.success, true);
      assert.ok(upgraded.token);

      const verifyDb = new Database(dbFile, { readonly: true });
      const row = verifyDb.prepare('SELECT password_hash FROM users WHERE id = ?').get('u_legacy') as {
        password_hash: string;
      };
      verifyDb.close();
      assert.match(row.password_hash, /^scrypt:/);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('records finished games transactionally, updates streaks/scores, and serves profile & leaderboard', async () => {
    const store = createUserStore(':memory:');
    try {
      const a = await store.register('player_a', 'pw1234', 'PlayerA');
      const b = await store.register('player_b', 'pw1234', 'PlayerB');
      const idA = a.user!.id;
      const idB = b.user!.id;

      // Match 1 (4P): A wins with +15 bonus, B finishes 2nd
      store.recordGame('ROOM01', [
        {
          userId: idA,
          playerName: 'PlayerA',
          color: 'BLUE',
          squaresRemaining: 0,
          squaresPlaced: 89,
          bonus: 15,
          netScore: -15,
          is2P: false,
          rank: 1,
          forfeited: false,
        },
        {
          userId: idB,
          playerName: 'PlayerB',
          color: 'YELLOW',
          squaresRemaining: 10,
          squaresPlaced: 79,
          bonus: 0,
          netScore: 10,
          is2P: false,
          rank: 2,
          forfeited: false,
        },
      ]);

      // Match 2 (2P): B wins, A forfeits
      store.recordGame('ROOM02', [
        {
          userId: idB,
          playerName: 'PlayerB',
          color: 'YELLOW',
          squaresRemaining: 4,
          squaresPlaced: 174,
          bonus: 0,
          netScore: 4,
          is2P: true,
          rank: 1,
          forfeited: false,
        },
        {
          userId: idA,
          playerName: 'PlayerA',
          color: 'BLUE',
          squaresRemaining: 999,
          squaresPlaced: 20,
          bonus: 0,
          netScore: 999,
          is2P: true,
          rank: 2,
          forfeited: true,
        },
      ]);

      const profA = store.getProfile(idA);
      assert.ok(profA);
      assert.equal(profA.user.stats.gamesPlayed, 2);
      assert.equal(profA.user.stats.gamesWon, 1);
      assert.equal(profA.user.stats.gamesLost, 1);
      assert.equal(profA.user.stats.bestScore, -15);
      assert.equal(profA.user.stats.winStreak, 1);
      assert.equal(profA.user.stats.currentStreak, 0);
      assert.equal(profA.recentGames.length, 2);
      assert.equal(profA.recentGames[0].players.length, 2);

      const profB = store.getProfile(idB);
      assert.equal(profB?.user.stats.bestScore, 2); // 2P comparable score: round(4/2) - 0
      assert.equal(profB?.user.stats.currentStreak, 1);

      const leaderboard = store.getLeaderboard(10);
      assert.equal(leaderboard.length, 2);
      assert.equal(leaderboard[0].winRate, 50);
    } finally {
      store.close();
    }
  });
});
