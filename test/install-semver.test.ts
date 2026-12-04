import { test, expect } from "bun:test";
import { parseTag, pickLatestTag, parseLsRemoteTags, parseTagList } from "../src/install/semver";

test("parseTag accepts vX.Y.Z and rejects anything else", () => {
  expect(parseTag("v1.2.3")).toEqual({ tag: "v1.2.3", major: 1, minor: 2, patch: 3, pre: null });
  expect(parseTag("v1.2.3-rc.1")?.pre).toBe("rc.1");
  expect(parseTag("nightly")).toBeNull();
  expect(parseTag("1.2.3")).toBeNull();
});

test("pickLatestTag orders numerically, not lexicographically", () => {
  expect(pickLatestTag(["v1.9.0", "v1.10.0", "v1.8.7"])).toBe("v1.10.0");
});

test("pickLatestTag orders pre-release identifiers numerically", () => {
  expect(pickLatestTag(["v1.0.0-rc.2", "v1.0.0-rc.10"], { pre: true })).toBe("v1.0.0-rc.10");
});


test("pickLatestTag drops junk tags and pre-releases by default", () => {
  expect(pickLatestTag(["v1.0.0", "nightly", "release-2", "v1.1.0-rc.1"])).toBe("v1.0.0");
  expect(pickLatestTag(["v1.0.0", "v1.1.0-rc.1"], { pre: true })).toBe("v1.1.0-rc.1");
});

test("a release outranks its own pre-release", () => {
  expect(pickLatestTag(["v2.0.0-rc.2", "v2.0.0"], { pre: true })).toBe("v2.0.0");
});

test("pickLatestTag returns null when nothing qualifies", () => {
  expect(pickLatestTag([])).toBeNull();
  expect(pickLatestTag(["main", "v"])).toBeNull();
});

test("parseLsRemoteTags reads the sha/ref columns git prints", () => {
  expect(parseLsRemoteTags("abc\trefs/tags/v0.1.0\ndef\trefs/tags/v0.2.0\n"))
    .toEqual(["v0.1.0", "v0.2.0"]);
  expect(parseLsRemoteTags("")).toEqual([]);
});

test("parseLsRemoteTags strips CRLF from tags", () => {
  const tags = parseLsRemoteTags("abc\trefs/tags/v0.1.0\r\ndef\trefs/tags/v0.2.0\r\n");
  expect(tags).toEqual(["v0.1.0", "v0.2.0"]);
  expect(pickLatestTag(tags)).toBe("v0.2.0");
});

test("parseTagList reads plain `git tag --list` output", () => {
  expect(parseTagList("v0.1.0\nv0.2.0\n\n")).toEqual(["v0.1.0", "v0.2.0"]);
});
