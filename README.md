# Planning Poker

Real-time Planning Poker app for agile estimation. Built with React, Vite, Tailwind CSS, and **Cloudflare Workers + SQLite Durable Objects** (Hibernatable WebSockets + Alarms).

## Prerequisites

- Node.js >= 22

## Setup

```bash
npm install
```

No external Redis or Docker container is required — Wrangler emulates SQLite-backed Durable Objects locally.

## Development

Run in two terminals:

```bash
# Terminal 1 - Cloudflare Worker + Durable Object (default http://localhost:8787)
npm run dev:worker

# Terminal 2 - Vite Frontend (default http://localhost:5173, proxies /api and WebSockets to Wrangler)
npm run dev:web
```

Open [http://localhost:5173](http://localhost:5173).

## Production Build & Local Preview

```bash
npm run build
npm run preview
```

Wrangler builds the Worker + SQLite Durable Object and serves `web/dist` at [http://localhost:8787](http://localhost:8787).

## Tests & Typecheck

```bash
npm run lint
npm test
```

## Hosting

Deployed to **Cloudflare Workers** at [poker.saulofaria.com](https://poker.saulofaria.com) via `npm run deploy` (and automatically on pushes to `main` via `.github/workflows/deploy.yml`).

- Each room runs in its own SQLite-backed `RoomDurableObject` instance (`ROOMS.idFromName(roomId)`).
- Real-time updates use native WebSockets with Cloudflare's **Hibernatable WebSockets API** and edge `"ping"` / `"pong"` auto-response.
- Durable Object `alarm()` handles the 3-second reveal countdown, room timer completion/reset, and 24-hour room TTL cleanup.

## Architecture

```
server/src/
  worker.ts           # Cloudflare Worker entry point (REST + WebSocket upgrade + Static Assets)
  durable-object/     # RoomDurableObject (Hibernatable WebSockets + Alarms) & RoomSession
  domain/             # Types, business rules, pure functions
  application/        # RoomService (orchestration)
  infrastructure/     # RoomRepository interface
  realtime/           # Typed JSON WebSocket protocol
  config/             # Worker environment config

web/src/
  components/         # React UI components
  hooks/              # useRoomSocket (native WebSocket), useLocalRoomIdentity, useRoomPageState
  services/           # REST calls, local persistence, page-state helpers
  pages/              # HomePage, RoomPage
```
