#!/usr/bin/env node
// @ts-check
import { createHmac, randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readWranglerConfig } from "../packages/repo-lint/src/wrangler-config.mjs";
import { ensureJobQueues } from "./ensure-job-queues.mjs";
import { resolveSentryRelease } from "./lib/deploy-release.mjs";
import { secretsForApp } from "./lib/secret-routing.mjs";
import { resolveSecretValue } from "./lib/secret-values.mjs";
import { spawnCommand } from "./lib/spawn-command.mjs";
import { prPreviewJobQueues } from "./pr-preview-job-queues.mjs";

const prNumber = requiredEnv("PR_NUMBER");
const hyperdriveId = requiredEnv("PR_HYPERDRIVE_ID");
const workersSubdomain = requiredEnv("CLOUDFLARE_WORKERS_SUBDOMAIN");
const release = resolveSentryRelease();
const outDir = new URL(`../.wrangler/pr-preview/pr-${prNumber}/`, import.meta.url);
const jobQueues = prPreviewJobQueues(prNumber);

const names = {
  api: `agent-paste-api-pr-${prNumber}`,
  upload: `agent-paste-upload-pr-${prNumber}`,
  content: `agent-paste-content-pr-${prNumber}`,
  jobs: `agent-paste-jobs-pr-${prNumber}`,
  apex: `agent-paste-apex-pr-${prNumber}`,
  web: `agent-paste-web-pr-${prNumber}`,
};
// The web OAuth callback must live under our own domain: WorkOS rejects wildcard
// redirect URIs on public-suffix hosts like *.workers.dev, and a one-time
// *.preview.agent-paste.sh redirect URI is registered in the preview WorkOS env.
const webHost = `pr-${prNumber}.preview.agent-paste.sh`;
const contentCapabilityDomain = "agent-paste.link";
const contentCapabilityHostSuffix = `-pr-${prNumber}`;
const urls = {
  api: `https://${names.api}.${workersSubdomain}.workers.dev`,
  upload: `https://${names.upload}.${workersSubdomain}.workers.dev`,
  content: `https://${names.content}.${workersSubdomain}.workers.dev`,
  jobs: `https://${names.jobs}.${workersSubdomain}.workers.dev`,
  apex: `https://${names.apex}.${workersSubdomain}.workers.dev`,
  // Custom domain carries the real OAuth callback (cert issues async, minutes).
  web: `https://${webHost}`,
  // workers.dev host serves immediately; the smoke targets it to avoid the
  // custom-domain cert-propagation race.
  webWorkersDev: `https://${names.web}.${workersSubdomain}.workers.dev`,
};
const prSecrets = createPrSecrets();

mkdirSync(outDir, { recursive: true });

const files = {
  apiConfig: fileURLToPath(new URL("api.json", outDir)),
  uploadConfig: fileURLToPath(new URL("upload.json", outDir)),
  contentConfig: fileURLToPath(new URL("content.json", outDir)),
  apexConfig: fileURLToPath(new URL("apex.json", outDir)),
  jobsConfig: fileURLToPath(new URL("jobs.json", outDir)),
  apiSecrets: fileURLToPath(new URL("api.secrets.json", outDir)),
  uploadSecrets: fileURLToPath(new URL("upload.secrets.json", outDir)),
  contentSecrets: fileURLToPath(new URL("content.secrets.json", outDir)),
  jobsSecrets: fileURLToPath(new URL("jobs.secrets.json", outDir)),
  apexSecrets: fileURLToPath(new URL("apex.secrets.json", outDir)),
};

writeJson(files.apiConfig, apiConfig());
writeJson(files.uploadConfig, uploadConfig());
writeJson(files.contentConfig, contentConfig());
writeJson(files.jobsConfig, jobsConfig());
writeJson(files.apexConfig, apexConfig());
writeJson(
  files.apiSecrets,
  pickSecrets("api", [
    "CONTENT_SIGNING_SECRET",
    "API_KEY_PEPPER_V1",
    "ARTIFACT_BYTES_ENCRYPTION_KEY",
    "SMOKE_HARNESS_SECRET",
    "STREAM_INTERNAL_SECRET",
  ]),
);
writeJson(
  files.uploadSecrets,
  pickSecrets("upload", [
    "CONTENT_SIGNING_SECRET",
    "UPLOAD_SIGNING_SECRET",
    "API_KEY_PEPPER_V1",
    "ARTIFACT_BYTES_ENCRYPTION_KEY",
  ]),
);
writeJson(files.contentSecrets, pickSecrets("content", ["CONTENT_SIGNING_SECRET", "ARTIFACT_BYTES_ENCRYPTION_KEY"]));
writeJson(
  files.jobsSecrets,
  pickSecrets("jobs", ["CONTENT_SIGNING_SECRET", "SMOKE_HARNESS_SECRET", "ARTIFACT_BYTES_ENCRYPTION_KEY"]),
);
writeJson(files.apexSecrets, optionalSentrySecrets("apex"));

