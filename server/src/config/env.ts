export interface Config {
  roomTtlSeconds: number;
  maxParticipantsPerRoom: number;
  maxNameLength: number;
}

export interface WorkerConfigEnv {
  ROOM_TTL_SECONDS?: string;
  MAX_PARTICIPANTS_PER_ROOM?: string;
}

export const DEFAULT_ROOM_TTL_SECONDS = 86400;
export const DEFAULT_MAX_PARTICIPANTS_PER_ROOM = 30;
export const DEFAULT_MAX_NAME_LENGTH = 30;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadWorkerConfig(env?: WorkerConfigEnv): Config {
  return {
    roomTtlSeconds: parsePositiveInt(env?.ROOM_TTL_SECONDS, DEFAULT_ROOM_TTL_SECONDS),
    maxParticipantsPerRoom: parsePositiveInt(
      env?.MAX_PARTICIPANTS_PER_ROOM,
      DEFAULT_MAX_PARTICIPANTS_PER_ROOM,
    ),
    maxNameLength: DEFAULT_MAX_NAME_LENGTH,
  };
}
