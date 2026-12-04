#!/usr/bin/env bun
/**
 * Print the CHANGELOG.md section for a release tag, so release notes cannot drift from the
 * changelog. Publication is gated on this script: an unknown or empty section, or a tag that
 * disagrees with package.json, fails the release instead of shipping wrong notes.
 */

const RELEASE_TAG = /^v?(\d+\.\d+\.\d+)$/;

export function releaseNotes(input: {
  changelog: string;
  packageJson: string;
  tag: string;
}): string {
  const matched = RELEASE_TAG.exec(input.tag.trim());
  if (matched === null) {
    throw new Error(`"${input.tag}" is not a release tag: expected v<major>.<minor>.<patch>`);
  }
  const version = matched[1]!;
  const parsed: unknown = JSON.parse(input.packageJson);
  const packaged = parsed !== null && typeof parsed === "object" && "version" in parsed
    && typeof parsed.version === "string"
    ? parsed.version
    : undefined;
  if (packaged !== version) {
    throw new Error(
      `tag ${input.tag} does not match package.json version ${String(packaged)}`
    );
  }

  const lines = input.changelog.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`## [${version}]`));
  if (start === -1) throw new Error(`CHANGELOG.md has no section for ${version}`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("## ["));
  const body = (end === -1 ? rest : rest.slice(0, end)).join("\n").trim();
  if (body === "") throw new Error(`CHANGELOG.md section for ${version} is empty`);
  return `${body}\n`;
}

if (import.meta.main) {
  const tag = process.argv[2];
  if (tag === undefined) {
    console.error("usage: bun scripts/release-notes.ts <tag>");
    process.exit(2);
  }
  try {
    process.stdout.write(releaseNotes({
      changelog: await Bun.file(new URL("../CHANGELOG.md", import.meta.url)).text(),
      packageJson: await Bun.file(new URL("../package.json", import.meta.url)).text(),
      tag,
    }));
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
