import { resolveContentTokenSigner } from "@agent-paste/rotation";
import { bytesFromReadableBody } from "@agent-paste/storage";
import { type ContentTokenPayload, mintContentToken } from "@agent-paste/tokens/content";
import {
  type ContentCapabilityManifest,
  contentCapabilityObjectKey,
  parseContentCapabilityManifest,
  serializeContentCapabilityManifest,
} from "@agent-paste/tokens/content-capability";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { CONTENT_CAPABILITY_RESIGN_SWEEP_CAP, CRON_HOURLY_DISCOVERY } from "../constants.js";
import type { R2Bucket } from "../env.js";
import { runScheduledEvent } from "../index.js";
import { createTransactionalSqlExecutor } from "../test-helpers/sql-executor.js";
import { runContentCapabilityResign } from "./content-capability-resign.js";

const now = "2024-06-01T12:00:00.000Z";
const clock = { now: () => Date.parse(now) };
const oldKey = "test-content-signing-old";
const newKey = "test-content-signing-new";
const overlap = {
  CONTENT_SIGNING_SECRET: oldKey,
  CONTENT_SIGNING_SECRET_V2: newKey,
  CONTENT_SIGNING_KID: "v2",
};
const payload: ContentTokenPayload = {
  workspace_id: "ws_test",
  artifact_id: "art_test",
  revision_id: "rev_test",
  key_prefix: "artifacts/test/",
  paths: ["index.html", "style.css"],
  noindex: false,
  script_disabled: false,
  exp: null,
};
const manifestFields = {
  version: 1,
  entrypoint: "index.html",
  revision_number: 3,
  artifact_updated_at: "2024-05-01T12:00:00.000Z",
} as const;

function objectKey(index: number): string {
  return contentCapabilityObjectKey(index.toString(16).padStart(32, "0"));
}

function fakeBucket(pageSize = 1000) {
  const objects = new Map<string, { body: string; etag: string }>();
  let version = 0;
  function write(key: string, body: string) {
    const etag = String(++version);
    objects.set(key, { body, etag });
    return { etag };
  }
  const list = vi.fn<R2Bucket["list"]>(async ({ prefix, cursor }) => {
    const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    const start = cursor ? Number(cursor) : 0;
    const end = start + pageSize;
    const page = keys.slice(start, end).map((key) => ({ key }));
    return end < keys.length
      ? { objects: page, truncated: true, cursor: String(end) }
      : { objects: page, truncated: false };
  });
  const get = vi.fn<NonNullable<R2Bucket["get"]>>(async (key) => {
    const object = objects.get(key);
    return object ? { body: new Response(object.body).body, etag: object.etag } : null;
  });
  const head = vi.fn<NonNullable<R2Bucket["head"]>>(async (key) => {
    const object = objects.get(key);
    return object ? { etag: object.etag } : null;
  });
  const put = vi.fn<NonNullable<R2Bucket["put"]>>(async (key, body, options) => {
    const text = new TextDecoder().decode(await bytesFromReadableBody(body));
    if (options?.onlyIf && objects.get(key)?.etag !== options.onlyIf.etagMatches) return null;
    return write(key, text);
  });
  return { objects, write, list, get, head, put, delete: vi.fn<R2Bucket["delete"]>() };
}

async function createManifest(secret: string, tokenPayload = payload): Promise<ContentCapabilityManifest> {
  return { ...manifestFields, signed_token: await mintContentToken(tokenPayload, secret) };
}

const event = "cron.content_capability_resign";

function logs(spy: { mock: { calls: unknown[][] } }) {
  return spy.mock.calls.map(([line]) => JSON.parse(String(line))).filter((entry) => entry.event === event);
}

