// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import RedisMock from "ioredis-mock";

const redis = new RedisMock();
vi.mock("./redis.js", () => ({ getRedisClient: () => redis }));

const { app, roomClients } = await import("./app.js");

const JSON_HEADERS = { "Content-Type": "application/json" };

async function createRoom(): Promise<string> {
  const res = await app.request("/api/rooms", { method: "POST" });
  return ((await res.json()) as { code: string }).code;
}

async function join(code: string, name: string, cookie = "") {
  const res = await app.request(`/api/rooms/${code}/join`, {
    method: "POST",
    headers: { ...JSON_HEADERS, Cookie: cookie },
    body: JSON.stringify({ name }),
  });
  const session = res.headers.get("set-cookie")?.match(/session_id=([^;]+)/)?.[1] ?? "";
  return { res, session, cookie: `session_id=${session}`, body: (await res.json()) as any };
}

const openStream = (code: string, cookie = "") =>
  app.request(`/api/rooms/${code}/events`, { headers: { Cookie: cookie } });

async function readChunk(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const { value, done } = await reader.read();
  return done ? null : new TextDecoder().decode(value);
}

beforeEach(async () => {
  await redis.flushall();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("session secrecy", () => {
  it("never sends or logs a session ID", async () => {
    const code = await createRoom();
    const alice = await join(code, "Alice");
    const reader = (await openStream(code, alice.cookie)).body!.getReader();
    const state = await readChunk(reader);

    expect(state).toContain("Alice");
    expect(state).toContain(alice.body.memberId);
    expect(state).not.toContain(alice.session);
    expect(JSON.stringify(alice.body)).not.toContain(alice.session);
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain(alice.session);
    await reader.cancel();
  });

  it("does not accept a public member ID as a session", async () => {
    const code = await createRoom();
    const alice = await join(code, "Alice");

    const res = await app.request(`/api/rooms/${code}/vote`, {
      method: "POST",
      headers: { ...JSON_HEADERS, Cookie: `session_id=${alice.body.memberId}` },
      body: JSON.stringify({ value: 5 }),
    });

    expect(res.status).toBe(403);
  });

  it("replaces a session ID that the server did not issue", async () => {
    const code = await createRoom();
    const { session } = await join(code, "Alice", `session_id=${"x".repeat(4000)}`);
    expect(session).toHaveLength(36);
  });
});

describe("room updates", () => {
  it("are refused to non-members", async () => {
    const code = await createRoom();
    await join(code, "Alice");
    expect((await openStream(code)).status).toBe(403);
    expect((await openStream(code, `session_id=${crypto.randomUUID()}`)).status).toBe(403);
  });

  it("stop when the member is removed", async () => {
    const code = await createRoom();
    const alice = await join(code, "Alice");
    const bob = await join(code, "Bob");
    const reader = (await openStream(code, bob.cookie)).body!.getReader();
    await readChunk(reader);

    const res = await app.request(`/api/rooms/${code}/members/${bob.body.memberId}`, {
      method: "DELETE",
      headers: { Cookie: alice.cookie },
    });

    expect(res.status).toBe(200);
    expect(await readChunk(reader)).toBeNull();
    expect(roomClients.has(code)).toBe(false);
  });

  it("release the room when the client disconnects", async () => {
    const code = await createRoom();
    const alice = await join(code, "Alice");
    const reader = (await openStream(code, alice.cookie)).body!.getReader();
    await readChunk(reader);
    expect(roomClients.get(code)?.size).toBe(1);

    await reader.cancel();

    expect(roomClients.has(code)).toBe(false);
  });
});

describe("limits", () => {
  it("caps the number of members in a room", async () => {
    const code = await createRoom();
    for (let i = 0; i < 100; i++) await join(code, `member-${i}`);
    expect((await join(code, "one too many")).res.status).toBe(403);
  });

  it("rejects large bodies", async () => {
    const code = await createRoom();
    const res = await app.request(`/api/rooms/${code}/join`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ name: "Alice", padding: "x".repeat(2000) }),
    });
    expect(res.status).toBe(413);
  });

  it("limits requests per address in production, except for the health check", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const get = (path: string, ip: string) =>
      app.request(path, { headers: { "X-Forwarded-For": ip } });

    for (let i = 0; i < 600; i++) await get("/api/stats", "192.0.2.1");

    expect((await get("/api/stats", "192.0.2.1")).status).toBe(429);
    expect((await get("/api/health", "192.0.2.1")).status).toBe(200);
    expect((await get("/api/stats", "192.0.2.2")).status).toBe(200);
  });

  it("limits room creation in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    for (let i = 0; i < 30; i++) await createRoom();
    expect((await app.request("/api/rooms", { method: "POST" })).status).toBe(429);
  });
});

describe("CORS", () => {
  it("does not allow other origins", async () => {
    const res = await app.request("/api/health", { headers: { Origin: "https://evil.example" } });
    expect(res.headers.get("access-control-allow-origin")).not.toBe("https://evil.example");
  });
});
