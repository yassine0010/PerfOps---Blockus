import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cpuProfiler } from '../server/src/profiler.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROFILES_DIR = path.resolve(__dirname, '..', 'profiles');
const TEMP_PROFILE_NAME = 'unit-test-profiler.cpuprofile';
const TEMP_PROFILE_PATH = path.join(PROFILES_DIR, TEMP_PROFILE_NAME);

afterEach(async () => {
  if (cpuProfiler.getStatus().isProfiling) {
    await cpuProfiler.stop(TEMP_PROFILE_NAME).catch(() => {});
  }
  if (fs.existsSync(TEMP_PROFILE_PATH)) {
    fs.unlinkSync(TEMP_PROFILE_PATH);
  }
});

describe('server/profiler', () => {
  it('reports inactive status initially and returns failure when stopping while inactive', async () => {
    assert.deepEqual(cpuProfiler.getStatus(), {
      isProfiling: false,
      startedAt: 0,
      durationMs: 0,
    });

    const res = await cpuProfiler.stop(TEMP_PROFILE_NAME);
    assert.equal(res.success, false);
    assert.equal(res.filepath, '');
  });

  it('validates filename, prevents concurrent duplicate starts, and writes valid CPU profile JSON', async () => {
    const start1 = await cpuProfiler.start();
    assert.equal(start1.success, true);

    const start2 = await cpuProfiler.start();
    assert.equal(start2.success, true);
    assert.match(start2.message, /already active/i);
    assert.equal(cpuProfiler.getStatus().isProfiling, true);

    // Invalid characters rejected without losing active session
    await assert.rejects(() => cpuProfiler.stop('bad name?.cpuprofile'), /Invalid profile filename/);

    const stopRes = await cpuProfiler.stop(TEMP_PROFILE_NAME);
    assert.equal(stopRes.success, true);
    assert.equal(stopRes.filepath, TEMP_PROFILE_PATH);
    assert.equal(cpuProfiler.getStatus().isProfiling, false);

    const parsed = JSON.parse(fs.readFileSync(TEMP_PROFILE_PATH, 'utf8'));
    assert.equal(Array.isArray(parsed.nodes), true);
  });
});