describe("content capability re-signing", () => {
  let info: MockInstance<typeof console.log>;
  let error: MockInstance<typeof console.error>;

  beforeEach(() => {
    info = vi.spyOn(console, "log").mockImplementation(() => {});
    error = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("returns without R2 activity or logs when only one key is bound", async () => {
    const bucket = fakeBucket();
    await runContentCapabilityResign({ CONTENT_SIGNING_SECRET: oldKey, ARTIFACTS: bucket }, now);
    expect(bucket.list).not.toHaveBeenCalled();
    expect(bucket.get).not.toHaveBeenCalled();
    expect(bucket.put).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("runs on the hourly tick, traverses all pages, and preserves the pinned payload through promotion", async () => {
    const bucket = fakeBucket(1);
    const oldManifest = await createManifest(oldKey);
    const currentManifest = await createManifest(newKey, { ...payload, revision_id: "rev_other" });
    const { etag } = bucket.write(objectKey(1), serializeContentCapabilityManifest(oldManifest));
    bucket.write(objectKey(2), serializeContentCapabilityManifest(currentManifest));
    bucket.write("unrelated.json", "{}");

    await runScheduledEvent(
      { scheduledTime: clock.now(), cron: CRON_HOURLY_DISCOVERY },
      {
        ...overlap,
        ARTIFACTS: bucket,
        DB: createTransactionalSqlExecutor(async () => ({ rows: [] })),
        BYTE_PURGE_QUEUE: { send: vi.fn(), sendBatch: vi.fn() },
      },
    );

    expect(bucket.list).toHaveBeenCalledTimes(2);
    expect(bucket.get.mock.calls).toEqual([[objectKey(1)], [objectKey(2)]]);
    expect(bucket.put).toHaveBeenCalledExactlyOnceWith(objectKey(1), expect.any(Uint8Array), {
      httpMetadata: { contentType: "application/json" },
      onlyIf: { etagMatches: etag },
    });
    const resigned = parseContentCapabilityManifest(bucket.objects.get(objectKey(1))?.body ?? "");
    expect(resigned).toEqual({ ...manifestFields, signed_token: expect.any(String) });
    expect(bucket.objects.get(objectKey(2))?.body).toBe(serializeContentCapabilityManifest(currentManifest));

    const promoted = resolveContentTokenSigner({ CONTENT_SIGNING_SECRET: newKey });
    expect(promoted).toBeDefined();
    await expect(promoted?.verify(resigned?.signed_token ?? "", clock)).resolves.toEqual(payload);
    await expect(promoted?.verify(oldManifest.signed_token, clock)).resolves.toBeNull();
    expect(logs(info)).toEqual([
      expect.objectContaining({
        signing_kid: 2,
        scanned: 2,
        current: 1,
        resigned: 1,
        raced: 0,
        unverifiable: 0,
        invalid: 0,
        complete: true,
      }),
    ]);
    expect(logs(error)).toEqual([]);
  });

  it("leaves invalid and unverifiable objects alone and uses the scheduled time for expiry", async () => {
    const bucket = fakeBucket();
    const exp = Math.floor(clock.now() / 1000);
    const forged = await createManifest("test-content-signing-unknown");
    const expired = await createManifest(oldKey, { ...payload, exp: exp - 1 });
    const live = await createManifest(oldKey, { ...payload, exp: exp + 1 });
    bucket.write(objectKey(1), serializeContentCapabilityManifest(forged));
    bucket.write(objectKey(2), serializeContentCapabilityManifest(expired));
    bucket.write(objectKey(3), "{}");
    bucket.write(objectKey(4), serializeContentCapabilityManifest(live));

    await runContentCapabilityResign({ ...overlap, ARTIFACTS: bucket }, now);

    expect(bucket.put.mock.calls.map(([key]) => key)).toEqual([objectKey(4)]);
    expect(logs(info)).toEqual([
      expect.objectContaining({
        scanned: 4,
        current: 0,
        resigned: 1,
        raced: 0,
        unverifiable: 2,
        invalid: 1,
        complete: true,
      }),
    ]);
  });

  it("leaves a concurrent manifest write in place without retrying", async () => {
    const bucket = fakeBucket();
    const key = objectKey(1);
    bucket.write(key, serializeContentCapabilityManifest(await createManifest(oldKey)));
    const latest = serializeContentCapabilityManifest({ ...(await createManifest(newKey)), revision_number: 4 });
    const get = bucket.get.getMockImplementation();
    bucket.get.mockImplementationOnce(async (key) => {
      const previous = await get?.(key);
      bucket.write(key, latest);
      return previous ?? null;
    });

    await runContentCapabilityResign({ ...overlap, ARTIFACTS: bucket }, now);

    expect(bucket.put).toHaveBeenCalledTimes(1);
    expect(bucket.objects.get(key)?.body).toBe(latest);
    expect(logs(info)).toEqual([expect.objectContaining({ resigned: 0, raced: 1, gone: 0, complete: true })]);
  });

  it.each(["before the read", "between the read and the write"])(
    "counts a manifest deleted %s as gone without recreating it",
    async (moment) => {
      const bucket = fakeBucket();
      const key = objectKey(1);
      bucket.write(key, serializeContentCapabilityManifest(await createManifest(oldKey)));
      if (moment === "before the read") {
        bucket.list.mockImplementationOnce(async () => {
          bucket.objects.delete(key);
          return { objects: [{ key }], truncated: false };
        });
      } else {
        const get = bucket.get.getMockImplementation();
        bucket.get.mockImplementationOnce(async (key) => {
          const previous = await get?.(key);
          bucket.objects.delete(key);
          return previous ?? null;
        });
      }

      await runContentCapabilityResign({ ...overlap, ARTIFACTS: bucket }, now);

      expect(bucket.objects.has(key)).toBe(false);
      expect(logs(info)).toEqual([expect.objectContaining({ resigned: 0, raced: 0, gone: 1, complete: true })]);
    },
  );

  it("skips the scan while the old kid is still active", async () => {
    const bucket = fakeBucket();
    bucket.write(objectKey(1), serializeContentCapabilityManifest(await createManifest(newKey)));
    await runContentCapabilityResign({ ...overlap, CONTENT_SIGNING_KID: "v1", ARTIFACTS: bucket }, now);
    expect(bucket.list).not.toHaveBeenCalled();
    expect(bucket.put).not.toHaveBeenCalled();
    expect(logs(info)).toEqual([expect.objectContaining({ signing_kid: 1, skipped: expect.any(String) })]);
  });

  it.each([0, 1])("reports completion accurately at the cap with %i extra objects", async (extra) => {
    const bucket = fakeBucket();
    for (let index = 0; index < CONTENT_CAPABILITY_RESIGN_SWEEP_CAP + extra; index += 1) {
      bucket.write(objectKey(index), "{}");
    }

    await runContentCapabilityResign({ ...overlap, ARTIFACTS: bucket }, now);

    expect(bucket.get).toHaveBeenCalledTimes(CONTENT_CAPABILITY_RESIGN_SWEEP_CAP);
    expect(bucket.put).not.toHaveBeenCalled();
    const summary = expect.objectContaining({ scanned: CONTENT_CAPABILITY_RESIGN_SWEEP_CAP, complete: extra === 0 });
    expect(logs(info)).toEqual([summary]);
    expect(logs(error)).toEqual(extra ? [summary] : []);
  });

  it("surfaces missing bindings and keeps R2 failures out of the hourly task error", async () => {
    await expect(runContentCapabilityResign({}, now)).rejects.toThrow(/CONTENT_SIGNING_SECRET/);
    await expect(runContentCapabilityResign(overlap, now)).rejects.toThrow(/ARTIFACTS/);
    const bucket = fakeBucket();
    const key = objectKey(1);
    bucket.write(key, "{}");
    bucket.get.mockRejectedValueOnce(new Error(key));

    await runScheduledEvent(
      { scheduledTime: clock.now(), cron: CRON_HOURLY_DISCOVERY },
      {
        ...overlap,
        ARTIFACTS: bucket,
        DB: createTransactionalSqlExecutor(async () => ({ rows: [] })),
        BYTE_PURGE_QUEUE: { send: vi.fn(), sendBatch: vi.fn() },
      },
    );

    expect(bucket.get).toHaveBeenCalledWith(key);
    expect(logs(info)).toEqual([]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("cron.hourly_task.failed"));
    expect(error).not.toHaveBeenCalledWith(expect.stringContaining(key));
  });
});
