import type { SerializedRoom } from "../domain/types.js";

export interface RoomErrorPayload {
  code: string;
  message: string;
}

export interface JoinAckPayload {
  ok: boolean;
  participantId?: string;
  canonicalName?: string;
  room?: SerializedRoom;
  error?: RoomErrorPayload;
}

export interface PaperBallThrownPayload {
  id: string;
  roomId: string;
  fromParticipantId: string;
  toParticipantId: string;
  side: "left" | "right";
  createdAt: string;
}

export interface ParticipantNudgedPayload {
  id: string;
  roomId: string;
  fromParticipantId: string;
  fromParticipantName: string;
  toParticipantId: string;
  createdAt: string;
}

export type ClientMessage =
  | {
      type: "room:join";
      requestId?: string;
      payload: { roomId: string; name: string; participantId?: string };
    }
  | {
      type: "vote:set";
      payload: { roomId: string; participantId: string; vote: string | null };
    }
  | { type: "room:reveal"; payload: { roomId: string } }
  | { type: "room:countdown"; payload: { roomId: string } }
  | { type: "room:restart"; payload: { roomId: string } }
  | {
      type: "room:throw-paper-ball";
      payload: { roomId: string; fromParticipantId: string; toParticipantId: string };
    }
  | { type: "ticket:add"; payload: { roomId: string; url: string } }
  | { type: "ticket:remove"; payload: { roomId: string; key: string } }
  | { type: "ticket:set-current"; payload: { roomId: string; key: string | null } }
  | { type: "room-timer:play"; payload: { roomId: string } }
  | { type: "room-timer:pause"; payload: { roomId: string } }
  | { type: "room-timer:cancel"; payload: { roomId: string } }
  | { type: "room-timer:add-minute"; payload: { roomId: string } }
  | { type: "room-timer:sub-minute"; payload: { roomId: string } };

export type ServerMessage =
  | { type: "room:join:ack"; requestId?: string; payload: JoinAckPayload }
  | { type: "room:state"; payload: SerializedRoom }
  | { type: "room:error"; payload: RoomErrorPayload }
  | { type: "room:countdown" }
  | { type: "room:paper-ball-thrown"; payload: PaperBallThrownPayload }
  | { type: "room:participant-nudged"; payload: ParticipantNudgedPayload };
