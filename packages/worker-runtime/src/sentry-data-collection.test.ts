import { describe, expect, it } from "vitest";
import { SENTRY_DATA_COLLECTION } from "./sentry-data-collection.js";

describe("SENTRY_DATA_COLLECTION", () => {
  it("turns off every Sentry 11 collect-all default that can carry user data", () => {
    expect(SENTRY_DATA_COLLECTION).toEqual({
      userInfo: false,
      cookies: false,
      httpHeaders: {
        request: { deny: ["forwarded", "-ip", "remote-", "via", "-user"] },
        response: { deny: ["forwarded", "-ip", "remote-", "via", "-user"] },
      },
      urlQueryParams: false,
      httpBodies: [],
      databaseQueryData: false,
      queues: false,
      genAI: { inputs: false, outputs: false },
      graphQL: { document: false, variables: false },
    });
  });
});
