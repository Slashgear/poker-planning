import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { serveStatic } from "@hono/node-server/serve-static";
import { randomInt } from "crypto";
import { existsSync } from "fs";
import { RoomStorage, type Room, type RoomState } from "./storage.js";
import { createRoomRateLimiter, rateLimiter, securityHeaders } from "./security.js";
import { createOpenAPIApp } from "./openapi.js";

// Constants
const MAX_BODY_SIZE = 1024; // 1KB

// State
export const storage = new RoomStorage();
export const roomClients = new Map<string, Set<(data: RoomState) => void>>();

// Generate short room code (6 characters)
async function generateRoomCode(): Promise<string> {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // No confusing chars (0/O, 1/I/L)
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += chars.charAt(randomInt(chars.length));
  }
  // Ensure uniqueness
  if (await storage.roomExists(code)) {
    return generateRoomCode();
  }
  return code;
}

// Generate session ID
function generateSessionId(): string {
  return crypto.randomUUID();
}

// Get room state for broadcasting
function getRoomState(room: Room): RoomState {
  return {
    code: room.code,
    members: Array.from(room.members.values()).map((m) => ({
      id: m.id,
      name: m.name,
      vote: room.showResults ? m.vote : m.vote !== null ? "hidden" : null,
    })),
    showResults: room.showResults,
  };
}

// Broadcast to all clients in a room
async function broadcastToRoom(roomCode: string) {
  const room = await storage.getRoom(roomCode);
  if (!room) return;

  const clients = roomClients.get(roomCode);
  if (!clients) return;

  const state = getRoomState(room);
  clients.forEach((sendUpdate) => sendUpdate(state));
}

export const app = new Hono();

// HTTP logger (disabled in test environment)
if (process.env.NODE_ENV !== "test") {
  app.use("*", logger());
}

// Security headers
app.use("/*", securityHeaders);

// CORS: only the Vite dev server is on another origin, production is same-origin
if (process.env.NODE_ENV !== "production") {
  app.use("/*", cors({ origin: "http://localhost:5173", credentials: true }));
}

// Request limits
app.use("/api/*", rateLimiter);
app.on("POST", "/api/rooms", createRoomRateLimiter);
app.use(
  "/api/*",
  bodyLimit({
    maxSize: MAX_BODY_SIZE,
    onError: (c) => c.json({ error: "Payload too large" }, 413),
  }),
);

// Create OpenAPI-enabled API routes
const api = createOpenAPIApp(
  storage,
  roomClients,
  generateRoomCode,
  generateSessionId,
  getRoomState,
  broadcastToRoom,
);

// Mount API
app.route("/api", api);

// Serve static files in production
const distPath = "./dist";
if (existsSync(distPath)) {
  // Assets with hash in filename - cache for 1 year (immutable)
  app.use("/assets/*", async (c, next) => {
    await next();
    c.header("Cache-Control", "public, max-age=31536000, immutable");
  });
  app.use("/assets/*", serveStatic({ root: distPath, precompressed: true }));

  // Other static files (favicon, etc) - cache for 1 day
  app.use("/*", async (c, next) => {
    await next();
    if (!c.req.path.startsWith("/api")) {
      c.header("Cache-Control", "public, max-age=86400");
    }
  });
  app.use("/*", serveStatic({ root: distPath, precompressed: true }));

  // SPA fallback - serve index.html with appropriate status code
  app.get("*", async (c) => {
    const path = c.req.path;

    // Known frontend routes (exact matches or patterns)
    const validRoutes = [
      "/",
      /^\/room\/[A-Z0-9]{6}$/i, // Room codes are 6 chars
    ];

    // Check if path matches any valid route
    const isValidRoute = validRoutes.some((route) => {
      if (typeof route === "string") {
        return path === route;
      }
      return route.test(path);
    });

    // Set cache header
    c.header("Cache-Control", "no-store");

    // Serve index.html but with 404 status for invalid routes
    const response = await serveStatic({
      root: distPath,
      path: "index.html",
      precompressed: true,
    })(c);

    // If route is invalid, return with 404 status
    if (!isValidRoute && response) {
      return c.html(await response.text(), 404);
    }

    return response;
  });
  console.log("📦 Serving static files from dist/");
}
