import { app, storage } from "./app.js";

const INACTIVITY_TIMEOUT = 120 * 60 * 1000; // 2 hours
const CLEANUP_INTERVAL = 60 * 1000; // 1 minute
// Must stay above the 30 seconds between two SSE pings: Bun closes silent connections
// after 10 seconds by default, which would cut the live updates.
const IDLE_TIMEOUT = 120; // seconds

// Cleanup inactive members and empty rooms.
// A Redis outage must not stop the server: log and retry on the next cycle.
setInterval(() => {
  storage.cleanupInactiveMembers(INACTIVITY_TIMEOUT).catch((error) => {
    console.error("[CLEANUP_ERROR]", error);
  });
}, CLEANUP_INTERVAL);

const port = process.env.PORT ? parseInt(process.env.PORT) : 3001;
console.log(`🚀 Server is running on http://localhost:${port}`);

Bun.serve({
  fetch: app.fetch,
  port,
  idleTimeout: IDLE_TIMEOUT,
});

// In the Docker image the server is PID 1, which ignores SIGTERM unless it is handled:
// without this, each stop or deployment waits for the forced kill.
process.on("SIGTERM", () => process.exit(0));
