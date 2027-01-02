import { describe, it, expect, beforeEach, vi } from "bun:test";
import { RoomStorage, type Room } from "./storage.js";
import RedisMock from "ioredis-mock";

// Mock the redis module
vi.mock("./redis.js", () => {
  return {
    getRedisClient: () => new RedisMock(),
  };
});

describe("RoomStorage", () => {
  let storage: RoomStorage;

  beforeEach(async () => {
    storage = new RoomStorage();
    // Clear all keys before each test
    const redis = (storage as any).redis;
    await redis.flushall();
  });

  // Replace the whole stored room
  const save = (room: Room) =>
    storage.updateRoom(room.code, (stored) => Object.assign(stored, room));

  const member = (id: string, lastActivity = Date.now()) => ({
    id,
    name: id,
    vote: null,
    lastActivity,
  });

  describe("createRoom", () => {
    it("creates a new room with default values", async () => {
      const room = await storage.createRoom("ABC123");

      expect(room.code).toBe("ABC123");
      expect(room.members.size).toBe(0);
      expect(room.showResults).toBe(false);
      expect(room.createdAt).toBeGreaterThan(0);
    });

    it("stores the room in Redis", async () => {
      await storage.createRoom("ABC123");
      const room = await storage.getRoom("ABC123");

      expect(room).not.toBeNull();
      expect(room?.code).toBe("ABC123");
    });
  });

  describe("getRoom", () => {
    it("retrieves an existing room", async () => {
      await storage.createRoom("ABC123");
      const room = await storage.getRoom("ABC123");

      expect(room).not.toBeNull();
      expect(room?.code).toBe("ABC123");
    });

    it("returns null for non-existent room", async () => {
      const room = await storage.getRoom("NONEXISTENT");
      expect(room).toBeNull();
    });

    it("deserializes members Map correctly", async () => {
      const room = await storage.createRoom("ABC123");
      room.members.set("user1", {
        id: "user1",
        name: "Alice",
        vote: 5,
        lastActivity: Date.now(),
      });
      await save(room);

      const retrieved = await storage.getRoom("ABC123");
      expect(retrieved?.members.size).toBe(1);
      expect(retrieved?.members.get("user1")?.name).toBe("Alice");
    });
  });

  describe("updateRoom", () => {
    it("updates an existing room", async () => {
      const room = await storage.createRoom("ABC123");
      room.showResults = true;
      await save(room);

      const updated = await storage.getRoom("ABC123");
      expect(updated?.showResults).toBe(true);
    });

    it("preserves TTL when updating", async () => {
      await storage.createRoom("ABC123");

      // Get initial TTL
      const redis = (storage as any).redis;
      const ttlBefore = await redis.ttl("room:ABC123");

      // Update room
      const room = await storage.getRoom("ABC123");
      if (room) {
        room.showResults = true;
        await save(room);
      }

      // TTL should be preserved (approximately)
      const ttlAfter = await redis.ttl("room:ABC123");
      expect(ttlAfter).toBeGreaterThan(0);
      expect(Math.abs(ttlBefore - ttlAfter)).toBeLessThan(2);
    });
  });

  describe("concurrent updates", () => {
    // Another server instance saves the room right after this one has read it
    const afterNextRead = (action: () => Promise<unknown>) => {
      const redis = (storage as any).redis;
      const get = redis.get.bind(redis);
      vi.spyOn(redis, "get").mockImplementationOnce(async (key) => {
        const data = await get(key);
        await action();
        return data;
      });
    };

    it("keeps the changes of two instances", async () => {
      const other = new RoomStorage();
      const room = await storage.createRoom("ABC123");
      room.members.set("alice", member("alice"));
      room.members.set("bob", member("bob"));
      await save(room);

      afterNextRead(() =>
        other.updateRoom("ABC123", (r) => void (r.members.get("alice")!.vote = 5)),
      );
      await storage.updateRoom("ABC123", (r) => void (r.members.get("bob")!.lastActivity = 1));

      const saved = await storage.getRoom("ABC123");
      expect(saved?.members.get("alice")?.vote).toBe(5);
      expect(saved?.members.get("bob")?.lastActivity).toBe(1);
    });

    it("keeps every change when two instances update the room many times", async () => {
      const other = new RoomStorage();
      await storage.createRoom("ABC123");

      await Promise.all(
        Array.from({ length: 40 }, (_, i) =>
          (i % 2 ? storage : other).updateRoom("ABC123", (r) => {
            r.members.set(`user${i}`, member(`user${i}`));
          }),
        ),
      );

      expect((await storage.getRoom("ABC123"))?.members.size).toBe(40);
    });

    it("does not recreate a room deleted in the meantime", async () => {
      await storage.createRoom("ABC123");
      afterNextRead(() => storage.deleteRoom("ABC123"));

      const updated = await storage.updateRoom("ABC123", (r) => void (r.showResults = true));

      expect(updated).toBeNull();
      expect(await storage.roomExists("ABC123")).toBe(false);
    });

    it("continues after a failed update", async () => {
      await storage.createRoom("ABC123");
      const failing = storage.updateRoom("ABC123", () => {
        throw new Error("boom");
      });
      const next = storage.updateRoom("ABC123", (r) => void (r.showResults = true));

      await expect(failing).rejects.toThrow("boom");
      expect((await next)?.room.showResults).toBe(true);
    });

    it("does not delete an empty room that someone is joining", async () => {
      const redis = (storage as any).redis;
      const room = await storage.createRoom("ABC123");
      room.createdAt = Date.now() - 65 * 60 * 1000;
      await save(room);

      const evaluate = redis.eval.bind(redis);
      vi.spyOn(redis, "eval").mockImplementationOnce(async (...args) => {
        await new RoomStorage().updateRoom("ABC123", (r) => {
          r.members.set("alice", member("alice"));
        });
        return evaluate(...args);
      });
      await storage.cleanupInactiveMembers(120 * 60 * 1000);

      expect((await storage.getRoom("ABC123"))?.members.has("alice")).toBe(true);
    });
  });

  describe("deleteRoom", () => {
    it("deletes an existing room", async () => {
      await storage.createRoom("ABC123");
      await storage.deleteRoom("ABC123");

      const room = await storage.getRoom("ABC123");
      expect(room).toBeNull();
    });

    it("does not throw when deleting non-existent room", async () => {
      await expect(storage.deleteRoom("NONEXISTENT")).resolves.not.toThrow();
    });
  });

  describe("roomExists", () => {
    it("returns true for existing room", async () => {
      await storage.createRoom("ABC123");
      const exists = await storage.roomExists("ABC123");
      expect(exists).toBe(true);
    });

    it("returns false for non-existent room", async () => {
      const exists = await storage.roomExists("NONEXISTENT");
      expect(exists).toBe(false);
    });
  });

  describe("cleanupInactiveMembers", () => {
    it("removes inactive members from rooms", async () => {
      const room = await storage.createRoom("ABC123");
      const now = Date.now();

      // Add active and inactive members
      room.members.set("active", {
        id: "active",
        name: "Active User",
        vote: null,
        lastActivity: now,
      });
      room.members.set("inactive", {
        id: "inactive",
        name: "Inactive User",
        vote: null,
        lastActivity: now - 130 * 60 * 1000, // 130 minutes ago (past 120 min timeout)
      });

      await save(room);

      // Cleanup with 120 minute timeout (matches INACTIVITY_TIMEOUT)
      await storage.cleanupInactiveMembers(120 * 60 * 1000);

      const updated = await storage.getRoom("ABC123");
      expect(updated?.members.size).toBe(1);
      expect(updated?.members.has("active")).toBe(true);
      expect(updated?.members.has("inactive")).toBe(false);
    });

    it("deletes rooms with no active members (after grace period)", async () => {
      const room = await storage.createRoom("ABC123");
      const now = Date.now();

      // Set room creation time to be older than grace period (65 minutes ago, past 60 min grace period)
      room.createdAt = now - 65 * 60 * 1000;

      room.members.set("inactive1", {
        id: "inactive1",
        name: "Inactive User 1",
        vote: null,
        lastActivity: now - 130 * 60 * 1000, // 130 minutes ago (past 120 min timeout)
      });
      room.members.set("inactive2", {
        id: "inactive2",
        name: "Inactive User 2",
        vote: null,
        lastActivity: now - 130 * 60 * 1000,
      });

      await save(room);
      await storage.cleanupInactiveMembers(120 * 60 * 1000);

      const deleted = await storage.getRoom("ABC123");
      expect(deleted).toBeNull();
    });

    it("does NOT delete empty rooms within grace period", async () => {
      const room = await storage.createRoom("ABC123");
      const now = Date.now();

      // Room created recently (within grace period - 30 minutes ago, less than 60 min grace period)
      room.createdAt = now - 30 * 60 * 1000;

      // Add and then remove all members to make room empty
      room.members.set("user1", {
        id: "user1",
        name: "User 1",
        vote: null,
        lastActivity: now - 130 * 60 * 1000, // 130 minutes ago (past 120 min timeout)
      });

      await save(room);
      await storage.cleanupInactiveMembers(120 * 60 * 1000);

      // Room should still exist because it's within grace period
      const stillExists = await storage.getRoom("ABC123");
      expect(stillExists).not.toBeNull();
      expect(stillExists?.code).toBe("ABC123");
      expect(stillExists?.members.size).toBe(0); // Members removed but room kept
    });

    it("does not remove active members", async () => {
      const room = await storage.createRoom("ABC123");
      const now = Date.now();

      room.members.set("active", {
        id: "active",
        name: "Active User",
        vote: null,
        lastActivity: now - 30 * 60 * 1000, // 30 minutes ago (less than 120 min timeout)
      });

      await save(room);
      await storage.cleanupInactiveMembers(120 * 60 * 1000);

      const updated = await storage.getRoom("ABC123");
      expect(updated?.members.size).toBe(1);
    });

    it("handles multiple rooms", async () => {
      const now = Date.now();

      // Room 1 - has active members
      const room1 = await storage.createRoom("ROOM001");
      room1.members.set("active", {
        id: "active",
        name: "Active",
        vote: null,
        lastActivity: now,
      });
      await save(room1);

      // Room 2 - all inactive, created 65 minutes ago (past 60 min grace period)
      const room2 = await storage.createRoom("ROOM002");
      room2.createdAt = now - 65 * 60 * 1000;
      room2.members.set("inactive", {
        id: "inactive",
        name: "Inactive",
        vote: null,
        lastActivity: now - 130 * 60 * 1000, // 130 minutes ago (past 120 min timeout)
      });
      await save(room2);

      await storage.cleanupInactiveMembers(120 * 60 * 1000);

      const room1Updated = await storage.getRoom("ROOM001");
      const room2Updated = await storage.getRoom("ROOM002");

      expect(room1Updated).not.toBeNull();
      expect(room2Updated).toBeNull();
    });

    it("handles large number of rooms efficiently using SCAN", async () => {
      const now = Date.now();
      const roomCount = 150; // More than default SCAN count (100)

      // Create many rooms with active members
      for (let i = 0; i < roomCount; i++) {
        const code = `ROOM${String(i).padStart(3, "0")}`;
        const room = await storage.createRoom(code);
        room.members.set(`user${i}`, {
          id: `user${i}`,
          name: `User ${i}`,
          vote: null,
          lastActivity: now,
        });
        await save(room);
      }

      // Run cleanup - should process all rooms without blocking
      await storage.cleanupInactiveMembers(120 * 60 * 1000);

      // Verify all rooms still exist (all members are active)
      for (let i = 0; i < roomCount; i++) {
        const code = `ROOM${String(i).padStart(3, "0")}`;
        const room = await storage.getRoom(code);
        expect(room).not.toBeNull();
        expect(room?.members.size).toBe(1);
      }
    });
  });

  describe("getStats", () => {
    it("calculates active stats correctly using SCAN", async () => {
      const now = Date.now();

      // Create multiple rooms with different states
      const room1 = await storage.createRoom("ROOM001");
      room1.members.set("user1", {
        id: "user1",
        name: "User 1",
        vote: 5,
        lastActivity: now,
      });
      room1.members.set("user2", {
        id: "user2",
        name: "User 2",
        vote: 8,
        lastActivity: now,
      });
      await save(room1);

      const room2 = await storage.createRoom("ROOM002");
      room2.members.set("user3", {
        id: "user3",
        name: "User 3",
        vote: null,
        lastActivity: now,
      });
      await save(room2);

      const stats = await storage.getStats();

      expect(stats.active.rooms).toBe(2);
      expect(stats.active.participants).toBe(3);
      expect(stats.active.votes).toBe(2);
    });

    it("handles large number of rooms efficiently using SCAN", async () => {
      const now = Date.now();
      const roomCount = 120; // More than default SCAN count (100)

      // Create many rooms
      for (let i = 0; i < roomCount; i++) {
        const code = `ROOM${String(i).padStart(3, "0")}`;
        const room = await storage.createRoom(code);
        room.members.set(`user${i}`, {
          id: `user${i}`,
          name: `User ${i}`,
          vote: i % 3 === 0 ? 5 : null, // Every 3rd user votes
          lastActivity: now,
        });
        await save(room);
      }

      const stats = await storage.getStats();

      expect(stats.active.rooms).toBe(roomCount);
      expect(stats.active.participants).toBe(roomCount);
      expect(stats.active.votes).toBe(Math.floor(roomCount / 3));
    });

    it("returns zeros on empty database", async () => {
      const stats = await storage.getStats();

      expect(stats.active.rooms).toBe(0);
      expect(stats.active.participants).toBe(0);
      expect(stats.active.votes).toBe(0);
    });
  });
});
