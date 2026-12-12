import type { RoomService } from "../application/room-service.js";
import { AppError } from "../domain/errors.js";
import { ROOM_TIMER_ENDED_RESET_DELAY_MS } from "../domain/room.js";
import type { ClientMessage, ServerMessage } from "../realtime/protocol.js";

export const COUNTDOWN_REVEAL_DELAY_MS = 3000;

export interface RoomSchedules {
  roomId: string | null;
  expiresAtMs: number | null;
  countdownRevealAtMs: number | null;
  timerEndsAtMs: number | null;
  timerResetAtMs: number | null;
}

export interface RoomSocketPeer {
  send(message: ServerMessage): void;
  getParticipantId(): string | null;
  setParticipantId(participantId: string | null): void;
  close?(code?: number, reason?: string): void;
}

export interface RoomScheduleStore {
  getSchedules(): Promise<RoomSchedules>;
  saveSchedules(schedules: RoomSchedules): Promise<void>;
  clearAll(): Promise<void>;
  setAlarm(timestampMs: number | null): Promise<void>;
  getPeers(): RoomSocketPeer[];
  now?: () => number;
}

export function emptySchedules(): RoomSchedules {
  return {
    roomId: null,
    expiresAtMs: null,
    countdownRevealAtMs: null,
    timerEndsAtMs: null,
    timerResetAtMs: null,
  };
}

export function earliestAlarmTimestamp(schedules: RoomSchedules): number | null {
  const candidates = [
    schedules.countdownRevealAtMs,
    schedules.timerEndsAtMs,
    schedules.timerResetAtMs,
    schedules.expiresAtMs,
  ].filter((value): value is number => typeof value === "number" && Number.isFinite(value));

  if (candidates.length === 0) return null;
  return Math.min(...candidates);
}

export class RoomSession {
  constructor(
    private readonly roomService: RoomService,
    private readonly store: RoomScheduleStore,
    private readonly ttlSeconds: number,
  ) {}

  private now(): number {
    return this.store.now ? this.store.now() : Date.now();
  }

  private broadcast(message: ServerMessage): void {
    for (const peer of this.store.getPeers()) {
      try {
        peer.send(message);
      } catch {
        // Ignore closed sockets during broadcast
      }
    }
  }

  private sendToParticipant(participantId: string, message: ServerMessage): void {
    for (const peer of this.store.getPeers()) {
      if (peer.getParticipantId() === participantId) {
        try {
          peer.send(message);
        } catch {
          // Ignore closed sockets during targeted delivery
        }
      }
    }
  }

  private async touchExpiry(
    roomId: string,
    mutate?: (schedules: RoomSchedules) => void,
  ): Promise<void> {
    const schedules = await this.store.getSchedules();
    schedules.roomId = roomId;
    schedules.expiresAtMs = this.now() + this.ttlSeconds * 1000;
    if (mutate) mutate(schedules);
    await this.store.saveSchedules(schedules);
    await this.store.setAlarm(earliestAlarmTimestamp(schedules));
  }

  async onRoomCreated(roomId: string): Promise<void> {
    await this.touchExpiry(roomId, (schedules) => {
      schedules.countdownRevealAtMs = null;
      schedules.timerEndsAtMs = null;
      schedules.timerResetAtMs = null;
    });
  }

  async handleRawMessage(peer: RoomSocketPeer, raw: string): Promise<void> {
    if (raw === "ping") {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      peer.send({
        type: "room:error",
        payload: { code: "INVALID_STATE", message: "Invalid message format" },
      });
      return;
    }

    if (!parsed || typeof parsed !== "object" || typeof (parsed as { type?: unknown }).type !== "string") {
      peer.send({
        type: "room:error",
        payload: { code: "INVALID_STATE", message: "Invalid message format" },
      });
      return;
    }

    await this.handleMessage(peer, parsed as ClientMessage);
  }

