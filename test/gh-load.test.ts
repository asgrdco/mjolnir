import { describe, expect, it } from "vitest";

import { createGhWasmCache } from "../src/gh/load.js";

describe("createGhWasmCache", () => {
  it("fetches gh.wasm once and reuses the bytes", async () => {
    let calls = 0;
    const bytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]).buffer;
    const cache = createGhWasmCache(async (url) => {
      calls += 1;
      expect(url).toBe("https://cdn.example/gh.wasm");
      return new Response(bytes.slice(0), { status: 200 });
    });
    const first = await cache.load("https://cdn.example/gh.wasm");
    const second = await cache.load("https://cdn.example/gh.wasm");
    expect(calls).toBe(1);
    expect(first.byteLength).toBe(8);
    expect(second).toBe(first);
  });

  it("retries after a failed fetch", async () => {
    let calls = 0;
    const cache = createGhWasmCache(async () => {
      calls += 1;
      if (calls === 1) return new Response("nope", { status: 503 });
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    });
    await expect(cache.load("https://cdn.example/gh.wasm")).rejects.toThrow(/503/);
    const bytes = await cache.load("https://cdn.example/gh.wasm");
    expect(calls).toBe(2);
    expect(bytes.byteLength).toBe(3);
  });
});