await ensurePreviewJobQueues();
await deploy("api", files.apiConfig, files.apiSecrets);
await deploy("upload", files.uploadConfig, files.uploadSecrets);
await deploy("content", files.contentConfig, files.contentSecrets);
await deploy("jobs", files.jobsConfig, files.jobsSecrets);
// apex prerenders to static HTML, so build it before deploying the worker shim +
// dist/client. AGENT_PASTE_ENV=preview is what bakes the preview cross-app base
// URLs (app/api/mcp) into the prerendered HTML via copy.ts — without it the
// preview build links to production. Billing on (like the standing preview env)
// so /pricing renders. No CF_WEB_ANALYTICS_TOKEN: per-PR ephemeral previews must
// not emit the beacon and pollute production web-analytics.
await run("pnpm", ["--filter", "@agent-paste/apex", "build"], {
  env: { AGENT_PASTE_ENV: "preview", BILLING_ENABLED: "true" },
});
await deploy("apex", files.apexConfig, files.apexSecrets);
const webDeployed = await deployWeb();

emitOutput("api_url", urls.api);
emitOutput("upload_url", urls.upload);
emitOutput("content_url", urls.content);
emitOutput("jobs_url", urls.jobs);
emitOutput("apex_url", urls.apex);
if (webDeployed) {
  emitOutput("web_url", urls.web);
  emitOutput("web_smoke_url", urls.webWorkersDev);
}
emitOutput("smoke_harness_secret", prSecrets.SMOKE_HARNESS_SECRET);

process.stdout.write(`PR preview deployed:
API:     ${urls.api}
Upload:  ${urls.upload}
Content: ${urls.content}
Jobs:    ${urls.jobs}
Apex:    ${urls.apex}
${webDeployed ? `Web:     ${urls.web} (smoke: ${urls.webWorkersDev})\n` : "Web:     skipped (WORKOS_PREVIEW_API_KEY unset)\n"}`);

async function ensurePreviewJobQueues() {
  process.stdout.write(`Ensuring PR-scoped preview Cloudflare Queues exist for PR ${prNumber}...\n`);
  await ensureJobQueues(jobQueues.creationOrder, { run });
}

async function deploy(app, configPath, secretsPath) {
  process.stdout.write(`Deploying ${names[app]}...\n`);
  const secretArgs = secretsPath ? ["--secrets-file", secretsPath] : [];
  await run("pnpm", [
    "exec",
    "wrangler",
    "deploy",
    "--config",
    configPath,
    "--var",
    `SENTRY_RELEASE:${release}`,
    ...secretArgs,
  ]);
}

