import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { customMetrics } from '../../server/src/customMetrics.ts';

function parsePrometheusMap(text: string): Map<string, number> {
  const map = new Map<string, number>();
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const idx = line.lastIndexOf(' ');
    if (idx !== -1) map.set(line.slice(0, idx), Number(line.slice(idx + 1)));
  }
  return map;
}

describe('server/customMetrics', () => {
  it('normalizes WebSocket close codes and rejection reasons into bounded label allowlists', async () => {
    const before = parsePrometheusMap(await customMetrics.toPrometheusText());

    customMetrics.recordWsDisconnect(1008);
    customMetrics.recordWsDisconnect(9999); // unknown -> 'other'
    customMetrics.recordWsDisconnect(0);    // fallback -> '1000'

    customMetrics.recordMoveRejectedReason('First move must cover your starting corner (0, 0)');
    customMetrics.recordMoveRejectedReason('Pieces cannot touch existing BLUE pieces along edges');
    customMetrics.recordMoveRejectedReason('Completely arbitrary unexpected message string');

    customMetrics.recordClientEvent({ type: 'ws_disconnect', code: 4999 }); // unknown -> 'other'
    customMetrics.recordClientEvent({ type: 'move_rejected', reason: 'Move submitted too quickly' });
    customMetrics.recordClientEvent({ type: 'messages_received', count: 50000 }); // clamped to 10000
    customMetrics.recordClientEvent({ type: 'messages_received', count: -10 });   // ignored

    const text = await customMetrics.toPrometheusText();
    const after = parsePrometheusMap(text);
    const delta = (key: string) => (after.get(key) ?? 0) - (before.get(key) ?? 0);

    assert.equal(delta('blokus_ws_disconnects_total{code="1008"}'), 1);
    assert.equal(delta('blokus_ws_disconnects_total{code="other"}'), 1);
    assert.equal(delta('blokus_ws_disconnects_total{code="1000"}'), 1);
    assert.equal(text.includes('code="9999"'), false);

    assert.equal(delta('blokus_moves_rejected_by_reason_total{reason="starting_corner"}'), 1);
    assert.equal(delta('blokus_moves_rejected_by_reason_total{reason="touching_edge"}'), 1);
    assert.equal(delta('blokus_moves_rejected_by_reason_total{reason="illegal_placement"}'), 1);
    assert.equal(text.includes('unexpected message'), false);

    assert.equal(delta('blokus_client_ws_disconnects_total{code="other"}'), 1);
    assert.equal(delta('blokus_client_moves_rejected_total{reason="anti_replay"}'), 1);
    assert.equal(delta('blokus_client_messages_received_total'), 10000);
  });

  it('tracks active rooms gauge and clamps negative bufferedAmount to zero', async () => {
    customMetrics.setActiveRooms({ WAITING: 2, IN_PROGRESS: 3, FINISHED: 1 });
    customMetrics.setWsBufferedAmount(-500);

    const after = parsePrometheusMap(await customMetrics.toPrometheusText());
    assert.equal(after.get('blokus_active_rooms{status="WAITING"}'), 2);
    assert.equal(after.get('blokus_active_rooms{status="IN_PROGRESS"}'), 3);
    assert.equal(after.get('blokus_active_rooms{status="FINISHED"}'), 1);
    assert.equal(after.get('blokus_ws_buffered_amount_bytes'), 0);
  });
});
