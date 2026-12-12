import { DurableObject } from "cloudflare:workers";
import { RoomService } from "../application/room-service.js";
import { loadWorkerConfig, type WorkerConfigEnv } from "../config/env.js";
import { AppError } from "../domain/errors.js";
import { buildRoomPath } from "../domain/room.js";
import type { Room } from "../domain/types.js";
import type { RoomRepository } from "../infrastructure/room-repository.js";
import type { ServerMessage } from "../realtime/protocol.js";
import {
  emptySchedules,
  RoomSession,
  type RoomSchedules,
  type RoomScheduleStore,
  type RoomSocketPeer,
} from "./room-session.js";

const ROOM_STORAGE_KEY = "room";
const SCHEDULES_STORAGE_KEY = "schedules";

interface SocketAttachment {
  participantId: string | null;
}

export interface WorkerEnv extends WorkerConfigEnv {
  ROOMS: DurableObjectNamespace<RoomDurableObject>;
  ASSETS: Fetcher;
}

function wrapWebSocket(ws: WebSocket): RoomSocketPeer {
  return {
    send(message: ServerMessage) {
      ws.send(JSON.stringify(message));
    },
    getParticipantId() {
      const attachment = ws.deserializeAttachment() as SocketAttachment | null;
      return attachment?.participantId ?? null;
    },
    setParticipantId(participantId: string | null) {
      ws.serializeAttachment({ participantId } satisfies SocketAttachment);
    },
    close(code?: number, reason?: string) {
      ws.close(code, reason);
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function errorResponse(err: unknown): Response {
  if (err instanceof AppError) {
    const status = err.code === "ROOM_NOT_FOUND" ? 404 : 400;
    return jsonResponse({ code: err.code, message: err.message }, status);
  }
  console.error("[RoomDO] Unexpected error:", err);
  return jsonResponse({ code: "INTERNAL_ERROR", message: "Internal server error" }, 500);
}

export class RoomDurableObject extends DurableObject<WorkerEnv> {
  private readonly roomService: RoomService;
  private readonly session: RoomSession;

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);

    // Answer lightweight keepalive pings at the edge without waking the Durable Object.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));

    const config = loadWorkerConfig(env);

    const repo: RoomRepository = {
      create: async (room: Room) => {
        await this.ctx.storage.put(ROOM_STORAGE_KEY, room);
      },
      get: async () => {
        const room = await this.ctx.storage.get<Room>(ROOM_STORAGE_KEY);
        return room ?? null;
      },
      save: async (room: Room) => {
        await this.ctx.storage.put(ROOM_STORAGE_KEY, room);
      },
      delete: async () => {
        await this.ctx.storage.delete(ROOM_STORAGE_KEY);
      },
    };

    const scheduleStore: RoomScheduleStore = {
      getSchedules: async () => {
        const saved = await this.ctx.storage.get<RoomSchedules>(SCHEDULES_STORAGE_KEY);
        return saved ? { ...emptySchedules(), ...saved } : emptySchedules();
      },
      saveSchedules: async (schedules: RoomSchedules) => {
        await this.ctx.storage.put(SCHEDULES_STORAGE_KEY, schedules);
      },
      clearAll: async () => {
        await this.ctx.storage.deleteAll();
      },
      setAlarm: async (timestampMs: number | null) => {
        if (timestampMs === null) {
          await this.ctx.storage.deleteAlarm();
        } else {
          await this.ctx.storage.setAlarm(timestampMs);
        }
      },
      getPeers: () => this.ctx.getWebSockets().map(wrapWebSocket),
    };

    this.roomService = new RoomService(repo, config);
    this.session = new RoomSession(this.roomService, scheduleStore, config.roomTtlSeconds);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/internal/create" && request.method === "POST") {
      try {
        const body = (await request.json().catch(() => null)) as {
          roomId?: unknown;
          name?: unknown;
        } | null;
        const name = body?.name;
        const explicitRoomId = typeof body?.roomId === "string" ? body.roomId : undefined;
        if (!name || typeof name !== "string" || name.trim().length === 0) {
          return jsonResponse({ code: "INVALID_NAME", message: "Room name is required" }, 400);
        }
        const { roomId } = await this.roomService.create(name, explicitRoomId);
        await this.session.onRoomCreated(roomId);
        return jsonResponse({ roomId, roomUrl: buildRoomPath(roomId) }, 201);
      } catch (err) {
        return errorResponse(err);
      }
    }

    if (url.pathname === "/internal/room" && request.method === "GET") {
      try {
        const roomId = url.searchParams.get("roomId") ?? "";
        const room = await this.roomService.get(roomId);
        return jsonResponse(room, 200);
      } catch (err) {
        return errorResponse(err);
      }
    }

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return jsonResponse(
          { code: "INVALID_STATE", message: "Expected WebSocket upgrade request" },
          426,
        );
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ participantId: null } satisfies SocketAttachment);

      return new Response(null, { status: 101, webSocket: client });
    }

    return jsonResponse({ code: "NOT_FOUND", message: "Not found" }, 404);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const raw =
      typeof message === "string" ? message : new TextDecoder().decode(new Uint8Array(message));
    await this.session.handleRawMessage(wrapWebSocket(ws), raw);
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // Socket already closed
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // Socket already closed
    }
  }

  async alarm(): Promise<void> {
    await this.session.handleAlarm();
  }
}
