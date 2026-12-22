import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  RemoteRoomSocket,
  WS_READY_CLOSED,
  WS_READY_OPEN,
  type ClusterEnvelope,
} from '../server/src/remoteRoomSocket.ts';

describe('server/remoteRoomSocket', () => {
  it('relays outbound payloads and close directives with isReplaced flag', () => {
    const relayed: Array<{ target: string; env: ClusterEnvelope }> = [];
    const closedConns: string[] = [];

    const sock = new RemoteRoomSocket(
      'node-3002',
      'conn_abc',
      (target, env) => relayed.push({ target, env }),
      (connId) => closedConns.push(connId)
    );

    assert.equal(sock.readyState, WS_READY_OPEN);
    sock.send('{"type":"ROOM_STATE_SYNC"}');

    sock.isReplaced = true;
    sock.close(4001, 'Session replaced');
    // Subsequent sends and closes after closed are ignored
    sock.send('{"type":"IGNORED"}');
    sock.close(1000, 'Duplicate');

    assert.equal(sock.readyState, WS_READY_CLOSED);
    assert.deepEqual(closedConns, ['conn_abc']);
    assert.equal(relayed.length, 2);

    assert.equal(relayed[0].target, 'node-3002');
    assert.equal(relayed[0].env.kind, 'REMOTE_SEND');
    if (relayed[0].env.kind === 'REMOTE_SEND') {
      assert.equal(relayed[0].env.connId, 'conn_abc');
      assert.equal(relayed[0].env.payload, '{"type":"ROOM_STATE_SYNC"}');
    }

    assert.equal(relayed[1].env.kind, 'REMOTE_CLOSE');
    if (relayed[1].env.kind === 'REMOTE_CLOSE') {
      assert.equal(relayed[1].env.code, 4001);
      assert.equal(relayed[1].env.reason, 'Session replaced');
      assert.equal(relayed[1].env.isReplaced, true);
    }
  });

  it('terminates with close code 1006', () => {
    const relayed: ClusterEnvelope[] = [];
    const sock = new RemoteRoomSocket('node-3002', 'conn_xyz', (_t, env) => relayed.push(env));

    sock.terminate();
    assert.equal(sock.readyState, WS_READY_CLOSED);
    assert.equal(relayed.length, 1);
    assert.equal(relayed[0].kind, 'REMOTE_CLOSE');
    if (relayed[0].kind === 'REMOTE_CLOSE') {
      assert.equal(relayed[0].code, 1006);
    }
  });
});
