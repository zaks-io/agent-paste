import { afterEach, describe, expect, it, vi } from "vitest";
import { docsMarkdownPath, docsPagesForBilling } from "./docs/registry";
import { type Env, handleRequest } from "./server";

const APEX = "https://agent-paste.sh";

// The CF static-asset server is mocked: prerendered HTML/files are served by the
// ASSETS binding in production, so here we only exercise the worker shim around
// it (text assets, redirects, method gate, header stamping, 404).
const okHtmlAssets = {
  async fetch() {
    return new Response("<!doctype html><html></html>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  },
};

const notFoundAssets = {
  async fetch() {
    return new Response("nope", { status: 404 });
  },
};

const htmlRewriterGlobal = globalThis as typeof globalThis & { HTMLRewriter?: unknown };
const originalHtmlRewriter = htmlRewriterGlobal.HTMLRewriter;
const ANALYTICS_SCRIPT_FIXTURE = '<script defer src="https://static.cloudflareinsights.com/beacon.min.js"></script>';
const claimCode = "clm_01K2P8Y2S3T4V5W6X7Y8Z9ABCD";

function env(extra: Partial<Env> = {}): Env {
  return { ASSETS: okHtmlAssets, ...extra };
}

async function get(path: string, extra: Partial<Env> = {}): Promise<Response> {
  return handleRequest(new Request(`${APEX}${path}`), env(extra));
}

async function post(path: string, body: unknown, extra: Partial<Env> = {}): Promise<Response> {
  return handleRequest(
    new Request(`${APEX}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    env(extra),
  );
}

describe("text and data assets", () => {
  it("serves /llms.txt as text/plain", async () => {
    const response = await get("/llms.txt");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const body = await response.text();
    expect(body.length).toBeGreaterThan(0);
  });

  it("serves /agents.md as text/markdown", async () => {
    const response = await get("/agents.md");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    const body = await response.text();
    expect(body.length).toBeGreaterThan(0);
  });

  it("serves /auth.md as an agent-registration skill scanners can identify", async () => {
    const response = await get("/auth.md");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    const body = await response.text();
    expect(body.split("\n")[0]).toMatch(/^# .*auth\.md/);
    expect(body).toContain("/.well-known/oauth-authorization-server");
  });

  it("exposes the repository skill through every public agent docs entry point", async () => {
    const skillPath = "github.com/zaks-io/agent-paste/tree/main/skills/agent-paste";
    for (const path of ["/agents.md", "/llms.txt", "/docs/getting-started.md", "/llms-full.txt"]) {
      expect(await (await get(path)).text()).toContain(skillPath);
    }
  });

  it("grants cross-origin reads on the agent-skills discovery documents", async () => {
    const paths = ["/.well-known/agent-skills/index.json", "/.well-known/agent-skills/agent-paste/SKILL.md"];
    for (const path of paths) {
      const response = await get(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  it("leaves other static assets same-origin", async () => {
    const response = await get("/.well-known/agent-skills-decoy/index.json");
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("keeps claim-code query strings out of public agent docs", async () => {
    for (const path of [
      "/llms.txt",
      "/agents.md",
      "/llms-full.txt",
      "/docs/cli.md",
      "/docs/ephemeral.md",
      "/docs/getting-started.md",
    ]) {
      const body = await (await get(path)).text();
      expect(body).not.toContain("?claim_code");
    }
  });

  it("serves the docs index Markdown twin from the page registry", async () => {
    const response = await get("/docs.md");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    const body = await response.text();
    expect(body).toContain("# agent-paste docs");
    for (const page of docsPagesForBilling(false)) {
      expect(body).toContain(`[${page.title}](${docsMarkdownPath(page)})`);
    }
    expect(body).not.toContain("Billing and Plans");
  });

  it("adds billing to the docs index Markdown twin only when billing is enabled", async () => {
    const body = await (await get("/docs.md", { BILLING_ENABLED: "true" })).text();
    expect(body).toContain("[Billing and Plans](/docs/billing.md)");
  });

  it("serves a docs child Markdown twin", async () => {
    const response = await get("/docs/safety.md");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    const body = await response.text();
    expect(body.length).toBeGreaterThan(0);
  });

  it("serves /llms-full.txt with the complete docs corpus", async () => {
    const response = await get("/llms-full.txt");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const summary = await (await get("/llms.txt")).text();
    const body = await response.text();
    expect(body.length).toBeGreaterThan(summary.length);
  });

  it("adds billing to /llms-full.txt only when billing is enabled", async () => {
    const disabled = await (await get("/llms-full.txt")).text();
    const enabled = await (await get("/llms-full.txt", { BILLING_ENABLED: "true" })).text();
    expect(enabled.length).toBeGreaterThan(disabled.length);
  });

  it("serves /install.sh as a checksum-verifying POSIX script", async () => {
    const response = await get("/install.sh");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/x-shellscript; charset=utf-8");
    const body = await response.text();
    expect(body.startsWith("#!/bin/sh")).toBe(true);
    expect(body).toContain("zaks-io/agent-paste");
    expect(body).toContain("SHA256SUMS");
    expect(body).toContain("checksum mismatch");
    expect(body).toContain("--fail");
  });

  it("serves /install.ps1 as a PowerShell script", async () => {
    const response = await get("/install.ps1");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const body = await response.text();
    expect(body).toContain("Get-FileHash");
    expect(body).toContain("agent-paste-windows-x64.exe");
    expect(body).toContain("SHA256SUMS");
  });

  it("serves /robots.txt with a sitemap pointer", async () => {
    const response = await get("/robots.txt");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const body = await response.text();
    expect(body).toContain("User-agent: *");
    expect(body).toContain("Sitemap: https://agent-paste.sh/sitemap.xml");
  });

  it("reserves training rights in /robots.txt via a content signal", async () => {
    const body = await (await get("/robots.txt")).text();
    expect(body).toContain("Content-Signal: search=yes, ai-input=yes, ai-train=no");
    // The signals are only an Article 4 reservation if the policy text they
    // reference travels with them.
    expect(body).toContain("ARTICLE 4 OF THE EUROPEAN");
    // Directive must sit inside the user-agent group it applies to.
    expect(body.indexOf("User-agent: *")).toBeLessThan(body.indexOf("Content-Signal:"));
  });

  it("serves /.well-known/security.txt with public contact metadata", async () => {
    const response = await get("/.well-known/security.txt");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const body = await response.text();
    expect(body).toContain("Contact: mailto:support@agent-paste.sh");
    expect(body).toContain("Preferred-Languages: en");
    expect(body).toContain("Canonical: https://agent-paste.sh/.well-known/security.txt");
    expect(body).toContain("Expires: 2027-06-12T00:00:00Z");
  });

  it("serves /.well-known/gpc.json with the GPC support declaration", async () => {
    const response = await get("/.well-known/gpc.json");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    await expect(response.json()).resolves.toEqual({ gpc: true, lastUpdate: "2026-06-14" });
  });

  it("serves /sitemap.xml with the public URL set", async () => {
    const response = await get("/sitemap.xml");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    const body = await response.text();
    for (const loc of [
      "/",
      "/about",
      "/how-it-works",
      "/docs",
      "/docs.md",
      "/terms",
      "/privacy",
      "/llms.txt",
      "/llms-full.txt",
    ]) {
      expect(body).toContain(`<loc>https://agent-paste.sh${loc}</loc>`);
    }
    // Install scripts are downloadable assets, not indexable pages: they must
    // not appear in the sitemap.
    for (const loc of ["/install.sh", "/install.ps1"]) {
      expect(body).not.toContain(`<loc>https://agent-paste.sh${loc}</loc>`);
    }
    for (const loc of ["/pricing", "/docs/billing", "/docs/billing.md"]) {
      expect(body).not.toContain(`<loc>https://agent-paste.sh${loc}</loc>`);
    }
    // Every entry carries a lastmod with an ISO (YYYY-MM-DD) date, and there is
    // exactly one lastmod per loc.
    const locCount = (body.match(/<loc>/g) ?? []).length;
    const lastmods = body.match(/<lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod>/g) ?? [];
    expect(lastmods.length).toBe(locCount);
  });

  it("returns text assets with no body for HEAD", async () => {
    const markdown = await handleRequest(new Request(`${APEX}/docs/getting-started.md`, { method: "HEAD" }), env());
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(await markdown.text()).toBe("");

    const shell = await handleRequest(new Request(`${APEX}/install.sh`, { method: "HEAD" }), env());
    expect(shell.status).toBe(200);
    expect(shell.headers.get("content-type")).toBe("text/x-shellscript; charset=utf-8");
    expect(await shell.text()).toBe("");
  });
});

