// What a release directory is: the extracted `dist/` of a tag (docs/design-v2.md §3). `release.json` says which
// version it is, which database schema its code migrates to, which search-index scheme it builds (a different one means
// a paid full re-embed, never applied automatically) and which Bun it is pinned to. `source.json` is written next to it
// by whoever extracted or built it (the tag, the commit, the channel), because a committed `dist/` cannot know the sha
// of the commit that contains it.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseTag } from "./semver";

export const RELEASE_FILE = "release.json";
export const SOURCE_FILE = "source.json";
export const BUNDLE_FILE = "meet-assistant.js";
export const BOOT_FILE = "boot.js";

export interface ReleaseInfo {
  version: string;
  schemaVersion: number;
  indexScheme: string;
  /** The exact Bun version the release runs on. */
  bun: string;
  /** The source commit, for builds made from a checkout (`--channel main`); tagged releases leave it out. */
  commit?: string;
}

export interface SourceInfo {
  channel: "stable" | "main";
  /** The tag (`vX.Y.Z`) or the branch it was built from. */
  ref: string | null;
  commit: string | null;
}

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function isVersion(text: string): boolean {
  return VERSION.test(text);
}

/** Parses release.json; throws with the reason when it is not one. */
export function parseReleaseInfo(text: string): ReleaseInfo {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`release.json is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("release.json is not an object");
  const v = value as Record<string, unknown>;
  if (typeof v.version !== "string" || !isVersion(v.version)) throw new Error("release.json has no valid version");
  if (!Number.isInteger(v.schemaVersion) || (v.schemaVersion as number) < 1) throw new Error("release.json has no valid schemaVersion");
  if (typeof v.indexScheme !== "string" || v.indexScheme === "") throw new Error("release.json has no indexScheme");
  if (typeof v.bun !== "string" || !/^\d+\.\d+\.\d+$/.test(v.bun)) throw new Error("release.json has no exact bun version");
  if (v.commit !== undefined && typeof v.commit !== "string") throw new Error("release.json commit is not a string");
  return {
    version: v.version,
    schemaVersion: v.schemaVersion as number,
    indexScheme: v.indexScheme,
    bun: v.bun,
    ...(typeof v.commit === "string" ? { commit: v.commit } : {}),
  };
}

/** The release.json of a release directory, or null when it is missing or invalid. */
export function readReleaseInfo(dir: string): ReleaseInfo | null {
  try {
    return parseReleaseInfo(readFileSync(join(dir, RELEASE_FILE), "utf8"));
  } catch {
    return null;
  }
}

export function readSourceInfo(dir: string): SourceInfo | null {
  try {
    const value = JSON.parse(readFileSync(join(dir, SOURCE_FILE), "utf8")) as Partial<SourceInfo>;
    return {
      channel: value.channel === "main" ? "main" : "stable",
      ref: typeof value.ref === "string" ? value.ref : null,
      commit: typeof value.commit === "string" ? value.commit : null,
    };
  } catch {
    return null;
  }
}

/** A release directory is complete when its bundle and a valid release.json are there. */
export function isCompleteRelease(dir: string): boolean {
  return existsSync(join(dir, BUNDLE_FILE)) && readReleaseInfo(dir) !== null;
}

/**
 * Orders versions by (major, minor, patch), a pre-release before its release. Returns <0, 0 or >0. A version that
 * does not parse sorts before every one that does.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseTag(`v${a}`);
  const pb = parseTag(`v${b}`);
  if (pa === null || pb === null) return (pa === null ? 0 : 1) - (pb === null ? 0 : 1);
  return pa.major - pb.major
    || pa.minor - pb.minor
    || pa.patch - pb.patch
    || (pa.pre === null ? 1 : 0) - (pb.pre === null ? 1 : 0)
    || (pa.pre ?? "").localeCompare(pb.pre ?? "", "en", { numeric: true });
}

/** The exact Bun version from a package.json `engines.bun` (`>=1.3.14` pins 1.3.14). */
export function pinnedBunVersion(engines: string | undefined): string {
  const match = /(\d+\.\d+\.\d+)/.exec(engines ?? "");
  if (match === null) throw new Error(`package.json engines.bun "${engines ?? ""}" names no version`);
  return match[1]!;
}
