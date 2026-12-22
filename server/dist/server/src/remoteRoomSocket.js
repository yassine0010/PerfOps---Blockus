export const WS_READY_OPEN = 1;
export const WS_READY_CLOSED = 3;
/**
 * Virtual WebSocket attached to a RoomPlayer on the room-owning backend when
 * the player's actual WebSocket lives on a sibling backend instance.
 */
export class RemoteRoomSocket {
    isRemote = true;
    remoteNodeId;
    connId;
    readyState = WS_READY_OPEN;
    bufferedAmount = 0;
    isReplaced;
    relay;
    onClosed;
    constructor(remoteNodeId, connId, relay, onClosed) {
        this.remoteNodeId = remoteNodeId;
        this.connId = connId;
        this.relay = relay;
        this.onClosed = onClosed;
    }
    send(data) {
        if (this.readyState !== WS_READY_OPEN)
            return;
        this.relay(this.remoteNodeId, {
            kind: 'REMOTE_SEND',
            connId: this.connId,
            payload: data,
        });
    }
    close(code = 1000, reason = '') {
        if (this.readyState === WS_READY_CLOSED)
            return;
        this.readyState = WS_READY_CLOSED;
        this.onClosed?.(this.connId);
        this.relay(this.remoteNodeId, {
            kind: 'REMOTE_CLOSE',
            connId: this.connId,
            code,
            reason,
            isReplaced: Boolean(this.isReplaced),
        });
    }
    terminate() {
        this.close(1006, 'Connection terminated');
    }
}
