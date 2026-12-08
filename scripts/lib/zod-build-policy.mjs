// @ts-check
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { resolveBracesConsumer } from "./braces-patch.mjs";

// These parsers consume inline Vite options and tsr.config.json from the repository.
// They resolve the same upstream-fixed Zod 4.6.7 release as the runtime consumers.
const configParsers = {
  "@tanstack/start-plugin-core": [
    "dist/esm/schema.js",
    "879d2e58ae9616896cf3f15de695b1cd13c7bc5ff4ecd5f906ad1862764d1c3b",
  ],
  "@tanstack/router-generator": [
    "dist/esm/config.js",
    "83c64f325f503d73a3774ce559595a6897d161594fce1772322a81c5dacb9fec",
  ],
  "@tanstack/router-plugin": [
    "dist/esm/core/config.js",
    "83a4c7403d5c38abad88485f38b0610504ae144c603f9bae43cd358ae2102483",
  ],
};

export const zodBuildConsumers = [
  "@agent-paste/web@0.0.0>@tanstack/react-start@1.170.0>@tanstack/react-start-rsc@0.1.69>@tanstack/start-plugin-core@1.173.0>@tanstack/router-generator@1.169.0>zod@4.6.7",
  "@agent-paste/web@0.0.0>@workos/authkit-tanstack-react-start@0.12.1>@tanstack/react-start@1.170.0>@tanstack/react-start-rsc@0.1.69>@tanstack/start-plugin-core@1.173.0>@tanstack/router-generator@1.169.0>zod@4.6.7",
  "@agent-paste/web@0.0.0>@tanstack/react-start@1.170.0>@tanstack/react-start-rsc@0.1.69>@tanstack/start-plugin-core@1.173.0>zod@4.6.7",
  "@agent-paste/web@0.0.0>@workos/authkit-tanstack-react-start@0.12.1>@tanstack/react-start@1.170.0>@tanstack/react-start-rsc@0.1.69>@tanstack/start-plugin-core@1.173.0>zod@4.6.7",
  "@agent-paste/web@0.0.0>@tanstack/react-start@1.170.0>@tanstack/react-start-rsc@0.1.69>@tanstack/start-plugin-core@1.173.0>@tanstack/router-plugin@1.170.0>zod@4.6.7",
  "@agent-paste/web@0.0.0>@workos/authkit-tanstack-react-start@0.12.1>@tanstack/react-start@1.170.0>@tanstack/react-start-rsc@0.1.69>@tanstack/start-plugin-core@1.173.0>@tanstack/router-plugin@1.170.0>zod@4.6.7",
].map((path) => {
  const expectedPath = path.split(">");
  return {
    workspace: "apps/web",
    chain: expectedPath.slice(1).map((part) => part.slice(0, part.lastIndexOf("@"))),
    expectedPath,
    version: "4.6.7",
  };
});

/** Verify the exact build-only consumer paths and reviewed config parser bytes.
 * @param {string} repoRoot
 */
export function verifyZodBuildConsumers(repoRoot) {
  const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
  for (const consumer of zodBuildConsumers) {
    for (let i = 0; i < consumer.expectedPath.length; i++) {
      const directory =
        i === 0
          ? join(repoRoot, consumer.workspace)
          : resolveBracesConsumer(repoRoot, { workspace: consumer.workspace, chain: consumer.chain.slice(0, i) });
      const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
      assert.equal(
        `${manifest.name}@${manifest.version}`,
        consumer.expectedPath[i],
        "Unreviewed Zod build dependency path",
      );
      const parser = configParsers[manifest.name];
      if (parser) assert.equal(digest(join(directory, parser[0])), parser[1], "Unreviewed TanStack config parser");
    }
    const directory = resolveBracesConsumer(repoRoot, consumer);
    assert.equal(
      createRequire(join(directory, "package.json"))(join(directory, "package.json")).version,
      consumer.version,
    );
  }
  return { paths: zodBuildConsumers.map((c) => c.expectedPath), configParsers };
}
