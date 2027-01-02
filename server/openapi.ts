import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { swaggerUI } from "@hono/swagger-ui";
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { RoomStorage, type Member, type RoomState } from "./storage.js";
import { isValidVote, isValidName, isValidRoomCode, isValidSessionId } from "./security.js";

// Constants
const SESSION_DURATION = 2 * 60 * 60 * 1000; // 2 hours
const MAX_MEMBERS_PER_ROOM = 100;
const MAX_STREAMS_PER_ROOM = 300; // A member can have several tabs open
const SSE_PING_INTERVAL = 30000; // 30 seconds

// Session of the caller, ignored if it was not issued by this server
function getSessionId(c: Context): string | undefined {
  const sessionId = getCookie(c, "session_id");
  return isValidSessionId(sessionId) ? sessionId : undefined;
}

// Zod schemas
const RoomCodeSchema = z
  .string()
  .length(6)
  .regex(/^[A-Z0-9]{6}$/)
  .openapi({ example: "ABC123", description: "6-character room code" });

const ErrorSchema = z
  .object({
    error: z.string().openapi({ example: "Room not found" }),
  })
  .openapi("Error");

const SuccessSchema = z
  .object({
    success: z.boolean().openapi({ example: true }),
  })
  .openapi("Success");

const StatsSchema = z
  .object({
    cumulative: z
      .object({
        rooms: z.number().int().openapi({ example: 1523 }),
        participants: z.number().int().openapi({ example: 8947 }),
        votes: z.number().int().openapi({ example: 45231 }),
      })
      .openapi({ description: "Total historical statistics" }),
    active: z
      .object({
        rooms: z.number().int().openapi({ example: 12 }),
        participants: z.number().int().openapi({ example: 68 }),
        votes: z.number().int().openapi({ example: 203 }),
      })
      .openapi({ description: "Currently active statistics" }),
  })
  .openapi("Stats");

const MemberInfoSchema = z
  .object({
    id: z.string().openapi({ example: "abc123def456" }),
    name: z.string().openapi({ example: "Alice" }),
  })
  .openapi("MemberInfo");

const RoomInfoSchema = z
  .object({
    code: z.string().openapi({ example: "ABC123" }),
    memberCount: z.number().int().openapi({ example: 5 }),
    currentMember: MemberInfoSchema.nullable().openapi({
      description: "Information about the current member (if authenticated)",
    }),
  })
  .openapi("RoomInfo");

const MemberSchema = z
  .object({
    id: z.string().openapi({ example: "abc123def456" }),
    name: z.string().openapi({ example: "Alice" }),
    vote: z.union([z.number().int(), z.enum(["?", "☕"]), z.null()]).openapi({ example: 5 }),
  })
  .openapi("Member");

// RoomState schema for SSE events (not used in OpenAPI routes since SSE isn't documented)
const _RoomStateSchema = z
  .object({
    code: z.string().openapi({ example: "ABC123" }),
    members: z.array(MemberSchema),
    showResults: z.boolean().openapi({ example: false }),
  })
  .openapi("RoomState");

const VoteValueSchema = z
  .union([
    z.enum(["1", "2", "3", "5", "8", "13", "21", "34", "55", "89"]),
    z
      .number()
      .int()
      .refine((v) => [1, 2, 3, 5, 8, 13, 21, 34, 55, 89].includes(v)),
    z.enum(["?", "☕"]),
    z.null(),
  ])
  .openapi({
    example: 5,
    description: "Fibonacci number, '?' for unsure, '☕' for break, or null",
  });

