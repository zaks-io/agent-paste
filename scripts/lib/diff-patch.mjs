// @ts-check
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

const PATCH_PATH = "patches/diff@9.0.0.patch";
const PATCH_SHA256 = "3574e3fc6a90d19179613ac5adf724ae604a07d38f5fc982ae8b9144ec866393";
// The package's export map resolves only these builds. The UMD files under dist/ stay unpatched;
// no export condition reaches them.
const APPLY_SHA256 = {
  "libesm/patch/apply.js": "b773df645c1cd0076ee74e8fb51aba7288b9e874f738a73e3980ca7c90bffcc6",
  "libcjs/patch/apply.js": "7a402db2d50976c6c1f21ab494337d48c5942a69908c20284259a1dc352d7e3f",
};
const ROOT_EXPORT = {
  import: { types: "./libesm/index.d.ts", default: "./libesm/index.js" },
  require: { types: "./libcjs/index.d.ts", default: "./libcjs/index.js" },
};
const SYNCHRONOUS_FILES = 20_000;

const routerUtils = ["@tanstack/react-start", "@tanstack/react-start-rsc", "@tanstack/router-utils", "diff"];
const reviewedRouterUtils = [
  "@tanstack/react-start@1.170.0",
  "@tanstack/react-start-rsc@0.1.69",
  "@tanstack/router-utils@1.163.0",
  "diff@9.0.0",
];
// Each Snyk path names the consumer versions reviewed for this disposition. An upgrade anywhere
// on a path fails verification until the new consumer is reviewed and its path updated here.
export const diffConsumers = [
  { workspace: "apps/web", chain: routerUtils, snykPath: ["@agent-paste/web@0.0.0", ...reviewedRouterUtils] },
  {
    workspace: "apps/web",
    chain: ["@workos/authkit-tanstack-react-start", ...routerUtils],
    snykPath: ["@agent-paste/web@0.0.0", "@workos/authkit-tanstack-react-start@0.12.1", ...reviewedRouterUtils],
  },
];

export const diffFinding = {
  id: "SNYK-JS-DIFF-24169313",
  packageName: "diff",
  version: "9.0.0",
  reason:
    "The verified pnpm patch backports jsdiff #740, so applyPatches loops over synchronous callbacks instead of recursing once per file. TanStack router-utils, the only consumer, calls diffWords.",
};

/** Resolve the consumer's actual dependency, including packages with export maps.
 * @param {string} repoRoot
 * @param {{ workspace: string, chain: string[] }} consumer
 */
export function resolveDiffConsumer(repoRoot, consumer) {
  return resolveConsumerChain(repoRoot, consumer).directory;
}

/** @param {string} repoRoot @param {{ workspace: string, chain: string[] }} consumer */
function resolveConsumerChain(repoRoot, consumer) {
  let manifest = resolve(repoRoot, consumer.workspace, "package.json");
  const versioned = () => {
    const { name, version } = JSON.parse(readFileSync(manifest, "utf8"));
    return version ? `${name}@${version}` : name;
  };
  const path = [versioned()];
  for (const name of consumer.chain) {
    const candidates = createRequire(manifest).resolve.paths(name) ?? [];
    const found = candidates.map((path) => join(path, name, "package.json")).find(existsSync);
    assert(found, `Missing installed dependency ${name} from ${manifest}`);
    manifest = realpathSync(found);
    path.push(versioned());
  }
  return { directory: dirname(manifest), path };
}

/** Fail closed before Snyk may dispose of the version-only advisory.
 * @param {string} repoRoot
 */