  async handleMessage(peer: RoomSocketPeer, message: ClientMessage): Promise<void> {
    const payload = "payload" in message ? message.payload : undefined;

    try {
      switch (message.type) {
        case "room:join": {
          const { roomId, name, participantId } = message.payload ?? {};
          if (!roomId || !name || typeof name !== "string") {
            throw new AppError("INVALID_NAME", "Name is required");
          }
          const result = await this.roomService.join(roomId, name, participantId);
          peer.setParticipantId(result.participantId);
          await this.touchExpiry(roomId);

          peer.send({
            type: "room:join:ack",
            requestId: message.requestId,
            payload: {
              ok: true,
              participantId: result.participantId,
              canonicalName: result.canonicalName,
              room: result.room,
            },
          });
          this.broadcast({ type: "room:state", payload: result.room });
          return;
        }

        case "vote:set": {
          const { roomId, participantId, vote } = message.payload ?? {};
          if (!roomId || !participantId) {
            throw new AppError("INVALID_VOTE", "Missing required fields");
          }
          const room = await this.roomService.vote(roomId, participantId, vote);
          await this.touchExpiry(roomId);
          this.broadcast({ type: "room:state", payload: room });
          return;
        }

        case "room:reveal": {
          const { roomId } = message.payload ?? {};
          if (!roomId) {
            throw new AppError("ROOM_NOT_FOUND", "Room ID is required");
          }
          const room = await this.roomService.reveal(roomId);
          await this.touchExpiry(roomId, (schedules) => {
            schedules.countdownRevealAtMs = null;
          });
          this.broadcast({ type: "room:state", payload: room });
          return;
        }

        case "room:countdown": {
          const { roomId } = message.payload ?? {};
          if (!roomId) return;

          const schedules = await this.store.getSchedules();
          if (schedules.countdownRevealAtMs !== null && schedules.countdownRevealAtMs > this.now()) {
            return;
          }

          await this.touchExpiry(roomId, (next) => {
            next.countdownRevealAtMs = this.now() + COUNTDOWN_REVEAL_DELAY_MS;
          });
          this.broadcast({ type: "room:countdown" });
          return;
        }

        case "room:restart": {
          const { roomId } = message.payload ?? {};
          if (!roomId) {
            throw new AppError("ROOM_NOT_FOUND", "Room ID is required");
          }
          const room = await this.roomService.restart(roomId);
          await this.touchExpiry(roomId, (schedules) => {
            schedules.countdownRevealAtMs = null;
          });
          this.broadcast({ type: "room:state", payload: room });
          return;
        }

        case "room:throw-paper-ball": {
          const { roomId, fromParticipantId, toParticipantId } = message.payload ?? {};
          if (!roomId || !fromParticipantId || !toParticipantId) {
            throw new AppError("INVALID_STATE", "Missing throw payload fields");
          }

          const room = await this.roomService.get(roomId);
          const fromParticipant = room.participants.find((p) => p.id === fromParticipantId);
          const toParticipant = room.participants.find((p) => p.id === toParticipantId);

          if (!fromParticipant || !toParticipant || fromParticipantId === toParticipantId) {
            throw new AppError("INVALID_STATE", "Invalid throw target");
          }

          const eventId = `${this.now()}-${Math.random().toString(36).slice(2, 10)}`;
          const createdAt = new Date(this.now()).toISOString();

          this.broadcast({
            type: "room:paper-ball-thrown",
            payload: {
              id: eventId,
              roomId,
              fromParticipantId,
              toParticipantId,
              side: Math.random() > 0.5 ? "left" : "right",
              createdAt,
            },
          });

          this.sendToParticipant(toParticipant.id, {
            type: "room:participant-nudged",
            payload: {
              id: eventId,
              roomId,
              fromParticipantId: fromParticipant.id,
              fromParticipantName: fromParticipant.name,
              toParticipantId: toParticipant.id,
              createdAt,
            },
          });
          return;
        }

        case "ticket:add": {
          const { roomId, url } = message.payload ?? {};
          if (!roomId || !url) {
            throw new AppError("INVALID_TICKET_URL", "Room ID and URL are required");
          }
          const room = await this.roomService.addTicket(roomId, url);
          await this.touchExpiry(roomId);
          this.broadcast({ type: "room:state", payload: room });
          return;
        }

        case "ticket:remove": {
          const { roomId, key } = message.payload ?? {};
          if (!roomId || !key) {
            throw new AppError("INVALID_TICKET_URL", "Room ID and ticket key are required");
          }
          const room = await this.roomService.removeTicket(roomId, key);
          await this.touchExpiry(roomId);
          this.broadcast({ type: "room:state", payload: room });
          return;
        }

        case "ticket:set-current": {
          const { roomId, key } = message.payload ?? {};
          if (!roomId) {
            throw new AppError("ROOM_NOT_FOUND", "Room ID is required");
          }
          const room = await this.roomService.setCurrentTicket(roomId, key ?? null);
          await this.touchExpiry(roomId);
          this.broadcast({ type: "room:state", payload: room });
          return;
        }

        case "room-timer:play": {
          const { roomId } = message.payload ?? {};
          if (!roomId) {
            throw new AppError("ROOM_NOT_FOUND", "Room ID is required");
          }
          const room = await this.roomService.playTimer(roomId);
          await this.touchExpiry(roomId, (schedules) => {
            schedules.timerEndsAtMs = room.timer.status === "running" ? room.timer.endsAtMs : null;
            schedules.timerResetAtMs = null;
          });
          this.broadcast({ type: "room:state", payload: room });
          return;
        }

        case "room-timer:pause": {
          const { roomId } = message.payload ?? {};
          if (!roomId) {
            throw new AppError("ROOM_NOT_FOUND", "Room ID is required");
          }
          const room = await this.roomService.pauseTimer(roomId);
          await this.touchExpiry(roomId, (schedules) => {
            schedules.timerEndsAtMs = null;
            schedules.timerResetAtMs = null;
          });
          this.broadcast({ type: "room:state", payload: room });
          return;
        }

        case "room-timer:cancel": {
          const { roomId } = message.payload ?? {};
          if (!roomId) {
            throw new AppError("ROOM_NOT_FOUND", "Room ID is required");
          }
          const room = await this.roomService.cancelTimer(roomId);
          await this.touchExpiry(roomId, (schedules) => {
            schedules.timerEndsAtMs = null;
            schedules.timerResetAtMs = null;
          });
          this.broadcast({ type: "room:state", payload: room });
          return;
        }

        case "room-timer:add-minute": {
          const { roomId } = message.payload ?? {};
          if (!roomId) {
            throw new AppError("ROOM_NOT_FOUND", "Room ID is required");
          }
          const room = await this.roomService.addTimerMinute(roomId);
          await this.touchExpiry(roomId, (schedules) => {
            if (room.timer.status === "running") {
              schedules.timerEndsAtMs = room.timer.endsAtMs;
            }
          });
          this.broadcast({ type: "room:state", payload: room });
          return;
        }

        case "room-timer:sub-minute": {
          const { roomId } = message.payload ?? {};
          if (!roomId) {
            throw new AppError("ROOM_NOT_FOUND", "Room ID is required");
          }
          const room = await this.roomService.subTimerMinute(roomId);
          await this.touchExpiry(roomId, (schedules) => {
            if (room.timer.status === "running") {
              schedules.timerEndsAtMs = room.timer.endsAtMs;
            }
          });
          this.broadcast({ type: "room:state", payload: room });
          return;
        }

        default: {
          void payload;
          throw new AppError("INVALID_STATE", "Unsupported message type");
        }
      }
    } catch (err) {
      const error =
        err instanceof AppError
          ? { code: err.code, message: err.message }
          : { code: "INTERNAL_ERROR", message: "An unexpected error occurred" };

      if (message.type === "room:join") {
        peer.send({
          type: "room:join:ack",
          requestId: message.requestId,
          payload: { ok: false, error },
        });
      } else {
        peer.send({ type: "room:error", payload: error });
      }
    }
  }