describe("markdown content negotiation", () => {
  const MARKDOWN = "text/markdown; charset=utf-8";
  const BROWSER_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8";

  async function fetchAs(path: string, accept: string, extra: Partial<Env> = {}): Promise<Response> {
    return handleRequest(new Request(`${APEX}${path}`, { headers: { accept } }), env(extra));
  }

  it.each(["/", "/about", "/how-it-works", "/docs", "/terms", "/privacy", "/docs/cli"])(
    "returns the Markdown twin of %s for Accept: text/markdown",
    async (path) => {
      const response = await fetchAs(path, "text/markdown");
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(MARKDOWN);
      expect(response.headers.get("vary")).toBe("accept");
      expect(await response.text()).toMatch(/^# \S/);
    },
  );

  it("serves the same body at the page URL and at its Markdown twin", async () => {
    const negotiated = await (await fetchAs("/about", "text/markdown")).text();
    const direct = await (await get("/about.md")).text();
    expect(negotiated).toBe(direct);
    expect(negotiated.length).toBeGreaterThan(0);
  });

  it("keeps HTML the default for browsers and unspecific clients", async () => {
    for (const accept of [BROWSER_ACCEPT, "*/*", "text/plain"]) {
      const response = await fetchAs("/", accept);
      expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    }
    const noAccept = await get("/");
    expect(noAccept.headers.get("content-type")).toBe("text/html; charset=utf-8");
  });

  it("tells caches that Accept selects the representation of an HTML page", async () => {
    expect((await get("/")).headers.get("vary")).toBe("accept");
    expect((await get("/about")).headers.get("vary")).toBe("accept");
    // A path with no Markdown twin has one representation and no Accept variance.
    expect((await get("/agent-paste-social.png")).headers.get("vary")).toBe(null);
  });

  it("carries the homepage discovery links on the negotiated representation", async () => {
    // Same URL, same resource: the client most likely to use the discovery links
    // is the one asking for Markdown, so the twin must not drop them.
    const expected = (await get("/")).headers.get("link");
    expect(expected).not.toBeNull();
    expect((await fetchAs("/", "text/markdown")).headers.get("link")).toBe(expected);
    // Inner pages advertise nothing, in either representation.
    expect((await fetchAs("/about", "text/markdown")).headers.get("link")).toBeNull();
  });

  it("negotiates /pricing only where the billing routes exist", async () => {
    // Production runs BILLING_ENABLED=false, where /pricing is not prerendered at
    // all, so the twin has to 404 with the page rather than outlive it.
    const disabled = await fetchAs("/pricing", "text/markdown", { ASSETS: notFoundAssets });
    expect(disabled.status).toBe(404);
    expect(disabled.headers.get("vary")).toBe("accept");

    const enabled = await fetchAs("/pricing", "text/markdown", { BILLING_ENABLED: "true" });
    expect(enabled.status).toBe(200);
    expect(enabled.headers.get("content-type")).toBe(MARKDOWN);
    expect(await enabled.text()).toContain("| Feature |");
  });

  it("leaves unknown paths to the asset server", async () => {
    const response = await handleRequest(
      new Request(`${APEX}/nope`, { headers: { accept: "text/markdown" } }),
      env({ ASSETS: notFoundAssets }),
    );
    expect(response.status).toBe(404);
  });

  it("returns a negotiated Markdown twin with no body for HEAD", async () => {
    const response = await handleRequest(
      new Request(`${APEX}/`, { method: "HEAD", headers: { accept: "text/markdown" } }),
      env(),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(MARKDOWN);
    expect(await response.text()).toBe("");
  });

  it("lists every Markdown twin in the sitemap", async () => {
    const body = await (await get("/sitemap.xml")).text();
    for (const loc of ["/index.md", "/about.md", "/how-it-works.md", "/terms.md", "/privacy.md", "/docs/cli.md"]) {
      expect(body).toContain(`<loc>https://agent-paste.sh${loc}</loc>`);
    }
  });
});

describe("funnel events", () => {
  it("records prompt_copied to Workers Analytics Engine", async () => {
    const writeDataPoint = vi.fn();

    const response = await post(
      "/__funnel/events",
      { event: "prompt_copied", claim_code: claimCode, prompt_variant: "hero_agent_session_v1" },
      { FUNNEL_EVENTS: { writeDataPoint } },
    );

    expect(response.status).toBe(204);
    expect(writeDataPoint).toHaveBeenCalledWith({
      indexes: [claimCode],
      blobs: ["prompt_copied", "apex", claimCode, "", "", "", "hero_agent_session_v1", ""],
      doubles: [1, 0],
    });
  });

  it("rejects invalid funnel events without writing analytics", async () => {
    const writeDataPoint = vi.fn();

    const response = await post(
      "/__funnel/events",
      { event: "prompt_copied", claim_code: "bad", prompt_variant: "hero_agent_session_v1" },
      { FUNNEL_EVENTS: { writeDataPoint } },
    );

    expect(response.status).toBe(400);
    expect(writeDataPoint).not.toHaveBeenCalled();
  });

  it("rejects simple-content-type and oversized funnel requests", async () => {
    const writeDataPoint = vi.fn();
    const simple = await handleRequest(
      new Request(`${APEX}/__funnel/events`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ event: "prompt_copied", claim_code: claimCode, prompt_variant: "hero" }),
      }),
      env({ FUNNEL_EVENTS: { writeDataPoint } }),
    );
    const oversized = await handleRequest(
      new Request(`${APEX}/__funnel/events`, {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": String(16 * 1024 + 1) },
        body: "{}",
      }),
      env({ FUNNEL_EVENTS: { writeDataPoint } }),
    );

    expect(simple.status).toBe(415);
    expect(oversized.status).toBe(400);
    expect(writeDataPoint).not.toHaveBeenCalled();
  });
});