// web is a TanStack Start build, not a bundle-from-src worker: building with
// CLOUDFLARE_ENV=preview emits dist/server/wrangler.json (main: index.js, assets:
// ../client) resolved from the preview env block. We patch only the per-PR fields
// and deploy that generated config so main/asset resolution stays the plugin's job.
// Fail-soft: a PR without WORKOS_PREVIEW_API_KEY skips web rather than wedging the
// whole preview (the api/upload/content/jobs secrets are all seed-derived).
async function deployWeb() {
  const workosApiKey = process.env.WORKOS_PREVIEW_API_KEY;
  if (!workosApiKey) {
    process.stdout.write("WORKOS_PREVIEW_API_KEY unset; skipping per-PR web deploy.\n");
    return false;
  }
  if (process.env.GITHUB_ACTIONS) {
    process.stdout.write(`::add-mask::${workosApiKey}\n`);
  }
  process.stdout.write(`Deploying ${names.web}...\n`);

  // CLOUDFLARE_ENV picks the preview env block the vite plugin resolves into
  // dist/server/wrangler.json. Scope it to the build only: if it leaked into the
  // deploy/secret commands below, wrangler would append "-preview" to the worker
  // name and deploy/seed the wrong worker.
  await run("pnpm", ["--filter", "@agent-paste/web", "build"], { env: { CLOUDFLARE_ENV: "preview" } });

  const generatedConfig = workspacePath("apps/web/dist/server/wrangler.json");
  const config = JSON.parse(readFileSync(generatedConfig, "utf8"));
  config.name = names.web;
  config.workers_dev = true;
  config.routes = [{ pattern: webHost, custom_domain: true }];
  config.vars = {
    ...config.vars,
    API_BASE_URL: urls.api,
    WEB_BASE_URL: urls.web,
    WORKOS_REDIRECT_URI: `${urls.web}/api/auth/callback`,
  };
  config.services = [{ binding: "API", service: names.api }];
  writeJson(generatedConfig, config);

  const webSecretsPath = fileURLToPath(new URL("web.secrets.json", outDir));
  writeJson(webSecretsPath, {
    WORKOS_API_KEY: workosApiKey,
    WORKOS_COOKIE_PASSWORD: prSecrets.WORKOS_COOKIE_PASSWORD,
    ...optionalSentrySecrets("web"),
  });
  await run("pnpm", [
    "exec",
    "wrangler",
    "deploy",
    "--config",
    generatedConfig,
    "--var",
    `SENTRY_RELEASE:${release}`,
    "--secrets-file",
    webSecretsPath,
  ]);
  return true;
}

function apiConfig() {
  return baseConfig("api", {
    main: workspacePath("apps/api/src/index.ts"),
    compatibility_flags: ["nodejs_compat"],
    placement: { mode: "targeted", region: "aws:us-east-1" },
    vars: {
      API_KEY_ENV: "preview",
      API_BASE_URL: urls.api,
      CONTENT_BASE_URL: urls.content,
      CONTENT_CAPABILITY_DOMAIN: contentCapabilityDomain,
      CONTENT_CAPABILITY_HOST_SUFFIX: contentCapabilityHostSuffix,
      CLEANUP_BATCH_SIZE: "100",
      EPHEMERAL_PROVISION_DELAY_MS: "200",
      AGENT_PASTE_ENV: "preview",
    },
    hyperdrive: [{ binding: "DB", id: hyperdriveId }],
    r2_buckets: [{ binding: "ARTIFACTS", bucket_name: "agent-paste-artifacts-preview" }],
    kv_namespaces: [{ binding: "DENYLIST", id: "5780695433d4494897dcbb78bcb4f180" }],
    ratelimits: [
      rateLimit("ACTOR_RATE_LIMIT", `4${prNumber}001`, 60, 60),
      rateLimit("WORKSPACE_BURST_CAP", `4${prNumber}002`, 300, 10),
      rateLimit("ARTIFACT_RATE_LIMIT", `4${prNumber}003`, 600, 60),
      rateLimit("EPHEMERAL_PROVISION_IP_RATE_LIMIT", `4${prNumber}004`, 10, 60),
      rateLimit("EPHEMERAL_PROVISION_GLOBAL_RATE_LIMIT", `4${prNumber}005`, 300, 60),
    ],
    durable_objects: {
      bindings: [
        {
          name: "WRITE_ALLOWANCE",
          class_name: "WorkspaceWriteAllowance",
        },
        {
          name: "EPHEMERAL_PROVISION_GATE",
          class_name: "EphemeralProvisionGate",
        },
      ],
    },
    migrations: [
      {
        tag: "v1-write-allowance",
        new_sqlite_classes: ["WorkspaceWriteAllowance"],
      },
      {
        tag: "v2-ephemeral-provision-gate",
        new_sqlite_classes: ["EphemeralProvisionGate"],
      },
    ],
    queues: {
      producers: [
        { queue: jobQueues.bundleGenerate, binding: "BUNDLE_GENERATE_QUEUE" },
        { queue: jobQueues.safetyScan, binding: "SAFETY_SCAN_QUEUE" },
      ],
    },
  });
}