// Helper to create app with dependencies
export function createOpenAPIApp(
  storage: RoomStorage,
  roomClients: Map<string, Set<(data: RoomState) => void>>,
  generateRoomCode: () => Promise<string>,
  generateSessionId: () => string,
  getRoomState: (room: any) => RoomState,
  broadcastToRoom: (code: string) => Promise<void>,
) {
  const app = new OpenAPIHono();

  // Health check route
  const healthRoute = createRoute({
    method: "get",
    path: "/health",
    tags: ["health"],
    responses: {
      200: {
        description: "API is healthy",
        content: {
          "application/json": {
            schema: z.object({
              status: z.string().openapi({ example: "ok" }),
            }),
          },
        },
      },
    },
  });

  app.openapi(healthRoute, (c) => {
    return c.json({ status: "ok" });
  });

  // Stats route
  const statsRoute = createRoute({
    method: "get",
    path: "/stats",
    tags: ["stats"],
    summary: "Get global statistics",
    description:
      "Retrieves global platform statistics including both cumulative (all-time) and active (current) metrics",
    responses: {
      200: {
        description: "Statistics retrieved successfully",
        content: {
          "application/json": {
            schema: StatsSchema,
          },
        },
      },
    },
  });

  app.openapi(statsRoute, async (c) => {
    const stats = await storage.getStats();
    return c.json(stats);
  });

  // Create room route
  const createRoomRoute = createRoute({
    method: "post",
    path: "/rooms",
    tags: ["rooms"],
    summary: "Create a new room",
    description: "Creates a new poker planning room with a unique 6-character code",
    responses: {
      200: {
        description: "Room created successfully",
        content: {
          "application/json": {
            schema: z.object({
              code: RoomCodeSchema,
            }),
          },
        },
      },
    },
  });

  app.openapi(createRoomRoute, async (c) => {
    const code = await generateRoomCode();
    await storage.createRoom(code);
    return c.json({ code });
  });

  // Get room info route
  const getRoomRoute = createRoute({
    method: "get",
    path: "/rooms/{code}",
    tags: ["rooms"],
    summary: "Get room information",
    description: "Retrieves basic information about a room",
    request: {
      params: z.object({
        code: RoomCodeSchema,
      }),
    },
    responses: {
      200: {
        description: "Room information retrieved successfully",
        content: {
          "application/json": {
            schema: RoomInfoSchema,
          },
        },
      },
      404: {
        description: "Room not found",
        content: {
          "application/json": {
            schema: ErrorSchema,
          },
        },
      },
    },
  });

  app.openapi(getRoomRoute, async (c) => {
    const code = c.req.param("code").toUpperCase();
    const room = await storage.getRoom(code);

    if (!room) {
      return c.json({ error: "Room not found" }, 404);
    }

    const sessionId = getSessionId(c);
    const currentMember = sessionId ? room.members.get(sessionId) : null;

    return c.json({
      code: room.code,
      memberCount: room.members.size,
      currentMember: currentMember
        ? {
            id: currentMember.id,
            name: currentMember.name,
          }
        : null,
    });
  });

  // Join room route
  const joinRoomRoute = createRoute({
    method: "post",
    path: "/rooms/{code}/join",
    tags: ["rooms", "members"],
    summary: "Join a room",
    description:
      "Join an existing room with a unique name. Sets a session cookie for authentication.",
    request: {
      params: z.object({
        code: RoomCodeSchema,
      }),
      body: {
        content: {
          "application/json": {
            schema: z.object({
              name: z.string().min(1).max(50).openapi({
                example: "Alice",
                description: "Member name (unique within room)",
              }),
            }),
          },
        },
      },
    },
    responses: {
      200: {
        description: "Successfully joined the room",
        headers: z.object({
          "Set-Cookie": z.string().openapi({
            example: "session_id=abc123; Path=/; HttpOnly; SameSite=Lax; Max-Age=7200",
          }),
        }),
        content: {
          "application/json": {
            schema: z.object({
              success: z.boolean().openapi({ example: true }),
              memberId: z.string().openapi({ example: "abc123def456" }),
              name: z.string().openapi({ example: "Alice" }),
            }),
          },
        },
      },
      400: {
        description: "Invalid request",
        content: {
          "application/json": {
            schema: ErrorSchema,
          },
        },
      },
      403: {
        description: "Room is full",
        content: {
          "application/json": {
            schema: ErrorSchema,
          },
        },
      },
      404: {
        description: "Room not found",
        content: {
          "application/json": {
            schema: ErrorSchema,
          },
        },
      },
      409: {
        description: "Name already taken",
        content: {
          "application/json": {
            schema: ErrorSchema,
          },
        },
      },
    },
  });

  app.openapi(joinRoomRoute, async (c) => {
    const code = c.req.param("code").toUpperCase();
    const { name } = await c.req.json();

    // Validate room code
    if (!isValidRoomCode(code)) {
      return c.json({ error: "Invalid room code" }, 400);
    }

    // Validate name
    if (!isValidName(name)) {
      return c.json({ error: "Name must be between 1 and 50 characters" }, 400);
    }

    // Create or get session
    const sessionId = getSessionId(c) ?? generateSessionId();

    const updated = await storage.updateRoom(code, (room) => {
      // Check if name is unique in room
      const nameExists = Array.from(room.members.values()).some(
        (m) => m.name.toLowerCase() === name.toLowerCase(),
      );
      if (nameExists) return "name-taken";

      const existingMember = room.members.get(sessionId);
      if (!existingMember && room.members.size >= MAX_MEMBERS_PER_ROOM) return "full";

      // Create member. The public ID is sent to the whole room, the session ID never is.
      const member: Member = {
        id: existingMember?.id ?? crypto.randomUUID(),
        name,
        vote: null,
        lastActivity: Date.now(),
      };
      room.members.set(sessionId, member);
      return member;
    });

    if (!updated) {
      return c.json({ error: "Room not found" }, 404);
    }
    const { room, result: member } = updated;
    if (member === "name-taken") {
      return c.json({ error: "Name already taken in this room" }, 409);
    }
    if (member === "full") {
      return c.json({ error: "Room is full" }, 403);
    }

    // Increment cumulative participants counter
    await storage.incrementStat("participants");

    console.log(`[MEMBER_JOINED] Room ${code}: Member ${member.id} joined`, {
      roomCode: code,
      memberId: member.id,
      totalMembers: room.members.size,
    });

    // Set cookie
    setCookie(c, "session_id", sessionId, {
      httpOnly: true,
      maxAge: SESSION_DURATION / 1000,
      sameSite: "Lax",
      // Not forced in production: self-hosted instances can run over plain HTTP
      secure: c.req.header("x-forwarded-proto") === "https",
      path: "/",
    });

    await broadcastToRoom(code);

    return c.json({
      success: true,
      memberId: member.id,
      name,
    });
  });

  // Vote route
  const voteRoute = createRoute({
    method: "post",
    path: "/rooms/{code}/vote",
    tags: ["voting"],
    summary: "Submit a vote",
    description: "Submit or update your vote for the current estimation",
    security: [{ cookieAuth: [] }],
    request: {
      params: z.object({
        code: RoomCodeSchema,
      }),
      body: {
        content: {
          "application/json": {
            schema: z.object({
              value: VoteValueSchema,
            }),
          },
        },
      },
    },
    responses: {
      200: {
        description: "Vote submitted successfully",
        content: {
          "application/json": {
            schema: SuccessSchema,
          },
        },
      },
      400: {
        description: "Invalid vote value or room code",
        content: {
          "application/json": {
            schema: ErrorSchema,
          },
        },
      },
      401: {
        description: "Not authenticated",
        content: {
          "application/json": {
            schema: ErrorSchema,
          },
        },
      },
      403: {
        description: "Not a member of this room",
        content: {
          "application/json": {
            schema: ErrorSchema,
          },
        },
      },
      404: {
        description: "Room not found",
        content: {
          "application/json": {
            schema: ErrorSchema,
          },
        },
      },
    },
  });

  app.openapi(voteRoute, async (c) => {
    const code = c.req.param("code").toUpperCase();
    const { value } = await c.req.json();

    // Validate room code
    if (!isValidRoomCode(code)) {
      return c.json({ error: "Invalid room code" }, 400);
    }

    // Validate vote value
    if (!isValidVote(value)) {
      return c.json({ error: "Invalid vote value" }, 400);
    }

    const sessionId = getSessionId(c);
    const updated = await storage.updateRoom(code, (room) => {
      const member = sessionId ? room.members.get(sessionId) : undefined;
      if (!member) return null;

      const previousVote = member.vote;
      member.vote = value;
      member.lastActivity = Date.now();
      return { isFirstVote: previousVote === null && value !== null };
    });

    if (!updated) {
      return c.json({ error: "Room not found" }, 404);
    }
    if (!sessionId) {
      return c.json({ error: "Not authenticated" }, 401);
    }
    if (!updated.result) {
      return c.json({ error: "Not a member of this room" }, 403);
    }

    // Increment cumulative votes counter only on first vote (not on vote changes)
    if (updated.result.isFirstVote) {
      await storage.incrementStat("votes");
    }

    await broadcastToRoom(code);

    return c.json({ success: true });
  });

  // Reveal votes route
  const revealRoute = createRoute({
    method: "post",
    path: "/rooms/{code}/reveal",
    tags: ["voting"],
    summary: "Reveal all votes",
    description: "Reveal all votes in the room. Any member can trigger this.",
    security: [{ cookieAuth: [] }],
    request: {
      params: z.object({
        code: RoomCodeSchema,
      }),
    },
    responses: {
      200: {
        description: "Votes revealed successfully",
        content: {
          "application/json": {
            schema: SuccessSchema,
          },
        },
      },
      403: {
        description: "Not a member of this room",
        content: {
          "application/json": {
            schema: ErrorSchema,
          },
        },
      },
      404: {
        description: "Room not found",
        content: {
          "application/json": {
            schema: ErrorSchema,
          },
        },
      },
    },
  });

  app.openapi(revealRoute, async (c) => {
    const code = c.req.param("code").toUpperCase();

    const sessionId = getSessionId(c);
    const updated = await storage.updateRoom(code, (room) => {
      if (!sessionId || !room.members.has(sessionId)) return false;

      room.showResults = true;
      return true;
    });

    if (!updated) {
      return c.json({ error: "Room not found" }, 404);
    }
    if (!updated.result) {
      return c.json({ error: "Not a member of this room" }, 403);
    }

    await broadcastToRoom(code);

    return c.json({ success: true });
  });

  // Reset votes route
  const resetRoute = createRoute({
    method: "post",
    path: "/rooms/{code}/reset",
    tags: ["voting"],
    summary: "Reset the voting session",
    description: "Reset the current voting session. Clears all votes and hides results.",
    security: [{ cookieAuth: [] }],
    request: {
      params: z.object({
        code: RoomCodeSchema,
      }),
    },
    responses: {
      200: {
        description: "Voting session reset successfully",
        content: {
          "application/json": {
            schema: SuccessSchema,
          },
        },
      },
      403: {
        description: "Not a member of this room",
        content: {
          "application/json": {
            schema: ErrorSchema,
          },
        },
      },
      404: {
        description: "Room not found",
        content: {
          "application/json": {
            schema: ErrorSchema,
          },
        },
      },
    },
  });

  app.openapi(resetRoute, async (c) => {
    const code = c.req.param("code").toUpperCase();

    const sessionId = getSessionId(c);
    const updated = await storage.updateRoom(code, (room) => {
      if (!sessionId || !room.members.has(sessionId)) return false;

      room.showResults = false;
      for (const member of room.members.values()) {
        member.vote = null;
      }
      return true;
    });

    if (!updated) {
      return c.json({ error: "Room not found" }, 404);
    }
    if (!updated.result) {
      return c.json({ error: "Not a member of this room" }, 403);
    }

    await broadcastToRoom(code);

    return c.json({ success: true });
  });

  // Remove member route
  const removeMemberRoute = createRoute({
    method: "delete",
    path: "/rooms/{code}/members/{memberId}",
    tags: ["members"],
    summary: "Remove a member from the room",
    description: "Remove a member from the room. Any member can remove others.",
    security: [{ cookieAuth: [] }],
    request: {
      params: z.object({
        code: RoomCodeSchema,
        memberId: z.string().openapi({ example: "abc123def456" }),
      }),
    },
    responses: {
      200: {
        description: "Member removed successfully",
        content: {
          "application/json": {
            schema: SuccessSchema,
          },
        },
      },
      403: {
        description: "Not a member of this room",
        content: {
          "application/json": {
            schema: ErrorSchema,
          },
        },
      },
      404: {
        description: "Room or member not found",
        content: {
          "application/json": {
            schema: ErrorSchema,
          },
        },
      },
    },
  });

  app.openapi(removeMemberRoute, async (c) => {
    const code = c.req.param("code").toUpperCase();
    const memberId = c.req.param("memberId");

    const sessionId = getSessionId(c);
    const updated = await storage.updateRoom(code, (room) => {
      const removedBy = sessionId ? room.members.get(sessionId) : undefined;
      if (!removedBy) return "not-a-member";

      const target = Array.from(room.members).find(([, m]) => m.id === memberId);
      if (!target) return "not-found";

      room.members.delete(target[0]);
      return removedBy;
    });

    if (!updated) {
      return c.json({ error: "Room not found" }, 404);
    }
    const { room, result: removedBy } = updated;
    if (removedBy === "not-a-member") {
      return c.json({ error: "Not a member of this room" }, 403);
    }
    if (removedBy === "not-found") {
      return c.json({ error: "Member not found" }, 404);
    }

    console.log(`[MEMBER_REMOVED_MANUALLY] Room ${code}: Member ${memberId} removed`, {
      roomCode: code,
      removedMemberId: memberId,
      removedBy: removedBy.id,
      remainingMembers: room.members.size,
    });

    await broadcastToRoom(code);

    return c.json({ success: true });
  });

  // SSE events route (not documented in OpenAPI as it's SSE)
  app.get("/rooms/:code/events", async (c) => {
    const code = c.req.param("code").toUpperCase();
    const room = await storage.getRoom(code);

    if (!room) {
      return c.json({ error: "Room not found" }, 404);
    }

    // Only members can follow the room
    const sessionId = getSessionId(c);
    const member = sessionId ? room.members.get(sessionId) : undefined;
    if (!sessionId || !member) {
      return c.json({ error: "Not a member of this room" }, 403);
    }

    const memberId = member.id;
    if ((roomClients.get(code)?.size ?? 0) >= MAX_STREAMS_PER_ROOM) {
      return c.json({ error: "Too many connections" }, 429);
    }

    return streamSSE(c, async (stream) => {
      const sendUpdate = (data: RoomState) => {
        // Stop sending the room to someone who was removed from it
        if (!data.members.some((m) => m.id === memberId)) {
          unsubscribe();
          void stream.close();
          return;
        }
        void stream.writeSSE({
          data: JSON.stringify(data),
          event: "update",
        });
      };

      const unsubscribe = () => {
        const clients = roomClients.get(code);
        clients?.delete(sendUpdate);
        if (clients?.size === 0) {
          roomClients.delete(code);
        }
      };

      // Add client to room
      const clients = roomClients.get(code) ?? new Set();
      clients.add(sendUpdate);
      roomClients.set(code, clients);
      stream.onAbort(unsubscribe);

      try {
        // Read the room again after each wait: update the activity, send the state, ping
        for (let first = true; !stream.aborted && !stream.closed; first = false) {
          const updated = await storage.updateRoom(code, (latestRoom) => {
            const latestMember = latestRoom.members.get(sessionId);
            if (latestMember) latestMember.lastActivity = Date.now();
            return latestMember !== undefined;
          });
          if (!updated?.result) break;

          if (first) {
            sendUpdate(getRoomState(updated.room));
          } else {
            await stream.writeSSE({ data: "ping", event: "ping" });
          }
          await stream.sleep(SSE_PING_INTERVAL);
        }
      } finally {
        unsubscribe();
      }
    });
  });

  // OpenAPI documentation
  app.doc("/openapi.json", {
    openapi: "3.0.0",
    info: {
      title: "Poker Planning API",
      version: "2.4.0",
      description: `
Collaborative poker planning web application for agile team estimation using the Fibonacci sequence.

## Features
- Dynamic rooms with shareable 6-character codes
- Real-time synchronization with Server-Sent Events
- Anonymous votes until collective reveal
- Session-based authentication with httpOnly cookies
- Automatic cleanup of inactive members (5 minutes)

## Authentication
Authentication is handled via httpOnly cookies (\`session_id\`). The cookie is automatically set when joining a room.
      `.trim(),
      contact: {
        name: "GitHub Repository",
        url: "https://github.com/Slashgear/poker-planning",
      },
      license: {
        name: "ISC",
        url: "https://opensource.org/licenses/ISC",
      },
    },
    servers: [
      {
        url: "https://poker.slashgear.dev/api",
        description: "Production server",
      },
      {
        url: "http://localhost:3001/api",
        description: "Local development server",
      },
    ],
  });

  // Swagger UI
  app.get("/docs", swaggerUI({ url: "/api/openapi.json" }));

  return app;
}
