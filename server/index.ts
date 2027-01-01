import { serve } from "@hono/node-server";
import { app, storage } from "./app.js";

const INACTIVITY_TIMEOUT = 120 * 60 * 1000; // 2 hours
const CLEANUP_INTERVAL = 60 * 1000; // 1 minute

// Cleanup inactive members and empty rooms.
// A Redis outage must not stop the server: log and retry on the next cycle.
setInterval(() => {
  storage.cleanupInactiveMembers(INACTIVITY_TIMEOUT).catch((error) => {
    console.error("[CLEANUP_ERROR]", error);
  });
}, CLEANUP_INTERVAL);

const port = process.env.PORT ? parseInt(process.env.PORT) : 3001;
console.log(`🚀 Server is running on http://localhost:${port}`);

serve({
  fetch: app.fetch,
  port,
});