function uploadConfig() {
  return baseConfig("upload", {
    main: workspacePath("apps/upload/src/index.ts"),
    compatibility_flags: ["nodejs_compat"],
    placement: { mode: "targeted", region: "aws:us-east-1" },
    vars: {
      API_KEY_ENV: "preview",
      API_BASE_URL: urls.api,
      CONTENT_BASE_URL: urls.content,
      CONTENT_CAPABILITY_DOMAIN: contentCapabilityDomain,
      CONTENT_CAPABILITY_HOST_SUFFIX: contentCapabilityHostSuffix,
      UPLOAD_BASE_URL: urls.upload,
      UPLOAD_URL_TTL_SECONDS: "900",
      AGENT_PASTE_ENV: "preview",
    },
    hyperdrive: [{ binding: "DB", id: hyperdriveId }],
    r2_buckets: [{ binding: "ARTIFACTS", bucket_name: "agent-paste-artifacts-preview" }],
    ratelimits: [
      rateLimit("ACTOR_RATE_LIMIT", `4${prNumber}011`, 60, 60),
      rateLimit("WORKSPACE_BURST_CAP", `4${prNumber}012`, 300, 10),
    ],
  });
}

function contentConfig() {
  return baseConfig("content", {
    main: workspacePath("apps/content/src/index.ts"),
    compatibility_flags: ["nodejs_compat"],
    routes: [
      {
        pattern: `*${contentCapabilityHostSuffix}.${contentCapabilityDomain}/*`,
        zone_name: contentCapabilityDomain,
      },
    ],
    vars: {
      CONTENT_BASE_URL: urls.content,
      CONTENT_CAPABILITY_DOMAIN: contentCapabilityDomain,
      CONTENT_CAPABILITY_HOST_SUFFIX: contentCapabilityHostSuffix,
      CONTENT_SIGNING_KID: "v1",
      AGENT_PASTE_ENV: "preview",
    },
    r2_buckets: [{ binding: "ARTIFACTS", bucket_name: "agent-paste-artifacts-preview" }],
    kv_namespaces: [{ binding: "DENYLIST", id: "5780695433d4494897dcbb78bcb4f180" }],
    ratelimits: [
      rateLimit("ARTIFACT_RATE_LIMIT", `4${prNumber}003`, 600, 60),
      rateLimit("CAPABILITY_LOOKUP_RATE_LIMIT", `4${prNumber}006`, 3000, 60),
    ],
  });
}

function jobsConfig() {
  return baseConfig("jobs", {
    main: workspacePath("apps/jobs/src/index.ts"),
    compatibility_flags: ["nodejs_compat"],
    // Hourly only: the 15-minute tick woke the PR's Neon branch compute 96
    // times a day. The hourly sweep also runs upload cleanup (apps/jobs/src/cron.ts).
    triggers: { crons: ["0 * * * *"] },
    vars: {
      AGENT_PASTE_ENV: "preview",
      JOBS_ENABLED: "true",
      SMOKE_SYNC_BYTE_PURGE: "true",
    },
    hyperdrive: [{ binding: "DB", id: hyperdriveId }],
    r2_buckets: [{ binding: "ARTIFACTS", bucket_name: "agent-paste-artifacts-preview" }],
    kv_namespaces: [{ binding: "DENYLIST", id: "5780695433d4494897dcbb78bcb4f180" }],
    queues: {
      producers: [
        { queue: jobQueues.bytePurge, binding: "BYTE_PURGE_QUEUE" },
        { queue: jobQueues.safetyScan, binding: "SAFETY_SCAN_QUEUE" },
        { queue: jobQueues.bundleGenerate, binding: "BUNDLE_GENERATE_QUEUE" },
      ],
      consumers: [
        {
          queue: jobQueues.bytePurge,
          max_batch_size: 50,
          max_retries: 3,
          dead_letter_queue: jobQueues.bytePurgeDlq,
        },
        {
          queue: jobQueues.safetyScan,
          max_batch_size: 1,
          max_retries: 3,
          dead_letter_queue: jobQueues.safetyScanDlq,
        },
        {
          queue: jobQueues.bundleGenerate,
          max_batch_size: 1,
          max_retries: 5,
          dead_letter_queue: jobQueues.bundleGenerateDlq,
        },
        {
          queue: jobQueues.bundleGenerateDlq,
          max_batch_size: 10,
        },
      ],
    },
  });
}

function apexConfig() {
  return baseConfig("apex", {
    main: workspacePath("apps/apex/src/server.ts"),
    compatibility_flags: ["nodejs_compat"],
    assets: {
      binding: "ASSETS",
      directory: workspacePath("apps/apex/dist/client"),
      not_found_handling: "none",
      run_worker_first: true,
    },
    vars: {
      AGENT_PASTE_ENV: "preview",
      // Match the billing-on build above so the runtime-served sitemap.xml/llms
      // text assets list /pricing consistently with the prerendered HTML.
      BILLING_ENABLED: "true",
    },
  });
}

