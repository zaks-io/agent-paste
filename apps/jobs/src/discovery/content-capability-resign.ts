import { contentSigningRingFromEnv } from "@agent-paste/rotation";
import { bytesFromReadableBody } from "@agent-paste/storage";
import type { Clock } from "@agent-paste/tokens";
import { mintContentToken, verifyContentToken } from "@agent-paste/tokens/content";
import {
  CONTENT_CAPABILITY_PREFIX,
  parseContentCapabilityManifest,
  serializeContentCapabilityManifest,
} from "@agent-paste/tokens/content-capability";
import { CONTENT_CAPABILITY_RESIGN_SWEEP_CAP } from "../constants.js";
import type { Env, R2Bucket } from "../env.js";
import { logOp, logOpError } from "../op-log.js";

const EVENT = "cron.content_capability_resign";
// Cap list calls separately so short pages leave room below the 10,000 subrequest limit.
const LIST_CALL_CAP = 1000;

export async function runContentCapabilityResign(env: Env, now: string): Promise<void> {
  const ring = contentSigningRingFromEnv(env);
  if (!ring) {
    throw new Error("Content capability re-signing requires CONTENT_SIGNING_SECRET.");
  }
  const entries = ring.verifyEntries();
  if (entries.length < 2) {
    return;
  }
  const bucket = env.ARTIFACTS;
  if (!bucket?.get || !bucket.head || !bucket.put) {
    throw new Error("Content capability re-signing requires ARTIFACTS get, head, and put.");
  }
  if (ring.signingKid !== Math.max(...entries.map(({ kid }) => kid))) {
    logOp(EVENT, { signing_kid: ring.signingKid, skipped: "signing_kid_not_newest" });
    return;
  }

  const timestamp = Date.parse(now);
  if (!Number.isFinite(timestamp)) {
    throw new Error("Content capability re-signing requires a valid scheduled time.");
  }
  const storage = { get: bucket.get.bind(bucket), head: bucket.head.bind(bucket), put: bucket.put.bind(bucket) };
  const signing = {
    secret: ring.signingSecret(),
    previousSecrets: entries.filter(({ kid }) => kid !== ring.signingKid).map(({ secret }) => secret),
    clock: { now: () => timestamp },
  };
  const summary = {
    signing_kid: ring.signingKid,
    scanned: 0,
    current: 0,
    resigned: 0,
    raced: 0,
    gone: 0,
    unverifiable: 0,
    invalid: 0,
    complete: false,
  };

  let cursor: string | undefined;
  try {
    for (
      let pageNumber = 0;
      pageNumber < LIST_CALL_CAP && summary.scanned < CONTENT_CAPABILITY_RESIGN_SWEEP_CAP;
      pageNumber += 1
    ) {
      const page = await bucket.list({ prefix: CONTENT_CAPABILITY_PREFIX, ...(cursor ? { cursor } : {}) });
      const remaining = CONTENT_CAPABILITY_RESIGN_SWEEP_CAP - summary.scanned;
      for (const { key } of page.objects.slice(0, remaining)) {
        summary.scanned += 1;
        const outcome = await resignManifest(key, storage, signing);
        summary[outcome] += 1;
      }

      if (!page.truncated) {
        summary.complete = page.objects.length <= remaining;
        break;
      }
      if (!page.cursor || page.cursor === cursor) {
        throw new Error("Content capability re-signing requires a new listing cursor.");
      }
      cursor = page.cursor;
    }
  } catch {
    // R2 errors can contain bearer capability keys. The hourly task logger prints thrown messages.
    throw new Error("Content capability re-sign pass failed.");
  }

  if (!summary.complete) {
    logOpError(EVENT, summary);
  }
  logOp(EVENT, summary);
}

async function resignManifest(
  key: string,
  bucket: Required<Pick<R2Bucket, "get" | "head" | "put">>,
  signing: { secret: string; previousSecrets: string[]; clock: Clock },
): Promise<"current" | "resigned" | "raced" | "gone" | "unverifiable" | "invalid"> {
  const object = await bucket.get(key);
  if (!object) {
    return "gone";
  }
  const manifest = parseContentCapabilityManifest(new TextDecoder().decode(await bytesFromReadableBody(object.body)));
  if (!manifest) {
    return "invalid";
  }
  if (await verifyContentToken(manifest.signed_token, signing.secret, signing.clock)) {
    return "current";
  }

  for (const secret of signing.previousSecrets) {
    const payload = await verifyContentToken(manifest.signed_token, secret, signing.clock);
    if (!payload) continue;
    if (!object.etag) {
      throw new Error("Content capability re-signing requires an R2 ETag.");
    }
    const signed_token = await mintContentToken(payload, signing.secret);
    const body = serializeContentCapabilityManifest({ ...manifest, signed_token });
    const written = await bucket.put(key, new TextEncoder().encode(body), {
      httpMetadata: { contentType: "application/json" },
      onlyIf: { etagMatches: object.etag },
    });
    if (written !== null) {
      return "resigned";
    }
    // Lifecycle deletes can remove a manifest mid-pass. Only a surviving, changed manifest blocks the drop gate.
    return (await bucket.head(key)) ? "raced" : "gone";
  }
  return "unverifiable";
}