  async handleAlarm(): Promise<void> {
    const schedules = await this.store.getSchedules();
    const now = this.now();

    if (schedules.expiresAtMs !== null && now >= schedules.expiresAtMs) {
      for (const peer of this.store.getPeers()) {
        try {
          peer.close?.(1000, "Room expired");
        } catch {
          // Ignore already closed sockets
        }
      }
      await this.store.clearAll();
      await this.store.setAlarm(null);
      return;
    }

    const roomId = schedules.roomId;
    if (!roomId) {
      await this.store.setAlarm(null);
      return;
    }

    if (schedules.countdownRevealAtMs !== null && now >= schedules.countdownRevealAtMs) {
      schedules.countdownRevealAtMs = null;
      try {
        const room = await this.roomService.reveal(roomId);
        this.broadcast({ type: "room:state", payload: room });
      } catch {
        // Room may already be revealed or expired
      }
    }

    if (schedules.timerEndsAtMs !== null && now >= schedules.timerEndsAtMs) {
      schedules.timerEndsAtMs = null;
      try {
        const endedRoom = await this.roomService.finishTimer(roomId);
        this.broadcast({ type: "room:state", payload: endedRoom });
        schedules.timerResetAtMs = now + ROOM_TIMER_ENDED_RESET_DELAY_MS;
      } catch {
        // Room may have expired
      }
    }

    if (schedules.timerResetAtMs !== null && now >= schedules.timerResetAtMs) {
      schedules.timerResetAtMs = null;
      try {
        const resetRoom = await this.roomService.cancelTimer(roomId);
        this.broadcast({ type: "room:state", payload: resetRoom });
      } catch {
        // Room may have expired
      }
    }

    await this.store.saveSchedules(schedules);
    await this.store.setAlarm(earliestAlarmTimestamp(schedules));
  }
}