function baseConfig(app, config) {
  const checkedIn = readWranglerConfig(workspacePath(`apps/${app}/wrangler.jsonc`));
  return {
    $schema: workspacePath("node_modules/wrangler/config-schema.json"),
    name: names[app],
    compatibility_date: "2026-05-21",
    workers_dev: true,
    observability: checkedIn.env?.preview?.observability ?? checkedIn.observability,
    ...config,
  };
}

function optionalSentrySecrets(app) {
  const values = {};
  for (const name of secretsForApp(app, "preview", { source: "sentry" })) {
    const value = resolveSecretValue(name, "preview");
    if (value) {
      values[name] = value;
    }
  }
  return values;
}

function rateLimit(name, namespaceId, limit, period) {
  return {
    name,
    namespace_id: namespaceId.slice(0, 32),
    simple: { limit, period },
  };
}

function pickSecrets(app, names) {
  const values = optionalSentrySecrets(app);
  for (const name of names) {
    values[name] = prSecrets[name];
  }
  return values;
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function emitOutput(name, value) {
  process.stdout.write(`${name}=${value}\n`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  }
}

function run(command, args, options = {}) {
  return spawnCommand(command, args, { ...options, env: { ...options.env, SENTRY_RELEASE: release }, inherit: true });
}

function requiredEnv(name, fallback) {
  const value = process.env[name] ?? fallback;
  if (!value) {
    throw new Error(`Set ${name}.`);
  }
  return value;
}

function workspacePath(path) {
  return fileURLToPath(new URL(`../${path}`, import.meta.url));
}

function createPrSecrets() {
  const apiKeyPepper = process.env.PREVIEW_API_KEY_PEPPER_V1 ?? prPreviewSecret("api-key-pepper");
  const smokeHarnessSecret =
    process.env.AGENT_PASTE_PR_SMOKE_HARNESS_SECRET ??
    process.env.AGENT_PASTE_PREVIEW_SMOKE_HARNESS_SECRET ??
    prPreviewSecret("smoke-harness", 32);
  const streamInternalSecret =
    process.env.AGENT_PASTE_PREVIEW_STREAM_INTERNAL_SECRET ?? prPreviewSecret("stream-internal", 32);
  const values = {
    CONTENT_SIGNING_SECRET: process.env.PREVIEW_CONTENT_SIGNING_SECRET ?? prPreviewSecret("content-signing"),
    UPLOAD_SIGNING_SECRET: process.env.PREVIEW_UPLOAD_SIGNING_SECRET ?? prPreviewSecret("upload-signing"),
    ARTIFACT_BYTES_ENCRYPTION_KEY:
      process.env.PREVIEW_ARTIFACT_BYTES_ENCRYPTION_KEY ?? prPreviewSecret("artifact-bytes-encryption"),
    API_KEY_PEPPER_V1: apiKeyPepper,
    SMOKE_HARNESS_SECRET: smokeHarnessSecret,
    STREAM_INTERNAL_SECRET: streamInternalSecret,
    // AuthKit seals its session cookie with this; 32+ chars required. Derived so
    // a PR's web worker can decrypt cookies it set on an earlier deploy.
    WORKOS_COOKIE_PASSWORD: process.env.PREVIEW_WORKOS_COOKIE_PASSWORD ?? prPreviewSecret("workos-cookie-password", 32),
  };
  if (process.env.GITHUB_ACTIONS) {
    for (const value of Object.values(values)) {
      process.stdout.write(`::add-mask::${value}\n`);
    }
  }
  return values;
}

function prPreviewSecret(label, byteLength = 48) {
  const seed = process.env.PR_PREVIEW_SECRET_SEED;
  if (!seed) {
    return secretBytes(byteLength);
  }
  const encodedLength = Math.ceil((byteLength * 4) / 3);
  return createHmac("sha512", seed)
    .update(`agent-paste:pr-preview:${prNumber}:${label}`)
    .digest("base64url")
    .slice(0, encodedLength);
}

function secretBytes(byteLength = 48) {
  return randomBytes(byteLength).toString("base64url");
}
