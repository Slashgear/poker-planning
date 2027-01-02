import { getRedisClient } from "./redis.js";
import type { Redis } from "ioredis";

// Types
export interface Member {
  id: string; // Public ID, sent to the whole room. Never the session ID.
  name: string;
  vote: number | string | null;
  lastActivity: number;
}

export interface Room {
  code: string;
  members: Map<string, Member>; // Keyed by session ID, which must stay secret
  showResults: boolean;
  createdAt: number;
}

export interface RoomState {
  code: string;
  members: Array<{
    id: string;
    name: string;
    vote: number | string | null;
  }>;
  showResults: boolean;
}

export interface GlobalStats {
  cumulative: {
    rooms: number;
    participants: number;
    votes: number;
  };
  active: {
    rooms: number;
    participants: number;
    votes: number;
  };
}

// Constants
const ROOM_TTL = 2 * 60 * 60; // 2 hours in seconds
const ROOM_KEY_PREFIX = "room:";
const EMPTY_ROOM_GRACE_PERIOD = 60 * 60 * 1000; // 60 minutes - grace period before deleting empty rooms
const MAX_UPDATE_ATTEMPTS = 50; // Only reached if other instances keep saving the same room
const STATS_CACHE_TTL = 30; // 30 seconds - cache active stats to reduce Redis load
const STATS_CACHE_KEY = "stats:active:cache";

// Save a room only if it has not changed since it was read, and keep its expiry
const REPLACE_SCRIPT = `
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
local ttl = redis.call("PTTL", KEYS[1])
redis.call("SET", KEYS[1], ARGV[2], "PX", ttl > 0 and ttl or ${ROOM_TTL * 1000})
return 1
`;

// Delete a room only if it has not changed since it was read
const DELETE_SCRIPT = `
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call("DEL", KEYS[1])
`;

// Serialize room to JSON (convert Map to array)
function serializeRoom(room: Room): string {
  return JSON.stringify({
    code: room.code,
    members: Array.from(room.members.entries()),
    showResults: room.showResults,
    createdAt: room.createdAt,
  });
}

// Deserialize room from JSON (convert array back to Map)
function deserializeRoom(data: string): Room {
  const parsed = JSON.parse(data);
  return {
    code: parsed.code,
    members: new Map(parsed.members),
    showResults: parsed.showResults,
    createdAt: parsed.createdAt,
  };
}

export class RoomStorage {
  private redis: Redis;
  private pendingUpdates = new Map<string, Promise<void>>();

  constructor() {
    this.redis = getRedisClient();
  }

  private getRoomKey(code: string): string {
    return `${ROOM_KEY_PREFIX}${code}`;
  }

  async createRoom(code: string): Promise<Room> {
    const room: Room = {
      code,
      members: new Map(),
      showResults: false,
      createdAt: Date.now(),
    };

    await this.redis.setex(this.getRoomKey(code), ROOM_TTL, serializeRoom(room));

    console.log(`[ROOM_CREATED] Room ${code} created with TTL ${ROOM_TTL}s (${ROOM_TTL / 3600}h)`);

    // Increment cumulative rooms counter
    await this.incrementStat("rooms");

    return room;
  }

  async getRoom(code: string): Promise<Room | null> {
    const data = await this.redis.get(this.getRoomKey(code));
    if (!data) {
      console.log(
        `[ROOM_NOT_FOUND] Room ${code} not found in Redis - may have expired or been deleted`,
      );
      return null;
    }
    return deserializeRoom(data);
  }

  /**
   * Read a room, change it and save it, without losing what others save meanwhile.
   * Updates of a room run one after the other in this process. If another instance
   * saved the room in between, the change is applied again to the latest version.
   * @param change - Changes the room in place. May run several times: no side effects.
   * @returns The saved room and the result of `change`, or null if the room is gone
   */
  async updateRoom<T>(
    code: string,
    change: (room: Room) => T,
  ): Promise<{ room: Room; result: T } | null> {
    const previous = this.pendingUpdates.get(code) ?? Promise.resolve();
    const update = previous.then(() => this.applyUpdate(code, change));
    // A failed update must not block the next ones
    const settled = update.then(
      () => {},
      () => {},
    );
    this.pendingUpdates.set(code, settled);

    try {
      return await update;
    } finally {
      if (this.pendingUpdates.get(code) === settled) {
        this.pendingUpdates.delete(code);
      }
    }
  }

  private async applyUpdate<T>(
    code: string,
    change: (room: Room) => T,
  ): Promise<{ room: Room; result: T } | null> {
    const key = this.getRoomKey(code);

    for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt++) {
      const before = await this.redis.get(key);
      if (!before) return null;

      const room = deserializeRoom(before);
      const result = change(room);
      const after = serializeRoom(room);

      if (
        after === before ||
        (await this.redis.eval(REPLACE_SCRIPT, 1, key, before, after)) === 1
      ) {
        return { room, result };
      }
    }

