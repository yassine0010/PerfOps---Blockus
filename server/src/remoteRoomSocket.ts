import type { ClientMessage, ServerMessage } from '../../shared/types.ts';
import type { RoomSocket } from './gameRoom.ts';

export const WS_READY_OPEN = 1;
export const WS_READY_CLOSED = 3;

export type ClusterEnvelope =
  | {
      kind: 'REMOTE_JOIN_REQ';
      requestId: string;
      replyNodeId: string;
      connId: string;
      roomId: string;
      msg: Extract<ClientMessage, { type: 'JOIN_ROOM' }>;
      userId?: string;
      sentAt: number;
    }
  | {
      kind: 'REMOTE_JOIN_RES';
      requestId: string;
      ownerNodeId?: string;
      connId: string;
      ok: boolean;
      roomId: string;
      playerId?: string;
      playerToken?: string;
      stateMessage?: Extract<ServerMessage, { type: 'ROOM_JOINED' }>;
      errorMessage?: Extract<ServerMessage, { type: 'ERROR' }>;
      sentAt: number;
    }
  | {
      kind: 'REMOTE_CLIENT_MSG';
      connId: string;
      roomId: string;
      playerId: string;
      msg: ClientMessage;
      sentAt: number;
    }
  | {
      kind: 'REMOTE_DISCONNECT';
      connId: string;
      roomId: string;
      playerId: string;
      sentAt: number;
    }
  | {
      kind: 'REMOTE_LEAVE';
      connId: string;
      roomId: string;
      playerId: string;
      sentAt: number;
    }
  | {
      kind: 'REMOTE_SEND';
      connId: string;
      payload: string;
      sentAt: number;
    }
  | {
      kind: 'REMOTE_CLOSE';
      connId: string;
      code: number;
      reason: string;
      isReplaced: boolean;
      sentAt: number;
    };

/**
 * Virtual WebSocket attached to a RoomPlayer on the room-owning backend when
 * the player's actual WebSocket lives on a sibling backend instance.
 */
export class RemoteRoomSocket implements RoomSocket {
  public readonly isRemote = true;
  public readonly remoteNodeId: string;
  public readonly connId: string;
  public readyState: number = WS_READY_OPEN;
  public bufferedAmount: number = 0;
  public isReplaced?: boolean;
  private readonly relay: (targetNodeId: string, envelope: ClusterEnvelope) => void;
  private readonly onClosed?: (connId: string) => void;

  constructor(
    remoteNodeId: string,
    connId: string,
    relay: (targetNodeId: string, envelope: ClusterEnvelope) => void,
    onClosed?: (connId: string) => void
  ) {
    this.remoteNodeId = remoteNodeId;
    this.connId = connId;
    this.relay = relay;
    this.onClosed = onClosed;
  }

  send(data: string): void {
    if (this.readyState !== WS_READY_OPEN) return;
    this.relay(this.remoteNodeId, {
      kind: 'REMOTE_SEND',
      connId: this.connId,
      payload: data,
      sentAt: Date.now(),
    });
  }

  close(code: number = 1000, reason: string = ''): void {
    if (this.readyState === WS_READY_CLOSED) return;
    this.readyState = WS_READY_CLOSED;
    this.onClosed?.(this.connId);
    this.relay(this.remoteNodeId, {
      kind: 'REMOTE_CLOSE',
      connId: this.connId,
      code,
      reason,
      isReplaced: Boolean(this.isReplaced),
      sentAt: Date.now(),
    });
  }

  terminate(): void {
    this.close(1006, 'Connection terminated');
  }
}
