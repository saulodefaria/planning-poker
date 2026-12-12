import { useCallback, useEffect, useRef, useState } from "react";
import type {
  PaperBallThrowEvent,
  ParticipantNudgeEvent,
  RoomError,
  RoomState,
  VoteValue,
} from "../types";

interface UseRoomSocketOptions {
  roomId: string;
  onError?: (error: RoomError) => void;
  onCountdown?: () => void;
  onPaperBallThrown?: (event: PaperBallThrowEvent) => void;
  onParticipantNudged?: (event: ParticipantNudgeEvent) => void;
}

export interface JoinAck {
  ok: boolean;
  participantId?: string;
  canonicalName?: string;
  room?: RoomState;
  error?: RoomError;
}

interface ServerEnvelope {
  type: string;
  requestId?: string;
  payload?: unknown;
}

const INITIAL_RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_DELAY_MS = 5000;
const KEEPALIVE_INTERVAL_MS = 25000;

function buildRoomWebSocketUrl(roomId: string): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/api/rooms/${encodeURIComponent(roomId)}/ws`;
}

export function useRoomSocket({
  roomId,
  onError,
  onCountdown,
  onPaperBallThrown,
  onParticipantNudged,
}: UseRoomSocketOptions) {
  const socketRef = useRef<WebSocket | null>(null);
  const pendingJoinsRef = useRef<Map<string, (ack: JoinAck) => void>>(new Map());
  const requestSeqRef = useRef(0);
  const onErrorRef = useRef(onError);
  const onCountdownRef = useRef(onCountdown);
  const onPaperBallThrownRef = useRef(onPaperBallThrown);
  const onParticipantNudgedRef = useRef(onParticipantNudged);
  const [roomState, setRoomState] = useState<RoomState | null>(null);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    onErrorRef.current = onError;
    onCountdownRef.current = onCountdown;
    onPaperBallThrownRef.current = onPaperBallThrown;
    onParticipantNudgedRef.current = onParticipantNudged;
  }, [onCountdown, onError, onPaperBallThrown, onParticipantNudged]);

  useEffect(() => {
    setRoomState(null);
    setConnected(false);

    let disposed = false;
    let reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

    const clearKeepalive = () => {
      if (keepaliveTimer !== null) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
    };

    const failPendingJoins = () => {
      for (const resolve of pendingJoinsRef.current.values()) {
        resolve({
          ok: false,
          error: {
            code: "INTERNAL_ERROR",
            message: "Socket connection unavailable.",
          },
        });
      }
      pendingJoinsRef.current.clear();
    };

    const connect = () => {
      if (disposed) return;

      const ws = new WebSocket(buildRoomWebSocketUrl(roomId));
      socketRef.current = ws;

      ws.addEventListener("open", () => {
        if (disposed || socketRef.current !== ws) {
          ws.close();
          return;
        }
        reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
        setConnected(true);
        clearKeepalive();
        keepaliveTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send("ping");
          }
        }, KEEPALIVE_INTERVAL_MS);
      });

      ws.addEventListener("message", (event) => {
        if (disposed || typeof event.data !== "string" || event.data === "pong") {
          return;
        }

        let message: ServerEnvelope;
        try {
          message = JSON.parse(event.data) as ServerEnvelope;
        } catch {
          return;
        }

        switch (message.type) {
          case "room:join:ack": {
            if (message.requestId) {
              const resolver = pendingJoinsRef.current.get(message.requestId);
              if (resolver) {
                pendingJoinsRef.current.delete(message.requestId);
                resolver(message.payload as JoinAck);
              }
            }
            break;
          }
          case "room:state":
            setRoomState(message.payload as RoomState);
            break;
          case "room:error":
            onErrorRef.current?.(message.payload as RoomError);
            break;
          case "room:countdown":
            onCountdownRef.current?.();
            break;
          case "room:paper-ball-thrown":
            onPaperBallThrownRef.current?.(message.payload as PaperBallThrowEvent);
            break;
          case "room:participant-nudged":
            onParticipantNudgedRef.current?.(message.payload as ParticipantNudgeEvent);
            break;
        }
      });

      ws.addEventListener("close", () => {
        clearKeepalive();
        if (socketRef.current === ws) {
          socketRef.current = null;
        }
        failPendingJoins();
        if (disposed) return;
        setConnected(false);
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connect();
        }, reconnectDelayMs);
        reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS);
      });

      ws.addEventListener("error", () => {
        // Close event handles cleanup and reconnection
      });
    };

    connect();

    return () => {
      disposed = true;
      clearKeepalive();
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
      }
      failPendingJoins();
      const ws = socketRef.current;
      socketRef.current = null;
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        ws.close(1000, "Leaving room");
      }
    };
  }, [roomId]);

  const sendMessage = useCallback((type: string, payload: unknown, requestId?: string) => {
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    ws.send(JSON.stringify(requestId ? { type, requestId, payload } : { type, payload }));
    return true;
  }, []);

  const join = useCallback(
    (name: string, participantId?: string): Promise<JoinAck> => {
      const ws = socketRef.current;

      if (!ws || ws.readyState !== WebSocket.OPEN) {
        return Promise.resolve({
          ok: false,
          error: {
            code: "INTERNAL_ERROR",
            message: "Socket connection unavailable.",
          },
        });
      }

      const requestId = `join-${++requestSeqRef.current}`;
      return new Promise((resolve) => {
        pendingJoinsRef.current.set(requestId, resolve);
        ws.send(
          JSON.stringify({
            type: "room:join",
            requestId,
            payload: { roomId, name, participantId },
          }),
        );
      });
    },
    [roomId],
  );

  const vote = useCallback(
    (participantId: string, voteValue: VoteValue | null) => {
      sendMessage("vote:set", { roomId, participantId, vote: voteValue });
    },
    [roomId, sendMessage],
  );

  const reveal = useCallback(() => {
    sendMessage("room:reveal", { roomId });
  }, [roomId, sendMessage]);

  const restart = useCallback(() => {
    sendMessage("room:restart", { roomId });
  }, [roomId, sendMessage]);

  const startCountdown = useCallback(() => {
    sendMessage("room:countdown", { roomId });
  }, [roomId, sendMessage]);

  const throwPaperBall = useCallback(
    (fromParticipantId: string, toParticipantId: string) => {
      sendMessage("room:throw-paper-ball", { roomId, fromParticipantId, toParticipantId });
    },
    [roomId, sendMessage],
  );

  const addTicket = useCallback(
    (url: string) => {
      sendMessage("ticket:add", { roomId, url });
    },
    [roomId, sendMessage],
  );

  const removeTicket = useCallback(
    (key: string) => {
      sendMessage("ticket:remove", { roomId, key });
    },
    [roomId, sendMessage],
  );

  const setCurrentTicket = useCallback(
    (key: string | null) => {
      sendMessage("ticket:set-current", { roomId, key });
    },
    [roomId, sendMessage],
  );

  const playTimer = useCallback(() => {
    sendMessage("room-timer:play", { roomId });
  }, [roomId, sendMessage]);

  const pauseTimer = useCallback(() => {
    sendMessage("room-timer:pause", { roomId });
  }, [roomId, sendMessage]);

  const cancelTimer = useCallback(() => {
    sendMessage("room-timer:cancel", { roomId });
  }, [roomId, sendMessage]);

  const addTimerMinute = useCallback(() => {
    sendMessage("room-timer:add-minute", { roomId });
  }, [roomId, sendMessage]);

  const subTimerMinute = useCallback(() => {
    sendMessage("room-timer:sub-minute", { roomId });
  }, [roomId, sendMessage]);

  return {
    roomState,
    connected,
    join,
    vote,
    reveal,
    restart,
    startCountdown,
    throwPaperBall,
    addTicket,
    removeTicket,
    setCurrentTicket,
    playTimer,
    pauseTimer,
    cancelTimer,
    addTimerMinute,
    subTimerMinute,
  };
}