    throw new Error(`Room ${code} could not be saved after ${MAX_UPDATE_ATTEMPTS} attempts`);
  }

  async deleteRoom(code: string): Promise<void> {
    await this.redis.del(this.getRoomKey(code));
  }

  async roomExists(code: string): Promise<boolean> {
    const exists = await this.redis.exists(this.getRoomKey(code));
    return exists === 1;
  }

  /**
   * Scan Redis keys matching a pattern using SCAN (non-blocking).
   * Uses SCAN instead of KEYS to avoid blocking Redis at scale.
   * @param pattern - Redis key pattern (e.g., "room:*")
   * @param count - Hint for number of keys per iteration (default: 100)
   * @returns Array of matching keys
   */
  private async scanKeys(pattern: string, count = 100): Promise<string[]> {
    const keys: string[] = [];
    let cursor = "0";

    do {
      const [newCursor, batch] = await this.redis.scan(cursor, "MATCH", pattern, "COUNT", count);

      keys.push(...batch);
      cursor = newCursor;
    } while (cursor !== "0");

    return keys;
  }

  // Cleanup inactive members across all rooms
  async cleanupInactiveMembers(inactivityTimeout: number): Promise<void> {
    const now = Date.now();
    const pattern = `${ROOM_KEY_PREFIX}*`;

    // Get all room keys using SCAN (non-blocking)
    const keys = await this.scanKeys(pattern);

    console.log(`[CLEANUP_START] Starting cleanup cycle: ${keys.length} active room(s)`);

    for (const key of keys) {
      const updated = await this.updateRoom(key.slice(ROOM_KEY_PREFIX.length), (room) => {
        const removed: Array<{ id: string; inactiveDuration: number }> = [];
        for (const [sessionId, member] of room.members) {
          const inactiveDuration = now - member.lastActivity;
          if (inactiveDuration > inactivityTimeout) {
            removed.push({
              id: member.id,
              inactiveDuration: Math.round(inactiveDuration / 1000), // Convert to seconds
            });
            room.members.delete(sessionId);
          }
        }
        return removed;
      });
      if (!updated) continue;

      const { room, result: inactiveMembersRemoved } = updated;

      // Log inactive member removals
      if (inactiveMembersRemoved.length > 0) {
        console.log(
          `[CLEANUP_INACTIVE_MEMBERS] Room ${room.code}: Removed ${inactiveMembersRemoved.length} inactive member(s)`,
          {
            roomCode: room.code,
            roomAge: Math.round((now - room.createdAt) / 1000),
            remainingMembers: room.members.size,
            removedMembers: inactiveMembersRemoved,
          },
        );
      }

      // Delete room if empty AND past grace period
      if (room.members.size === 0) {
        const roomAge = now - room.createdAt;
        // Only delete empty rooms that are older than the grace period
        // This prevents race condition where room is deleted before first member joins
        if (roomAge > EMPTY_ROOM_GRACE_PERIOD) {
          console.log(
            `[CLEANUP_EMPTY_ROOM] Room ${room.code}: Deleting empty room past grace period`,
            {
              roomCode: room.code,
              roomAge: Math.round(roomAge / 1000),
              gracePeriod: Math.round(EMPTY_ROOM_GRACE_PERIOD / 1000),
              hadInactiveMembers: inactiveMembersRemoved.length > 0,
            },
          );
          // Kept if someone joined in the meantime
          await this.redis.eval(DELETE_SCRIPT, 1, key, serializeRoom(room));
        } else if (inactiveMembersRemoved.length > 0) {
          console.log(
            `[CLEANUP_EMPTY_ROOM_GRACE] Room ${room.code}: Empty but within grace period, preserving room`,
            {
              roomCode: room.code,
              roomAge: Math.round(roomAge / 1000),
              gracePeriod: Math.round(EMPTY_ROOM_GRACE_PERIOD / 1000),
            },
          );
        }
      }
    }
  }

  async incrementStat(statName: string): Promise<void> {
    try {
      const key = `stats:${statName}:total`;
      await this.redis.incr(key);
    } catch (error) {
      console.error(`[STATS_INCREMENT_ERROR] Failed to increment ${statName}:`, error);
      // Non-blocking: don't throw, stats are non-critical
    }
  }

  async getStats(): Promise<GlobalStats> {
    try {
      // Try to get cached stats first (for active stats only)
      const cached = await this.redis.get(STATS_CACHE_KEY);
      if (cached) {
        const cachedData = JSON.parse(cached) as GlobalStats;
        console.log("[STATS_CACHE_HIT] Returning cached stats");
        return cachedData;
      }

      // Cache miss - calculate stats from scratch
      console.log("[STATS_CACHE_MISS] Calculating fresh stats");

      // Get cumulative stats from Redis counters
      const [totalRooms, totalParticipants, totalVotes] = await Promise.all([
        this.redis.get("stats:rooms:total"),
        this.redis.get("stats:participants:total"),
        this.redis.get("stats:votes:total"),
      ]);

      // Calculate active stats by scanning all rooms using SCAN (non-blocking)
      const pattern = `${ROOM_KEY_PREFIX}*`;
      const keys = await this.scanKeys(pattern);

      let activeParticipants = 0;
      let activeVotes = 0;

      for (const key of keys) {
        const data = await this.redis.get(key);
        if (!data) continue;

        const room = deserializeRoom(data);
        activeParticipants += room.members.size;

        // Count non-null votes
        for (const member of room.members.values()) {
          if (member.vote !== null) {
            activeVotes++;
          }
        }
      }

      const stats: GlobalStats = {
        cumulative: {
          rooms: parseInt(totalRooms || "0", 10),
          participants: parseInt(totalParticipants || "0", 10),
          votes: parseInt(totalVotes || "0", 10),
        },
        active: {
          rooms: keys.length,
          participants: activeParticipants,
          votes: activeVotes,
        },
      };

      // Cache the calculated stats with TTL
      await this.redis.setex(STATS_CACHE_KEY, STATS_CACHE_TTL, JSON.stringify(stats));

      return stats;
    } catch (error) {
      console.error("[STATS_FETCH_ERROR] Failed to fetch stats:", error);
      // Return zeros on error
      return {
        cumulative: { rooms: 0, participants: 0, votes: 0 },
        active: { rooms: 0, participants: 0, votes: 0 },
      };
    }
  }
}
