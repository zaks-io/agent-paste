// @ts-check
import { fileURLToPath } from "node:url";
import { loadWranglerEnvVars } from "./wrangler-env-vars.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const CONTENT_ROUTING_PROBE_ID = "00000000000000000000000000000000";
const CONTENT_ROUTING_DIAGNOSTIC_HEADERS = ["cf-mitigated", "server", "cf-ray"];

/** @param {Headers | { get?: (name: string) => string | null } | undefined} headers */
function pickContentRoutingHeaders(headers) {
  /** @type {Record<string, string>} */
  const picked = {};
  for (const name of CONTENT_ROUTING_DIAGNOSTIC_HEADERS) {
    const value = headers?.get?.(name) ?? null;
    if (value !== null && value !== "") {
      picked[name] = value;
    }
  }
  return picked;
}

/** @param {{ healthStatus: number, healthHeaders?: Record<string, string>, capabilityStatus: number, capabilityCode: string | null, capabilityHeaders?: Record<string, string> } | null} lastResult */
export function formatContentRoutingFailureResponse(lastResult) {
  if (!lastResult) {
    return "transport_error";
  }
  const formatHeaders = (/** @type {Record<string, string> | undefined} */ headers) => {
    const entries = CONTENT_ROUTING_DIAGNOSTIC_HEADERS.flatMap((name) =>
      headers?.[name] ? [`${name}=${headers[name]}`] : [],
    );
    return entries.length > 0 ? ` [${entries.join(", ")}]` : "";
  };
  return `health=${lastResult.healthStatus}${formatHeaders(lastResult.healthHeaders)}, capability=${lastResult.capabilityStatus}/${lastResult.capabilityCode ?? "unknown"}${formatHeaders(lastResult.capabilityHeaders)}`;
}

/** @param {"preview" | "production"} target */
export function contentRoutingProbeUrls(target) {
  const env = {};
  loadWranglerEnvVars("apps/content/wrangler.jsonc", {
    cwd: root,
    env,
    envName: target,
    keys: ["CONTENT_BASE_URL", "CONTENT_CAPABILITY_DOMAIN", "CONTENT_CAPABILITY_HOST_SUFFIX"],
  });
  const contentBaseUrl = env.CONTENT_BASE_URL;
  if (typeof contentBaseUrl !== "string" || contentBaseUrl.length === 0) {
    throw new Error(`CONTENT_BASE_URL is missing for the ${target} content Worker.`);
  }
  const capabilityDomain = env.CONTENT_CAPABILITY_DOMAIN;
  if (typeof capabilityDomain !== "string" || capabilityDomain.length === 0) {
    throw new Error(`CONTENT_CAPABILITY_DOMAIN is missing for the ${target} content Worker.`);
  }
  const capabilitySuffix = env.CONTENT_CAPABILITY_HOST_SUFFIX ?? "";
  if (typeof capabilitySuffix !== "string") {
    throw new Error(`CONTENT_CAPABILITY_HOST_SUFFIX is invalid for the ${target} content Worker.`);
  }
  return {
    health: new URL("/healthz", contentBaseUrl).href,
    capability: `https://${CONTENT_ROUTING_PROBE_ID}${capabilitySuffix}.${capabilityDomain}/__deployment_readiness_probe__`,
  };
}

/**
 * @param {{ health: string, capability: string }} urls
 * @param {typeof fetch} [fetchFn]
 * @param {AbortSignal} [signal]
 */
export async function probeContentRouting(urls, fetchFn = fetch, signal) {
  const requestInit = /** @type {RequestInit} */ ({ cache: "no-store", ...(signal ? { signal } : {}) });
  const healthResponse = await fetchFn(urls.health, requestInit);
  const capabilityResponse = await fetchFn(urls.capability, requestInit);
  let capabilityCode = null;
  try {
    const body = await capabilityResponse.json();
    if (body && typeof body === "object" && "error" in body) {
      const error = body.error;
      if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
        capabilityCode = error.code;
      }
    }
  } catch {
    capabilityCode = null;
  }
  return {
    ready: healthResponse.status === 200 && capabilityResponse.status === 404 && capabilityCode === "not_found",
    healthStatus: healthResponse.status,
    healthHeaders: pickContentRoutingHeaders(healthResponse.headers),
    capabilityStatus: capabilityResponse.status,
    capabilityCode,
    capabilityHeaders: pickContentRoutingHeaders(capabilityResponse.headers),
  };
}

/**
 * @param {"preview" | "production"} target
 * @param {{ probeFn?: typeof probeContentRouting, timeoutMs?: number, retryIntervalMs?: number }} [options]
 */
export async function verifyContentRouting(
  target,
  { probeFn = probeContentRouting, timeoutMs = 60_000, retryIntervalMs = 2000 } = {},
) {
  const urls = contentRoutingProbeUrls(target);
  const deadline = Date.now() + timeoutMs;
  let lastResult = null;
  while (Date.now() < deadline) {
    const attemptTimeoutMs = Math.min(5000, Math.max(1, deadline - Date.now()));
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), attemptTimeoutMs);
    try {
      lastResult = await probeFn(urls, fetch, controller.signal);
      if (lastResult.ready) {
        return;
      }
    } catch {
      lastResult = null;
    } finally {
      clearTimeout(abortTimer);
    }
    const retryDelayMs = Math.min(retryIntervalMs, deadline - Date.now());
    if (retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
  const lastResponse = formatContentRoutingFailureResponse(lastResult);
  throw new Error(
    `Content routing did not become ready at ${urls.health} and ${urls.capability}; last response ${lastResponse}.`,
  );
}
