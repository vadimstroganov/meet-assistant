import { expect, test } from "bun:test";
import { releaseNotes } from "../scripts/release-notes";
import { readFileSync } from "node:fs";

const CHANGELOG = `# Changelog

All notable changes to this project are documented in this file.

## [1.1.0] - 2026-08-04

### Added

- The offer.

### Changed

- The docs.

## [1.0.0] - 2026-08-04

First public release.
`;

const PACKAGE = JSON.stringify({ name: "meet-assistant", version: "1.1.0" });

test("releaseNotes returns the section body without its heading", () => {
  const notes = releaseNotes({ changelog: CHANGELOG, packageJson: PACKAGE, tag: "v1.1.0" });

  expect(notes).toBe("### Added\n\n- The offer.\n\n### Changed\n\n- The docs.\n");
  expect(notes).not.toContain("## [1.1.0]");
  expect(notes).not.toContain("1.0.0");
});

test("releaseNotes accepts a bare version as well as a v-prefixed tag", () => {
  expect(releaseNotes({ changelog: CHANGELOG, packageJson: PACKAGE, tag: "1.1.0" }))
    .toBe(releaseNotes({ changelog: CHANGELOG, packageJson: PACKAGE, tag: "v1.1.0" }));
});

// The release must fail before publication: buildVersionInfo would otherwise warn about the
// mismatch on every `meet-assistant version` of the installed release.
test("releaseNotes rejects a tag that disagrees with package.json", () => {
  expect(() => releaseNotes({
    changelog: CHANGELOG,
    packageJson: JSON.stringify({ version: "1.0.0" }),
    tag: "v1.1.0",
  })).toThrow('tag v1.1.0 does not match package.json version 1.0.0');
});

test("releaseNotes rejects a tag without a changelog section", () => {
  expect(() => releaseNotes({
    changelog: CHANGELOG,
    packageJson: JSON.stringify({ version: "2.0.0" }),
    tag: "v2.0.0",
  })).toThrow("CHANGELOG.md has no section for 2.0.0");
});

test("releaseNotes rejects an empty section instead of publishing blank notes", () => {
  expect(() => releaseNotes({
    changelog: "## [1.1.0] - 2026-08-04\n\n## [1.0.0] - 2026-08-01\n\nold\n",
    packageJson: PACKAGE,
    tag: "v1.1.0",
  })).toThrow("CHANGELOG.md section for 1.1.0 is empty");
});

test("releaseNotes rejects a tag that is not a semver release", () => {
  expect(() => releaseNotes({ changelog: CHANGELOG, packageJson: PACKAGE, tag: "nightly" }))
    .toThrow('"nightly" is not a release tag');
});

test("releaseNotes reads the last section in the file", () => {
  const notes = releaseNotes({
    changelog: CHANGELOG,
    packageJson: JSON.stringify({ version: "1.0.0" }),
    tag: "v1.0.0",
  });

  expect(notes).toBe("First public release.\n");
});


/**
 * The release gate in scripts/release-notes.ts only fires when a tag is pushed. This pins the same
 * invariant on every run: a version bump whose CHANGELOG section was never renamed, or entries
 * appended under an already published heading, fails here instead of at release time.
 */
test("the changelog head is either Unreleased or exactly the packaged version", () => {
  const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url)).toString();
  const parsed: unknown = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url)).toString()
  );
  const version = parsed !== null && typeof parsed === "object" && "version" in parsed
    && typeof parsed.version === "string"
    ? parsed.version
    : "";
  expect(version).not.toBe("");

  const head = changelog.split("\n").find((line) => line.startsWith("## ["));

  expect(head).toBeDefined();
  expect(head).toMatch(
    new RegExp(`^## \\[(Unreleased|${version.replace(/\./g, "\\.")})\\]`)
  );
});