export function verifyDiffPatch(repoRoot) {
  const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
  assert.equal(digest(join(repoRoot, PATCH_PATH)), PATCH_SHA256, "Unexpected diff patch bytes");
  const workspace = readFileSync(join(repoRoot, "pnpm-workspace.yaml"), "utf8");
  assert(workspace.includes(`\n  diff@9.0.0: ${PATCH_PATH}\n`), "Missing pnpm workspace patch registration");
  const manifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  assert.equal(manifest.pnpm?.patchedDependencies?.["diff@9.0.0"], PATCH_PATH, "Missing manifest patch registration");
  verifyLockedPatch(readFileSync(join(repoRoot, "pnpm-lock.yaml"), "utf8"));
  const store = join(repoRoot, "node_modules/.pnpm");
  verifyLockedPatch(readFileSync(join(store, "lock.yaml"), "utf8"));
  const directories = new Set();
  const allowedFindings = diffConsumers.map((consumer) => {
    const { directory, path } = resolveConsumerChain(repoRoot, consumer);
    assert.deepEqual(path, consumer.snykPath, "diff consumer path changed since its review");
    directories.add(directory);
    return {
      id: diffFinding.id,
      module: diffFinding.packageName,
      version: diffFinding.version,
      target: join(consumer.workspace, "package.json"),
      paths: [consumer.snykPath],
      reason: diffFinding.reason,
    };
  });
  const patchedCopy = `diff@9.0.0_patch_hash=${PATCH_SHA256}`;
  directories.add(realpathSync(join(store, patchedCopy, "node_modules/diff")));
  for (const directory of directories) {
    for (const [file, expected] of Object.entries(APPLY_SHA256)) {
      assert.equal(digest(join(directory, file)), expected, `Installed diff ${file} differs from patch`);
    }
    const packageJson = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    assert.equal(packageJson.version, diffFinding.version);
    assert.deepEqual(packageJson.exports?.["."], ROOT_EXPORT, "diff export map reaches an unverified build");
    const diff = createRequire(join(directory, "package.json"))("./libcjs/index.js");
    assertSynchronousApply(diff);
  }
  return {
    patchSha256: PATCH_SHA256,
    applySha256: APPLY_SHA256,
    verifiedCopies: [...directories],
    allowedFindings,
    inactiveStoreCopies: readdirSync(store).filter((name) => name.startsWith("diff@") && name !== patchedCopy),
  };
}

/** Apply thousands of single-file patches whose callbacks all complete synchronously.
 * @param {{ structuredPatch: Function, applyPatches: Function }} diff
 */
export function assertSynchronousApply(diff) {
  const patches = Array.from({ length: SYNCHRONOUS_FILES }, (_, i) =>
    diff.structuredPatch(`file${i}.txt`, `file${i}.txt`, "before\n", "after\n"),
  );
  let written = 0;
  let completions = 0;
  let failure;
  diff.applyPatches(patches, {
    loadFile: (_index, callback) => callback(undefined, "before\n"),
    patched: (_index, content, callback) => {
      if (content === "after\n") written++;
      callback();
    },
    complete: (error) => {
      completions++;
      failure = error;
    },
  });
  assert.equal(failure, undefined, "applyPatches failed on synchronous callbacks");
  assert.equal(written, SYNCHRONOUS_FILES, "applyPatches skipped synchronous files");
  assert.equal(completions, 1, "applyPatches did not complete exactly once");
}

function verifyLockedPatch(lock) {
  assert(
    lock.includes(`  diff@9.0.0:\n    hash: ${PATCH_SHA256}\n    path: ${PATCH_PATH}\n`),
    "Missing locked diff patch",
  );
  const patchedVersion = `9.0.0(patch_hash=${PATCH_SHA256})`;
  const references = [...lock.matchAll(/^\s+diff: (.+)$/gm)].map((match) => match[1]);
  assert(
    references.length > 0 && references.every((version) => version === patchedVersion),
    "Unpatched lock reference",
  );
  const snapshots = lock.split("\nsnapshots:\n")[1] ?? "";
  assert.deepEqual(
    // diff has no dependencies, so its snapshot entry is written as `diff@<version>: {}`.
    [...snapshots.matchAll(/^ {2}diff@(.+?):(?: \{\})?$/gm)].map((match) => match[1]),
    [patchedVersion],
  );
}
