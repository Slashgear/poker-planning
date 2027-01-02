import type { Hono } from "hono";
import { serveStatic } from "hono/bun";

// Serve the built frontend, with its precompressed files
export function serveFrontend(app: Hono, distPath: string) {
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
  app.get("*", async (c, next) => {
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

    // Serve index.html but with 404 status for invalid routes. The status is set first:
    // the file is already compressed, so its content must never be read as text.
    if (!isValidRoute) {
      c.status(404);
    }
    return serveStatic({ root: distPath, path: "index.html", precompressed: true })(c, next);
  });
}
