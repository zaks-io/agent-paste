import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("keeps shared workflows out of the project skill directories", () => {
  const root = new URL("../", import.meta.url);
  const paths = execFileSync(
    "git",
    ["ls-files", "-z", "--", "skills", "agent/skills", ".agents/skills", ".claude/skills"],
    {
      cwd: root,
      encoding: "utf8",
    },
  ).split("\0");

  expect(paths.filter((path) => /(^|\/)skills\/ziw-/.test(path))).toEqual([]);
  const local = "skills/agent-paste-neon-postgres/SKILL.md";
  expect(readFileSync(new URL(`.agents/${local}`, root))).toEqual(readFileSync(new URL(`.claude/${local}`, root)));
});
