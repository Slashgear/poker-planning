import { getRedisClient } from "./redis.js";
import type { Context, Next } from "hono";

// Valid vote values for Fibonacci sequence
const VALID_VOTES = [1, 2, 3, 5, 8, 13, 21, 34, 55, 89, "?", "☕"];

// Validation functions
export function isValidVote(value: unknown): boolean {
  return VALID_VOTES.includes(value as never) || value === null;
}

export function isValidName(name: unknown): boolean {
  if (typeof name !== "string") return false;
  return name.length > 0 && name.length <= 50;
}

export function isValidRoomCode(code: unknown): boolean {
  if (typeof code !== "string") return false;
  return /^[A-Z0-9]{6}$/.test(code);
}

// Session IDs are only accepted in the format issued by the server
export function isValidSessionId(id: unknown): id is string {
  if (typeof id !== "string") return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
}

// Client address from X-Forwarded-For. Each proxy appends the address it saw, so only the
// last entries can be trusted. Set TRUSTED_PROXY_HOPS to the number of proxies in front of
// the app. Without it, the first entry is used: clients can forge it, but users are never
// all counted together behind the address of a proxy.
export function getClientIp(forwardedFor: string | undefined, trustedHops: number): string {
  const entries = (forwardedFor ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const index = trustedHops > 0 ? Math.max(entries.length - trustedHops, 0) : 0;
  return (entries[index] ?? "unknown").slice(0, 64);
}

// Rate limiting using Redis, per client address. A whole team can share one address.
const RATE_LIMIT_WINDOW = 60 * 1000; // 1 minute

function createRateLimiter(scope: string, maxRequests: number) {
  return async (c: Context, next: Next) => {
    // Skip in development/test, and for the platform health check
    if (process.env.NODE_ENV !== "production" || c.req.path === "/api/health") {
      return next();
    }

    const ip = getClientIp(
      c.req.header("x-forwarded-for"),
      Number(process.env.TRUSTED_PROXY_HOPS) || 0,
    );
    const window = Math.floor(Date.now() / RATE_LIMIT_WINDOW);
    const key = `rate_limit:${scope}:${ip}:${window}`;

    let current = 0;
    try {
      const redis = getRedisClient();
      current = await redis.incr(key);
      await redis.pexpire(key, RATE_LIMIT_WINDOW);
    } catch (error) {
      // Fail open - allow request if Redis is down
      console.error("Rate limiter error:", error);
    }

    if (current > maxRequests) {
      return c.json({ error: "Too many requests" }, 429);
    }
    return next();
  };
}

export const rateLimiter = createRateLimiter("api", 600);
export const createRoomRateLimiter = createRateLimiter("create_room", 30);

// Security headers middleware
export async function securityHeaders(c: Context, next: Next) {
  await next();

  c.header("X-Frame-Options", "DENY");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-XSS-Protection", "1; mode=block");
  c.header("Referrer-Policy", "strict-origin-when-cross-origin");
  c.header("Permissions-Policy", "geolocation=(), microphone=(), camera=()");

  // Skip CSP for Swagger UI docs page (needs inline scripts and styles)
  const isDocsPage = c.req.path === "/api/docs";

  // Content Security Policy (production only, except for docs page)
  const isProduction = process.env.NODE_ENV === "production";
  if (isProduction && !isDocsPage) {
    const csp = [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'", // Tailwind needs unsafe-inline
      "img-src 'self' data: https:",
      "font-src 'self'",
      "connect-src 'self'",
      "worker-src 'self' blob:", // Required for canvas-confetti animation
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "upgrade-insecure-requests",
    ].join("; ");

    c.header("Content-Security-Policy", csp);
  }
}
