import { test, expect } from "bun:test";
import { readFileSync, lstatSync, readlinkSync } from "node:fs";
import { isAbsolute } from "node:path";

const claudeUrl = new URL("../CLAUDE.md", import.meta.url);
const agentsUrl = new URL("../AGENTS.md", import.meta.url);

/**
 * `AGENTS.md` is a symlink to `CLAUDE.md`: some agents read the first name, some the
 * second, and both must receive the same text. What is asserted is CONTENT EQUALITY,
 * not the symlink itself: in a checkout without symlink support git materializes it as
 * a file, and such a checkout must not fail the suite for environmental reasons. The
 * real defect caught here is a divergence of the two texts, i.e. somebody edited one
 * name and not the other.
 */
test("AGENTS.md serves the same text as CLAUDE.md", () => {
  expect(readFileSync(agentsUrl).toString()).toBe(readFileSync(claudeUrl).toString());
});

test("when AGENTS.md is a symlink, its target is relative", () => {
  const stat = lstatSync(agentsUrl);
  if (!stat.isSymbolicLink()) {
    console.log("Skipping symlink-target assertion: checkout materialized AGENTS.md as a file.");
    return;
  }
  const target = readlinkSync(agentsUrl);
  expect(isAbsolute(target)).toBe(false);
  expect(target).toBe("CLAUDE.md");
});
