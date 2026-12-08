import assert from "node:assert/strict";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cachedLookup, cachedNegativeLookup, cacheKeyForSecret } from "./index";

const MEMORY_CACHE_MAX_ENTRIES = 1000;

function keyAt(keys: string[], index: number): string {
  const key = keys[index];
  assert.ok(key, `Missing generated key at index ${index}`);
  return key;
}

describe("auth helpers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("writes edge cache entries the Workers Cache API will store", async () => {
    const stored = new Map<string, Response>();
    const edgeCache = {
      match: vi.fn(async () => undefined),
      put: vi.fn(async (request: Request, response: Response) => {
        const cacheControl = response.headers.get("cache-control") ?? "";
        // Mirrors Workers cache.put: private/no-store (or missing max-age) responses are rejected.
        if (!/\bmax-age=\d+\b/.test(cacheControl) || /\bprivate\b|\bno-store\b/.test(cacheControl)) {
          throw new TypeError("Cannot cache response");
        }
        stored.set(request.url, response.clone());
      }),
    };
    vi.stubGlobal("caches", { default: edgeCache });

    const key = await cacheKeyForSecret(`secret-${crypto.randomUUID()}`);
    await cachedLookup({
      namespace: "auth-edge-test",
      key,
      ttlSeconds: 60,
      lookup: async () => ({ actor_id: "key_1" }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(edgeCache.put).toHaveBeenCalledTimes(1);
    const call = edgeCache.put.mock.calls[0];
    assert.ok(call);
    const [, response] = call;
    const cacheControl = response.headers.get("cache-control") ?? "";
    expect(cacheControl).not.toMatch(/\bprivate\b/);
    expect(cacheControl).toMatch(/\bmax-age=60\b/);
    expect(stored.size).toBe(1);
  });

  it("caches lookup results by hashed secret key", async () => {
    let calls = 0;
    const key = await cacheKeyForSecret(`secret-${crypto.randomUUID()}`);

    const first = await cachedLookup({
      namespace: "auth-test",
      key,
      ttlSeconds: 60,
      lookup: async () => {
        calls += 1;
        return { actor_id: "key_1" };
      },
    });
    const second = await cachedLookup({
      namespace: "auth-test",
      key,
      ttlSeconds: 60,
      lookup: async () => {
        calls += 1;
        return { actor_id: "key_2" };
      },
    });

    expect(first).toEqual({ actor_id: "key_1" });
    expect(second).toEqual({ actor_id: "key_1" });
    expect(calls).toBe(1);
  });

  it("caches only negative API key lookup results", async () => {
    let calls = 0;
    const key = await cacheKeyForSecret(`secret-${crypto.randomUUID()}`);

    const lookup = async () => {
      calls += 1;
      return null;
    };

    await cachedNegativeLookup({
      namespace: "api-key-auth-v2",
      key,
      ttlSeconds: 60,
      lookup,
    });
    await cachedNegativeLookup({
      namespace: "api-key-auth-v2",
      key,
      ttlSeconds: 60,
      lookup,
    });

    expect(calls).toBe(1);
  });

  it("does not reuse a cached successful API key after revocation", async () => {
    let revoked = false;
    let calls = 0;
    const key = await cacheKeyForSecret(`secret-${crypto.randomUUID()}`);

    const lookup = async () => {
      calls += 1;
      if (revoked) {
        return null;
      }
      return { type: "api_key", id: "key_1", workspace_id: "w_1" };
    };

    const first = await cachedNegativeLookup({
      namespace: "api-key-auth-v2",
      key,
      ttlSeconds: 60,
      lookup,
    });
    expect(first).toMatchObject({ id: "key_1" });
    expect(calls).toBe(1);

    revoked = true;
    const second = await cachedNegativeLookup({
      namespace: "api-key-auth-v2",
      key,
      ttlSeconds: 60,
      lookup,
    });

    expect(second).toBeNull();
    expect(calls).toBe(2);
  });

  it("bounds the L1 memory cache at 1000 entries with insertion-order eviction", async () => {
    const namespace = `lru-cap-${crypto.randomUUID()}`;
    const keyCount = 1500;
    const keys: string[] = [];

    for (let index = 0; index < keyCount; index += 1) {
      const key = `key-${String(index).padStart(4, "0")}`;
      keys.push(key);
      await cachedNegativeLookup({
        namespace,
        key,
        ttlSeconds: 60,
        lookup: async () => null,
      });
    }

    const newestLookupCalls: number[] = [];
    await cachedNegativeLookup({
      namespace,
      key: keyAt(keys, keyCount - 1),
      ttlSeconds: 60,
      lookup: async () => {
        newestLookupCalls.push(1);
        return null;
      },
    });
    expect(newestLookupCalls).toHaveLength(0);

    const firstRetainedIndex = keyCount - MEMORY_CACHE_MAX_ENTRIES;
    const boundaryLookupCalls: number[] = [];
    await cachedNegativeLookup({
      namespace,
      key: keyAt(keys, firstRetainedIndex),
      ttlSeconds: 60,
      lookup: async () => {
        boundaryLookupCalls.push(1);
        return null;
      },
    });
    expect(boundaryLookupCalls).toHaveLength(0);

    const oldestLookupCalls: number[] = [];
    await cachedNegativeLookup({
      namespace,
      key: keyAt(keys, 0),
      ttlSeconds: 60,
      lookup: async () => {
        oldestLookupCalls.push(1);
        return null;
      },
    });
    expect(oldestLookupCalls).toHaveLength(1);
  });

  it("evicts the oldest insertion when the cache is full", async () => {
    const namespace = `lru-order-${crypto.randomUUID()}`;
    const keys = Array.from(
      { length: MEMORY_CACHE_MAX_ENTRIES + 1 },
      (_, index) => `key-${String(index).padStart(4, "0")}`,
    );

    for (const key of keys) {
      await cachedNegativeLookup({
        namespace,
        key,
        ttlSeconds: 60,
        lookup: async () => null,
      });
    }

    const evictedLookupCalls: number[] = [];
    await cachedNegativeLookup({
      namespace,
      key: keyAt(keys, 0),
      ttlSeconds: 60,
      lookup: async () => {
        evictedLookupCalls.push(1);
        return null;
      },
    });
    expect(evictedLookupCalls).toHaveLength(1);

    const retainedLookupCalls: number[] = [];
    await cachedNegativeLookup({
      namespace,
      key: keyAt(keys, MEMORY_CACHE_MAX_ENTRIES - 1),
      ttlSeconds: 60,
      lookup: async () => {
        retainedLookupCalls.push(1);
        return null;
      },
    });
    expect(retainedLookupCalls).toHaveLength(0);
  });

  it("shows cachedLookup would keep serving a revoked API key", async () => {
    let revoked = false;
    let calls = 0;
    const key = await cacheKeyForSecret(`legacy-secret-${crypto.randomUUID()}`);

    const lookup = async () => {
      calls += 1;
      if (revoked) {
        return null;
      }
      return { type: "api_key", id: "key_1", workspace_id: "w_1" };
    };

    await cachedLookup({
      namespace: "api-key-auth",
      key,
      ttlSeconds: 60,
      lookup,
    });
    revoked = true;
    const cachedAfterRevoke = await cachedLookup({
      namespace: "api-key-auth",
      key,
      ttlSeconds: 60,
      lookup,
    });

    expect(cachedAfterRevoke).toMatchObject({ id: "key_1" });
    expect(calls).toBe(1);
  });
});