describe("client config", () => {
  it("serves browser Sentry config from runtime env", async () => {
    const response = await get("/__client/config.json", {
      AGENT_PASTE_ENV: "production",
      SENTRY_DSN: " https://public@example.ingest.us.sentry.io/1 ",
      SENTRY_RELEASE: "agent-paste@commit",
      SENTRY_TRACES_SAMPLE_RATE: "0.25",
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-security-policy")).toContain("https://*.ingest.us.sentry.io");
    await expect(response.json()).resolves.toEqual({
      sentry: {
        dsn: "https://public@example.ingest.us.sentry.io/1",
        environment: "production",
        release: "agent-paste@commit",
        tracesSampleRate: 0.25,
      },
    });
  });

  it("returns a stable null Sentry DSN when browser monitoring is not configured", async () => {
    const response = await get("/__client/config.json");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      sentry: {
        dsn: null,
        environment: "dev",
        tracesSampleRate: 1,
      },
    });
  });
});

describe("billing-gated text assets", () => {
  it("lists pricing and billing docs in the sitemap only when billing is enabled", async () => {
    expect(await (await get("/sitemap.xml")).text()).not.toContain("<loc>https://agent-paste.sh/pricing</loc>");
    const enabled = await (await get("/sitemap.xml", { BILLING_ENABLED: "true" })).text();
    for (const loc of ["/pricing", "/docs/billing", "/docs/billing.md"]) {
      expect(enabled).toContain(`<loc>https://agent-paste.sh${loc}</loc>`);
    }
  });

  it("adds the Pricing section to llms.txt only when billing is enabled", async () => {
    expect(await (await get("/llms.txt")).text()).not.toContain("## Pricing");
    const enabled = await (await get("/llms.txt", { BILLING_ENABLED: "true" })).text();
    expect(enabled).toContain("## Pricing");
    expect(enabled).toContain("/pricing");
    expect(enabled).toContain("https://app.agent-paste.sh/billing");
  });

  it("404s /docs/billing.md when billing is disabled", async () => {
    const response = await get("/docs/billing.md", { ASSETS: notFoundAssets });
    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("not_found");
  });

  it("404s /docs/billing when billing is disabled", async () => {
    const response = await get("/docs/billing", { ASSETS: notFoundAssets });
    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("not_found");
  });

  it("serves /docs/billing.md when billing is enabled", async () => {
    const response = await get("/docs/billing.md", { BILLING_ENABLED: "true" });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("# Billing and Plans");
    expect(body).toContain("## Upgrade");
  });
});

