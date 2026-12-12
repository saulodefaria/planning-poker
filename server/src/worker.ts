import { RoomDurableObject, type WorkerEnv } from "./durable-object/room-do.js";

export { RoomDurableObject };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function getRoomStub(env: WorkerEnv, roomId: string) {
  const id = env.ROOMS.idFromName(roomId);
  return env.ROOMS.get(id);
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/health" && request.method === "GET") {
      return jsonResponse({ ok: true }, 200);
    }

    if (pathname === "/api/rooms" && request.method === "POST") {
      const body = (await request.json().catch(() => null)) as { name?: unknown } | null;
      const name = body?.name;
      if (!name || typeof name !== "string" || name.trim().length === 0) {
        return jsonResponse({ code: "INVALID_NAME", message: "Room name is required" }, 400);
      }

      const roomId = crypto.randomUUID();
      const stub = getRoomStub(env, roomId);
      return stub.fetch("https://room.internal/internal/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roomId, name }),
      });
    }

    const wsMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/ws$/);
    if (wsMatch) {
      const roomId = decodeURIComponent(wsMatch[1]);
      const stub = getRoomStub(env, roomId);
      const upgradeRequest = new Request("https://room.internal/ws", {
        method: request.method,
        headers: request.headers,
      });
      return stub.fetch(upgradeRequest);
    }

    const roomMatch = pathname.match(/^\/api\/rooms\/([^/]+)$/);
    if (roomMatch && request.method === "GET") {
      const roomId = decodeURIComponent(roomMatch[1]);
      const stub = getRoomStub(env, roomId);
      return stub.fetch(
        `https://room.internal/internal/room?roomId=${encodeURIComponent(roomId)}`,
        { method: "GET" },
      );
    }

    if (pathname.startsWith("/api/")) {
      return jsonResponse({ code: "NOT_FOUND", message: "API route not found" }, 404);
    }

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<WorkerEnv>;
