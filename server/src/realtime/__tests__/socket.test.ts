import { describe, it, expect, beforeEach } from "vitest";
import { RoomService } from "../../application/room-service.js";
import type { Config } from "../../config/env.js";
import type { Room } from "../../domain/types.js";
import {
  COUNTDOWN_REVEAL_DELAY_MS,
  emptySchedules,
  RoomSession,
  type RoomSchedules,
  type RoomScheduleStore,
  type RoomSocketPeer,
} from "../../durable-object/room-session.js";
import { ROOM_TIMER_ENDED_RESET_DELAY_MS } from "../../domain/room.js";
import type { RoomRepository } from "../../infrastructure/room-repository.js";
import type { ServerMessage } from "../protocol.js";

const config: Config = {
  roomTtlSeconds: 86400,
  maxParticipantsPerRoom: 30,
  maxNameLength: 30,
};

interface FakePeer extends RoomSocketPeer {
  messages: ServerMessage[];
  closed: boolean;
}

function createFakePeer(): FakePeer {
  let participantId: string | null = null;
  const peer: FakePeer = {
    messages: [],
    closed: false,
    send(message) {
      peer.messages.push(message);
    },
    getParticipantId() {
      return participantId;
    },
    setParticipantId(id) {
      participantId = id;
    },
    close() {
      peer.closed = true;
    },
  };
  return peer;
}

function createTestHarness() {
  let roomRecord: Room | null = null;
  let schedules: RoomSchedules = emptySchedules();
  let nextAlarmMs: number | null = null;
  let currentTimeMs = Date.now();
  const peers: FakePeer[] = [];

  const repo: RoomRepository = {
    async create(room) {
      roomRecord = structuredClone(room);
    },
    async get(id) {
      return roomRecord && roomRecord.id === id ? structuredClone(roomRecord) : null;
    },
    async save(room) {
      roomRecord = structuredClone(room);
    },
    async delete() {
      roomRecord = null;
    },
  };

  const store: RoomScheduleStore = {
    async getSchedules() {
      return structuredClone(schedules);
    },
    async saveSchedules(next) {
      schedules = structuredClone(next);
    },
    async clearAll() {
      roomRecord = null;
      schedules = emptySchedules();
    },
    async setAlarm(timestampMs) {
      nextAlarmMs = timestampMs;
    },
    getPeers() {
      return peers;
    },
    now() {
      return currentTimeMs;
    },
  };

  const service = new RoomService(repo, config);
  const session = new RoomSession(service, store, config.roomTtlSeconds);

  return {
    service,
    session,
    connect() {
      const peer = createFakePeer();
      peers.push(peer);
      return peer;
    },
    getNextAlarm: () => nextAlarmMs,
    getRoomRecord: () => roomRecord,
    advanceTime(ms: number) {
      currentTimeMs += ms;
    },
  };
}