describe("product redirects", () => {
  it("redirects /dashboard to the app domain with no cookie", async () => {
    const response = await get("/dashboard");
    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe("https://app.agent-paste.sh/dashboard");
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("preserves query strings and redirects nested paths", async () => {
    expect((await get("/artifacts?cursor=abc")).headers.get("location")).toBe(
      "https://app.agent-paste.sh/artifacts?cursor=abc",
    );
    expect((await get("/artifacts/art_01HZ8K2X9NPQR3VW7TYBE5MCDF")).headers.get("location")).toBe(
      "https://app.agent-paste.sh/artifacts/art_01HZ8K2X9NPQR3VW7TYBE5MCDF",
    );
    expect((await get("/r/token-abc")).headers.get("location")).toBe("https://app.agent-paste.sh/r/token-abc");
  });

  it("maps /login and /logout vanity paths to the app auth routes", async () => {
    expect((await get("/login?return_to=%2Fdashboard")).headers.get("location")).toBe(
      "https://app.agent-paste.sh/api/auth/sign-in?return_to=%2Fdashboard",
    );
    expect((await get("/logout")).headers.get("location")).toBe("https://app.agent-paste.sh/api/auth/sign-out");
    expect((await get("/login/")).headers.get("location")).toBe("https://app.agent-paste.sh/api/auth/sign-in");
  });
});

describe("marketing domain aliases", () => {
  it.each(["agent-paste.com", "www.agent-paste.com"])(
    "redirects %s to the exact canonical path and query",
    async (hostname) => {
      const response = await handleRequest(new Request(`http://${hostname}/docs/sharing?source=alias`), env());

      expect(response.status).toBe(308);
      expect(response.headers.get("location")).toBe("https://agent-paste.sh/docs/sharing?source=alias");
      expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
      expect(response.headers.get("set-cookie")).toBeNull();
    },
  );
});

describe("method gate and health", () => {
  it("answers OPTIONS preflight with 204 and an Allow header", async () => {
    const response = await handleRequest(new Request(`${APEX}/`, { method: "OPTIONS" }), env());
    expect(response.status).toBe(204);
    expect(response.headers.get("allow")).toContain("GET");
  });

  it("rejects non-GET/HEAD methods with 405", async () => {
    const response = await handleRequest(new Request(`${APEX}/`, { method: "POST" }), env());
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toContain("GET");
  });

  it("answers /healthz with 200 ok and no cookie", async () => {
    const response = await get("/healthz");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("set-cookie")).toBeNull();
  });
});

describe("ASSETS delegation and 404", () => {
  it("delegates prerendered assets to the ASSETS binding and stamps security headers", async () => {
    let calls = 0;
    const response = await handleRequest(
      new Request(`${APEX}/fonts/CabinetGrotesk-Variable.woff2`),
      env({
        ASSETS: {
          async fetch() {
            calls += 1;
            return new Response("@font-face { }", { status: 200, headers: { "content-type": "font/woff2" } });
          },
        },
      }),
    );
    expect(calls).toBe(1);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("font/woff2");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  });

  it("returns an HTML asset with no body for HEAD", async () => {
    const response = await handleRequest(new Request(`${APEX}/docs/getting-started`, { method: "HEAD" }), env());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await response.text()).toBe("");
  });

  it("strips the analytics beacon from opted-out HTML asset responses", async () => {
    installTestHtmlRewriter();
    const response = await handleRequest(
      new Request(`${APEX}/`, { headers: { "sec-gpc": "1" } }),
      env({
        ASSETS: {
          async fetch() {
            return new Response(`<!doctype html>${ANALYTICS_SCRIPT_FIXTURE}<main>ok</main>`, {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          },
        },
      }),
    );

    const body = await response.text();
    expect(body).not.toContain("static.cloudflareinsights.com/beacon.min.js");
    expect(body).toContain("<main>ok</main>");
  });

  it("404s unknown paths and still stamps security headers", async () => {
    const response = await get("/no-such-page", { ASSETS: notFoundAssets });
    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("not_found");
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  it("404s /pricing when billing is disabled (no prerendered page)", async () => {
    const response = await get("/pricing", { ASSETS: notFoundAssets });
    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("not_found");
  });

  it("falls through a .md path with no matching page to the asset 404", async () => {
    // Shape-matches the docs Markdown route but is not a real page, so the text
    // emitter yields nothing and the request drops to the ASSETS binding.
    const response = await get("/docs/not-a-real-page.md", { ASSETS: notFoundAssets });
    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("not_found");
  });
});

afterEach(() => {
  Object.defineProperty(htmlRewriterGlobal, "HTMLRewriter", { value: originalHtmlRewriter, configurable: true });
});

function installTestHtmlRewriter() {
  class TestHtmlRewriter {
    on() {
      return this;
    }

    transform(response: Response): Response {
      const stream = new ReadableStream({
        async start(controller) {
          const text = await response.text();
          expect(text).toContain(ANALYTICS_SCRIPT_FIXTURE);
          controller.enqueue(new TextEncoder().encode("<!doctype html><main>ok</main>"));
          controller.close();
        },
      });
      return new Response(stream, response);
    }
  }

  Object.defineProperty(htmlRewriterGlobal, "HTMLRewriter", { value: TestHtmlRewriter, configurable: true });
}

it("never sets cookies on any apex response", async () => {
  const paths = [
    "/",
    "/about",
    "/docs",
    "/docs.md",
    "/docs/billing",
    "/docs/billing.md",
    "/terms",
    "/privacy",
    "/llms.txt",
    "/llms-full.txt",
    "/agents.md",
    "/auth.md",
    "/install.sh",
    "/install.ps1",
    "/robots.txt",
    "/.well-known/gpc.json",
    "/.well-known/security.txt",
    "/.well-known/api-catalog",
    "/__client/config.json",
    "/sitemap.xml",
    "/dashboard",
    "/healthz",
  ];
  for (const path of paths) {
    const response = await get(path);
    expect(response.headers.get("set-cookie"), `cookie on ${path}`).toBeNull();
  }
});

describe("agent discovery", () => {
  function parseLinkHeader(value: string | null): { href: string; rel: string }[] {
    expect(value).not.toBeNull();
    return (value as string).split(/,\s*(?=<)/).map((entry) => {
      // RFC 8288 field-value: a bracketed URI reference followed by parameters
      // whose values are quoted-strings (so no nested quotes can sneak in).
      expect(entry).toMatch(/^<[^>]+>(?:; [a-z-]+="[^"]*")+$/);
      const href = entry.match(/^<([^>]+)>/)?.[1] as string;
      const rel = entry.match(/rel="([^"]+)"/)?.[1] as string;
      return { href, rel };
    });
  }

  it("advertises the machine-readable entry points on the homepage", async () => {
    const links = parseLinkHeader((await get("/")).headers.get("link"));
    const byRel = (rel: string) => links.filter((link) => link.rel === rel).map((link) => link.href);

    expect(byRel("api-catalog")).toEqual(["/.well-known/api-catalog"]);
    expect(byRel("service-desc")).toEqual(["https://api.agent-paste.sh/openapi.json"]);
    expect(byRel("service-doc")).toEqual(["/docs"]);
    expect(byRel("describedby").sort()).toEqual(["/agents.md", "/llms.txt"]);
  });

  it("advertises the same links on HEAD and on /index.html", async () => {
    const expected = (await get("/")).headers.get("link");
    const head = await handleRequest(new Request(`${APEX}/`, { method: "HEAD" }), env());
    expect(head.headers.get("link")).toBe(expected);
    expect((await get("/index.html")).headers.get("link")).toBe(expected);
  });

  it("does not advertise discovery links on inner pages", async () => {
    expect((await get("/docs")).headers.get("link")).toBeNull();
    expect((await get("/llms.txt")).headers.get("link")).toBeNull();
  });

  it("serves an RFC 9727 api-catalog linkset", async () => {
    const response = await get("/.well-known/api-catalog");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"',
    );

    const document = JSON.parse(await response.text()) as {
      linkset: { anchor: string; item?: { href: string }[]; [rel: string]: unknown }[];
    };
    const [catalog, ...apis] = document.linkset;
    expect(catalog?.anchor).toBe("https://agent-paste.sh/.well-known/api-catalog");
    expect(catalog?.item?.map((entry) => entry.href)).toEqual(apis.map((api) => api.anchor));

    for (const api of apis) {
      for (const rel of ["service-desc", "service-doc"]) {
        const targets = api[rel] as { href: string; type: string }[];
        expect(targets.length, `${api.anchor} ${rel}`).toBeGreaterThan(0);
        for (const target of targets) {
          expect(() => new URL(target.href)).not.toThrow();
          expect(target.type).toMatch(/^[a-z]+\/[a-z0-9.+-]+$/);
        }
      }
    }
  });
});
