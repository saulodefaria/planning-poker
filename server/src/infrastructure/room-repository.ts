import type { Room } from "../domain/types.js";

export interface RoomRepository {
  create(room: Room, ttlSeconds: number): Promise<void>;
  get(roomId: string): Promise<Room | null>;
  save(room: Room, ttlSeconds: number): Promise<void>;
  delete(roomId: string): Promise<void>;
}