describe("RoomSession (Durable Object WebSocket + Alarm engine)", () => {
  let h: ReturnType<typeof createTestHarness>;
  let roomId: string;

  beforeEach(async () => {
    h = createTestHarness();
    const created = await h.service.create("Sprint Planning");
    roomId = created.roomId;
    await h.session.onRoomCreated(roomId);
  });

  it("joins two users, deduplicates names, and broadcasts room state", async () => {
    const p1 = h.connect();
    const p2 = h.connect();

    await h.session.handleMessage(p1, {
      type: "room:join",
      requestId: "req-1",
      payload: { roomId, name: "Alice" },
    });

    const ack1 = p1.messages.find((m) => m.type === "room:join:ack");
    expect(ack1 && ack1.type === "room:join:ack" && ack1.requestId).toBe("req-1");
    expect(ack1 && ack1.type === "room:join:ack" && ack1.payload.ok).toBe(true);
    expect(ack1 && ack1.type === "room:join:ack" && ack1.payload.canonicalName).toBe("Alice");

    await h.session.handleMessage(p2, {
      type: "room:join",
      requestId: "req-2",
      payload: { roomId, name: "Alice" },
    });

    const ack2 = p2.messages.find((m) => m.type === "room:join:ack");
    expect(ack2 && ack2.type === "room:join:ack" && ack2.payload.canonicalName).toBe("Alice (2)");

    const lastState = p1.messages.filter((m) => m.type === "room:state").at(-1);
    expect(lastState && lastState.type === "room:state" && lastState.payload.participants).toHaveLength(2);
  });

  it("hides votes during voting and exposes them on reveal", async () => {
    const p1 = h.connect();
    const p2 = h.connect();

    await h.session.handleMessage(p1, { type: "room:join", payload: { roomId, name: "Alice" } });
    await h.session.handleMessage(p2, { type: "room:join", payload: { roomId, name: "Bob" } });
    const aliceId = p1.getParticipantId()!;

    await h.session.handleMessage(p1, {
      type: "vote:set",
      payload: { roomId, participantId: aliceId, vote: "8" },
    });

    const votingState = p2.messages.filter((m) => m.type === "room:state").at(-1);
    expect(votingState?.type).toBe("room:state");
    if (votingState?.type === "room:state") {
      const alice = votingState.payload.participants.find((p) => p.id === aliceId)!;
      expect(alice.hasVoted).toBe(true);
      expect(alice.vote).toBeNull();
    }

    await h.session.handleMessage(p1, { type: "room:reveal", payload: { roomId } });

    const revealedState = p2.messages.filter((m) => m.type === "room:state").at(-1);
    if (revealedState?.type === "room:state") {
      expect(revealedState.payload.status).toBe("revealed");
      const alice = revealedState.payload.participants.find((p) => p.id === aliceId)!;
      expect(alice.vote).toBe("8");
    }
  });

  it("schedules a 3s alarm for countdown reveal and deduplicates concurrent countdowns", async () => {
    const p1 = h.connect();
    await h.session.handleMessage(p1, { type: "room:join", payload: { roomId, name: "Alice" } });
    await h.session.handleMessage(p1, {
      type: "vote:set",
      payload: { roomId, participantId: p1.getParticipantId()!, vote: "5" },
    });

    await h.session.handleMessage(p1, { type: "room:countdown", payload: { roomId } });
    await h.session.handleMessage(p1, { type: "room:countdown", payload: { roomId } });
    expect(p1.messages.filter((m) => m.type === "room:countdown")).toHaveLength(1);
    expect(h.getNextAlarm()).not.toBeNull();

    h.advanceTime(COUNTDOWN_REVEAL_DELAY_MS);
    await h.session.handleAlarm();

    const revealed = p1.messages.filter((m) => m.type === "room:state").at(-1);
    expect(revealed?.type === "room:state" && revealed.payload.status).toBe("revealed");

    // Manual restart after reveal resets to voting and clears any countdown alarm
    await h.session.handleMessage(p1, { type: "room:restart", payload: { roomId } });
    const restarted = p1.messages.filter((m) => m.type === "room:state").at(-1);
    expect(restarted?.type === "room:state" && restarted.payload.status).toBe("voting");
  });

  it("broadcasts paper-ball throw to room and sends nudge only to target participant", async () => {
    const p1 = h.connect();
    const p2 = h.connect();
    const p3 = h.connect();

    await h.session.handleMessage(p1, { type: "room:join", payload: { roomId, name: "Alice" } });
    await h.session.handleMessage(p2, { type: "room:join", payload: { roomId, name: "Bob" } });
    await h.session.handleMessage(p3, { type: "room:join", payload: { roomId, name: "Carol" } });

    await h.session.handleMessage(p1, {
      type: "room:throw-paper-ball",
      payload: {
        roomId,
        fromParticipantId: p1.getParticipantId()!,
        toParticipantId: p2.getParticipantId()!,
      },
    });

    expect(p1.messages.some((m) => m.type === "room:paper-ball-thrown")).toBe(true);
    expect(p2.messages.some((m) => m.type === "room:paper-ball-thrown")).toBe(true);
    expect(p3.messages.some((m) => m.type === "room:paper-ball-thrown")).toBe(true);

    expect(p1.messages.some((m) => m.type === "room:participant-nudged")).toBe(false);
    expect(p2.messages.some((m) => m.type === "room:participant-nudged")).toBe(true);
    expect(p3.messages.some((m) => m.type === "room:participant-nudged")).toBe(false);
  });

  it("handles tickets and room timer alarms (finish + 3s reset)", async () => {
    const p1 = h.connect();
    await h.session.handleMessage(p1, { type: "room:join", payload: { roomId, name: "Alice" } });

    await h.session.handleMessage(p1, {
      type: "ticket:add",
      payload: { roomId, url: "https://example.atlassian.net/browse/PROJ-42" },
    });
    const withTicket = p1.messages.filter((m) => m.type === "room:state").at(-1);
    expect(withTicket?.type === "room:state" && withTicket.payload.currentTicketKey).toBe("PROJ-42");

    await h.session.handleMessage(p1, { type: "room-timer:play", payload: { roomId } });
    const playing = p1.messages.filter((m) => m.type === "room:state").at(-1);
    expect(playing?.type === "room:state" && playing.payload.timer.status).toBe("running");

    const endsAt = playing?.type === "room:state" ? playing.payload.timer.endsAtMs! : 0;
    const msUntilEnd = Math.max(0, endsAt - Date.now());
    h.advanceTime(msUntilEnd + 500);
    await h.session.handleAlarm();

    const ended = p1.messages.filter((m) => m.type === "room:state").at(-1);
    expect(ended?.type === "room:state" && ended.payload.timer.status).toBe("ended");

    h.advanceTime(ROOM_TIMER_ENDED_RESET_DELAY_MS + 10);
    await h.session.handleAlarm();

    const reset = p1.messages.filter((m) => m.type === "room:state").at(-1);
    expect(reset?.type === "room:state" && reset.payload.timer.status).toBe("idle");
  });

  it("expires room state and closes connected sockets when TTL alarm fires", async () => {
    const p1 = h.connect();
    await h.session.handleMessage(p1, { type: "room:join", payload: { roomId, name: "Alice" } });

    h.advanceTime(config.roomTtlSeconds * 1000 + 1);
    await h.session.handleAlarm();

    expect(p1.closed).toBe(true);
    expect(h.getRoomRecord()).toBeNull();
    expect(h.getNextAlarm()).toBeNull();
  });

  it("returns structured errors on invalid JSON or missing room", async () => {
    const p1 = h.connect();
    await h.session.handleRawMessage(p1, "{not-json");
    expect(p1.messages.at(-1)).toEqual({
      type: "room:error",
      payload: { code: "INVALID_STATE", message: "Invalid message format" },
    });

    await h.session.handleMessage(p1, {
      type: "room:join",
      requestId: "req-missing",
      payload: { roomId: "missing", name: "Alice" },
    });
    const ack = p1.messages.at(-1);
    expect(ack?.type === "room:join:ack" && ack.payload.ok).toBe(false);
  });
});
