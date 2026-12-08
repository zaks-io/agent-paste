import { sentryTanstackStart } from "@sentry/tanstackstart-react/vite";
import { describe, expect, it } from "vitest";
import { sentryBuildOptions } from "../src/sentry-build-options";

describe("Sentry build release", () => {
  it("injects the supplied deployment SHA through the installed Sentry plugin", async () => {
    const sha = "34a3845068cf02328e3704cb662b385369e07a6e";
    const options = sentryBuildOptions({ SENTRY_AUTH_TOKEN: "test-token", SENTRY_RELEASE: sha });
    if (!options) throw new Error("Expected Sentry upload options");
    const plugin = sentryTanstackStart({ ...options, telemetry: false }).find(
      ({ name }) => name === "sentry-tanstackstart-server-entry-tunnel",
    );
    if (typeof plugin?.resolveId !== "function" || typeof plugin.load !== "function") {
      throw new Error("Expected Sentry server entry hooks");
    }
    const id = Reflect.apply(plugin.resolveId, {}, ["virtual:sentry-tanstackstart-release"]);
    expect(id).toBeTruthy();
    const release = await Reflect.apply(plugin.load, {}, [id]);
    expect(release).toContain(sha);
  });

  it("skips uploads without a token", () => {
    expect(sentryBuildOptions({})).toBeUndefined();
  });

  it.each([undefined, "", "   ", "release\ninvalid"])("fails before upload for invalid release %s", (release) => {
    expect(() => sentryBuildOptions({ SENTRY_AUTH_TOKEN: "test-token", SENTRY_RELEASE: release })).toThrow(
      /SENTRY_RELEASE/,
    );
  });
});
