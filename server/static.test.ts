// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { Hono } from "hono";
import { tmpdir } from "os";
import { join } from "path";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "zlib";
import { serveFrontend } from "./static.js";

const HTML = "<!DOCTYPE html><title>Poker Planning 🃏</title>";

const app = new Hono();
let dist: string;

beforeAll(async () => {
  dist = await mkdtemp(join(tmpdir(), "poker-planning-"));
  await Bun.write(join(dist, "index.html"), HTML);
  await Bun.write(join(dist, "index.html.br"), brotliCompressSync(HTML));
  await Bun.write(join(dist, "index.html.gz"), gzipSync(HTML));
  serveFrontend(app, dist);
});

afterAll(() => rm(dist, { recursive: true }));

const get = (path: string, encoding: string) =>
  app.request(path, { headers: { "Accept-Encoding": encoding } });

describe("serveFrontend", () => {
  for (const [path, status] of [
    ["/", 200],
    ["/room/ABC123", 200],
    ["/unknown", 404],
  ] as const) {
    it(`sends a readable page with status ${status} for ${path}`, async () => {
      const plain = await get(path, "identity");
      expect(plain.status).toBe(status);
      expect(plain.headers.get("content-type")).toContain("text/html");
      expect(await plain.text()).toBe(HTML);

      const brotli = await get(path, "gzip, br");
      expect(brotli.status).toBe(status);
      expect(brotli.headers.get("content-encoding")).toBe("br");
      expect(brotliDecompressSync(await brotli.arrayBuffer()).toString()).toBe(HTML);

      const gzip = await get(path, "gzip");
      expect(gzip.status).toBe(status);
      expect(gzip.headers.get("content-encoding")).toBe("gzip");
      expect(gunzipSync(await gzip.arrayBuffer()).toString()).toBe(HTML);
    });
  }
});
