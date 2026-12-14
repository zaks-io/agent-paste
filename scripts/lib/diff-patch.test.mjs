import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  assertSynchronousApply,
  diffConsumers,
  diffFinding,
  resolveDiffConsumer,
  verifyDiffPatch,
} from "./diff-patch.mjs";
import { evaluateSnykPolicy } from "./snyk-vulnerability-policy.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const UNPATCHED_LOOP = `    function processIndex() {
        const index = spDiff[currentIndex++];
        if (!index) {
            return options.complete();
        }
        options.loadFile(index, function (err, data) {
            if (err) {
                return options.complete(err);
            }
            const updatedContent = applyPatch(data, index, options);
            options.patched(index, updatedContent, function (err) {
                if (err) {
                    return options.complete(err);
                }
                processIndex();
            });
        });
    }
    processIndex();
`;

async function builds(directory) {
  return [
    ["ESM", await import(pathToFileURL(join(directory, "libesm/index.js")).href)],
    ["CJS", createRequire(join(directory, "package.json"))("./libcjs/index.js")],
  ];
}

function revertApplyLoop(directory) {
  for (const file of ["libesm/patch/apply.js", "libcjs/patch/apply.js"]) {
    const path = join(directory, file);
    const source = readFileSync(path, "utf8");
    const start = source.indexOf("    // Backport of jsdiff #740");
    const end = source.indexOf("\n    process();\n", start) + "\n    process();\n".length;
    expect(start).toBeGreaterThan(0);
    writeFileSync(path, `${source.slice(0, start)}${UNPATCHED_LOOP}${source.slice(end)}`);
  }
}

function installedFixture() {
  const fixture = mkdtempSync(join(tmpdir(), "diff-verification-"));
  for (const file of ["patches", "package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml"]) {
    cpSync(join(root, file), join(fixture, file), { recursive: true });
  }
  const store = join(fixture, "node_modules/.pnpm");
  mkdirSync(store, { recursive: true });
  cpSync(join(root, "node_modules/.pnpm/lock.yaml"), join(store, "lock.yaml"));
  const patched = verifyDiffPatch(root).verifiedCopies[0];
  const copied = join(store, patched.split("/node_modules/.pnpm/")[1]);
  mkdirSync(join(copied, ".."), { recursive: true });
  symlinkSync(patched, copied);
  for (const { workspace, chain } of diffConsumers) {
    mkdirSync(join(fixture, workspace), { recursive: true });
    cpSync(join(root, workspace, "package.json"), join(fixture, workspace, "package.json"));
    for (const name of chain.slice(0, -1)) {
      const directory = join(fixture, "node_modules", name);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "package.json"), JSON.stringify({ name }));
    }
  }
  return { fixture, patched };
}

describe("installed diff applyPatches mitigation", () => {
  it("verifies the registered patch, locked references, installed builds, and every consumer", () => {
    const verification = verifyDiffPatch(root);
    expect(verification.verifiedCopies).toHaveLength(1);
    expect(verification.verifiedCopies[0]).toContain(`diff@9.0.0_patch_hash=${verification.patchSha256}`);
  });

  it.each(diffConsumers)("applies patches through both builds of $workspace/$chain", async (consumer) => {
    for (const [build, diff] of await builds(resolveDiffConsumer(root, consumer))) {
      expect(() => assertSynchronousApply(diff), build).not.toThrow();
      const written = {};
      const error = await new Promise((complete) =>
        diff.applyPatches(diff.createTwoFilesPatch("a.txt", "a.txt", "one\ntwo\n", "one\n2\n"), {
          loadFile: (_index, callback) => setImmediate(() => callback(undefined, "one\ntwo\n")),
          patched: (index, content, callback) => {
            written[index.newFileName] = content;
            setImmediate(callback);
          },
          complete,
        }),
      );
      expect(error, build).toBeUndefined();
      expect(written, build).toEqual({ "a.txt": "one\n2\n" });

      let loads = 0;
      const failures = [];
      diff.applyPatches(
        Array.from({ length: 5 }, () => diff.structuredPatch("b", "b", "x\n", "y\n")),
        {
          loadFile: (_index, callback) => callback(++loads === 2 ? new Error("unreadable") : undefined, "x\n"),
          patched: (_index, _content, callback) => callback(),
          complete: (failure) => failures.push(failure?.message),
        },
      );
      expect({ loads, failures }, build).toEqual({ loads: 2, failures: ["unreadable"] });
      expect(diff.diffWords("old value", "new value").map(({ value }) => value)).toEqual(["old", "new", " value"]);
    }
  });

  it("fails closed before any allowance when the patch is missing", () => {
    expect(() => verifyDiffPatch(join(root, "apps/cli"))).toThrow();
    expect(() => resolveDiffConsumer(root, { workspace: "apps/web", chain: ["missing-diff-consumer"] })).toThrow();
  });

  it.each([
    ["patches/diff@9.0.0.patch", () => "changed patch"],
    ["pnpm-workspace.yaml", (text) => text.replace("diff@9.0.0:", "diff@9.0.1:")],
    ["package.json", (text) => text.replace('"diff@9.0.0":', '"diff@9.0.1":')],
    ["pnpm-lock.yaml", (text) => text.replace(/hash: 3574\w+/, "hash: changed")],
    ["pnpm-lock.yaml", (text) => `${text}\n      diff: 9.0.0\n`],
  ])("rejects altered mitigation configuration in %s", (path, change) => {
    const fixture = mkdtempSync(join(tmpdir(), "diff-verification-"));
    try {
      for (const file of ["patches", "package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml"]) {
        cpSync(join(root, file), join(fixture, file), { recursive: true });
      }
      const target = join(fixture, path);
      writeFileSync(target, change(readFileSync(target, "utf8")));
      expect(() => verifyDiffPatch(fixture)).toThrow();
    } finally {
      rmSync(fixture, { recursive: true });
    }
  });

  it("ignores an orphan raw store copy while every active consumer resolves the patch", () => {
    const { fixture, patched } = installedFixture();
    try {
      symlinkSync(patched, join(fixture, "node_modules/diff"));
      const orphan = join(fixture, "node_modules/.pnpm/diff@9.0.0/node_modules/diff");
      cpSync(patched, orphan, { recursive: true });
      revertApplyLoop(orphan);
      expect(verifyDiffPatch(fixture).inactiveStoreCopies).toEqual(["diff@9.0.0"]);
    } finally {
      rmSync(fixture, { recursive: true });
    }
  });

  it("fails closed if an active consumer resolves the unpatched recursion", async () => {
    const { fixture, patched } = installedFixture();
    try {
      const active = join(fixture, "node_modules/diff");
      cpSync(patched, active, { recursive: true });
      revertApplyLoop(active);
      for (const [build, diff] of await builds(active)) {
        expect(() => assertSynchronousApply(diff), build).toThrow(RangeError);
      }
      expect(() => verifyDiffPatch(fixture)).toThrow(/Installed diff libesm\/patch\/apply.js differs/);
    } finally {
      rmSync(fixture, { recursive: true });
    }
  });

  it("rejects an export map that would reach the unpatched UMD build", () => {
    const { fixture, patched } = installedFixture();
    try {
      const active = join(fixture, "node_modules/diff");
      cpSync(patched, active, { recursive: true });
      const manifest = join(active, "package.json");
      const json = JSON.parse(readFileSync(manifest, "utf8"));
      json.exports["."] = { browser: "./dist/diff.js", ...json.exports["."] };
      writeFileSync(manifest, JSON.stringify(json));
      expect(() => verifyDiffPatch(fixture)).toThrow(/export map reaches an unverified build/);
    } finally {
      rmSync(fixture, { recursive: true });
    }
  });
});

describe("patched diff Snyk disposition", () => {
  const paths = [
    [
      "@agent-paste/web@0.0.0",
      "@tanstack/react-start@1.170.0",
      "@tanstack/react-start-rsc@0.1.69",
      "@tanstack/router-utils@1.163.0",
      "diff@9.0.0",
    ],
  ];
  const rule = {
    id: diffFinding.id,
    module: "diff",
    version: "9.0.0",
    target: "apps/web/package.json",
    paths,
    reason: diffFinding.reason,
  };
  const evaluate = (change = {}) =>
    evaluateSnykPolicy(
      JSON.stringify([
        {
          ok: false,
          path: "/fixture/web",
          displayTargetFile: "apps/web/package.json",
          vulnerabilities: [
            { id: diffFinding.id, name: "diff", version: "9.0.0", severity: "high", from: paths[0], ...change },
          ],
        },
      ]),
      { repoRoot: "/fixture", expectedTargets: ["apps/web/package.json"], allowedFindings: [rule] },
    );

  it("accepts only the exact advisory, version, target, and verified path", () => {
    expect(evaluate().status).toBe(0);
    for (const change of [
      { id: "SNYK-JS-DIFF-other" },
      { name: "another-package" },
      { version: "8.0.4" },
      { from: [...paths[0].slice(0, -1), "unknown@1.0.0", "diff@9.0.0"] },
      { severity: "critical", id: "SNYK-JS-DIFF-other" },
    ])
      expect(evaluate(change).status).toBe(1);
  });
});
