import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sliMetrics } from '../server/src/sliMetrics.ts';

function parsePrometheusMetrics(text: string): Map<string, number> {
  const values = new Map<string, number>();
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const spaceIdx = line.lastIndexOf(' ');
    if (spaceIdx === -1) continue;
    const key = line.slice(0, spaceIdx);
    const val = Number(line.slice(spaceIdx + 1));
    values.set(key, val);
  }
  return values;
}

describe('server/sliMetrics', () => {
  it('records cumulative histogram buckets with exact SLO boundary inclusion', () => {
    const before = parsePrometheusMetrics(sliMetrics.toPrometheusText());

    // SLI-2: Join Speed (SLO threshold le="1000")
    sliMetrics.recordJoinDuration(1000);
    sliMetrics.recordJoinDuration(1001);
    // SLI-3: Move Speed (SLO threshold le="200")
    sliMetrics.recordMoveDuration(200);
    sliMetrics.recordMoveDuration(201);
    // SLI-6: Pages Speed (SLO threshold le="1000")
    sliMetrics.recordPageDuration(1000);
    sliMetrics.recordPageDuration(1500);

    // Invalid observations must be ignored
    sliMetrics.recordJoinDuration(-5);
    sliMetrics.recordMoveDuration(Number.NaN);
    sliMetrics.recordPageDuration(Number.POSITIVE_INFINITY);

    const after = parsePrometheusMetrics(sliMetrics.toPrometheusText());
    const delta = (key: string) => (after.get(key) ?? 0) - (before.get(key) ?? 0);

    assert.equal(delta('blokus_join_duration_ms_bucket{le="1000"}'), 1);
    assert.equal(delta('blokus_join_duration_ms_bucket{le="2000"}'), 2);
    assert.equal(delta('blokus_join_duration_ms_bucket{le="+Inf"}'), 2);
    assert.equal(delta('blokus_join_duration_ms_count'), 2);
    assert.equal(delta('blokus_join_duration_ms_sum'), 2001);

    assert.equal(delta('blokus_move_duration_ms_bucket{le="200"}'), 1);
    assert.equal(delta('blokus_move_duration_ms_bucket{le="250"}'), 2);
    assert.equal(delta('blokus_move_duration_ms_count'), 2);
    assert.equal(delta('blokus_move_duration_ms_sum'), 401);

    assert.equal(delta('blokus_page_response_ms_bucket{le="1000"}'), 1);
    assert.equal(delta('blokus_page_response_ms_bucket{le="2000"}'), 2);
    assert.equal(delta('blokus_page_response_ms_count'), 2);
    assert.equal(delta('blokus_page_response_ms_sum'), 2500);
  });

  it('tracks SLI-4 and SLI-5 counters and emits valid Prometheus headers', () => {
    const before = parsePrometheusMetrics(sliMetrics.toPrometheusText());

    sliMetrics.recordMoveAccepted();
    sliMetrics.recordMoveAccepted();
    sliMetrics.recordMoveRejected();
    sliMetrics.recordPlayerEnteredMatch();
    sliMetrics.recordUnexpectedDisconnect();

    const text = sliMetrics.toPrometheusText();
    const after = parsePrometheusMetrics(text);
    const delta = (key: string) => (after.get(key) ?? 0) - (before.get(key) ?? 0);

    assert.equal(delta('blokus_moves_accepted_total'), 2);
    assert.equal(delta('blokus_moves_rejected_total'), 1);
    assert.equal(delta('blokus_players_entered_match_total'), 1);
    assert.equal(delta('blokus_unexpected_disconnects_total'), 1);

    assert.match(text, /# TYPE blokus_join_duration_ms histogram/);
    assert.match(text, /# TYPE blokus_move_duration_ms histogram/);
    assert.match(text, /# TYPE blokus_page_response_ms histogram/);
    assert.match(text, /# TYPE blokus_moves_accepted_total counter/);
    assert.match(text, /# TYPE blokus_unexpected_disconnects_total counter/);
  });

  it('maintains cumulative bucket monotonicity across zero, decimal, and >15s values', () => {
    const before = parsePrometheusMetrics(sliMetrics.toPrometheusText());

    sliMetrics.recordJoinDuration(0);
    sliMetrics.recordJoinDuration(20000);
    sliMetrics.recordMoveDuration(199.9);
    sliMetrics.recordMoveDuration(200.1);

    const after = parsePrometheusMetrics(sliMetrics.toPrometheusText());
    const delta = (key: string) => (after.get(key) ?? 0) - (before.get(key) ?? 0);

    const joinBuckets = ['100', '250', '500', '1000', '2000', '5000', '10000', '15000', '+Inf'];
    let prev = 0;
    for (const le of joinBuckets) {
      const count = delta(`blokus_join_duration_ms_bucket{le="${le}"}`);
      assert.equal(count >= prev, true, `join bucket le=${le} must be monotonic`);
      prev = count;
    }
    assert.equal(delta('blokus_join_duration_ms_bucket{le="15000"}'), 1);
    assert.equal(delta('blokus_join_duration_ms_bucket{le="+Inf"}'), 2);
    assert.equal(delta('blokus_join_duration_ms_sum'), 20000);

    assert.equal(delta('blokus_move_duration_ms_bucket{le="200"}'), 1);
    assert.equal(delta('blokus_move_duration_ms_bucket{le="250"}'), 2);
  });
});
