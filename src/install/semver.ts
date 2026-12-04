export interface ParsedTag {
  tag: string;
  major: number;
  minor: number;
  patch: number;
  pre: string | null;
}

const TAG_RE = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export function parseTag(tag: string): ParsedTag | null {
  const match = TAG_RE.exec(tag.trim());
  if (match === null) return null;
  return {
    tag: tag.trim(),
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ?? null,
  };
}

/**
 * Sort numerically by (major, minor, patch): v1.10.0 is newer than v1.9.0, while
 * lexicographic comparison would give the opposite result. Pre-releases are excluded unless
 * explicitly requested and always sort before the corresponding release.
 */
export function pickLatestTag(tags: string[], opts: { pre?: boolean } = {}): string | null {
  const parsed = tags
    .map(parseTag)
    .filter((tag): tag is ParsedTag => tag !== null)
    .filter((tag) => opts.pre === true || tag.pre === null);
  if (parsed.length === 0) return null;
  parsed.sort((a, b) =>
    a.major - b.major
    || a.minor - b.minor
    || a.patch - b.patch
    || (a.pre === null ? 1 : 0) - (b.pre === null ? 1 : 0)
    || (a.pre ?? "").localeCompare(b.pre ?? "", "en", { numeric: true }));
  return parsed[parsed.length - 1]!.tag;
}

const TAG_REF_PREFIX = "refs/tags/";

/** `git ls-remote --tags --refs origin` prints `<sha>\trefs/tags/<tag>` lines. */
export function parseLsRemoteTags(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((line) => {
      const at = line.indexOf(TAG_REF_PREFIX);
      return at === -1 ? "" : line.slice(at + TAG_REF_PREFIX.length).trim();
    })
    .filter((tag) => tag !== "");
}

export function parseTagList(stdout: string): string[] {
  return stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "");
}
