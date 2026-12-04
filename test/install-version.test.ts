import { test, expect } from "bun:test";
import { buildVersionInfo, formatVersion } from "../src/install/version";
import type { VersionDeps } from "../src/install/version";
import { MANIFEST_SCHEMA } from "../src/install/manifest";
import type { Manifest } from "../src/install/manifest";

const installed: Manifest = {
  schema: MANIFEST_SCHEMA, install_root: "/data/app", channel: "stable",
  version: "v0.2.1", commit: "aaaaaaa1234", db_schema_version: 8,
  bun_path: "/bun/bin/bun", shim_path: "/shim", config_path: "/cfg.json",
  scheduler: { kind: "launchd", label: "io.meet-assistant.sync", unit_paths: ["/p.plist"] },
  installed_at: "2026-08-01T00:00:00.000Z", updated_at: "2026-08-02T00:00:00.000Z",
  previous: null, update_check: null,
};

function deps(over: Partial<VersionDeps> = {}): VersionDeps {
  return {
    mode: { mode: "managed", manifest: installed },
    git: async () => ({ code: 0, stdout: "v0.2.1-3-gea409e6\n", stderr: "" }),
    projectRoot: "/data/app",
    bunVersion: "1.3.14",
    packageVersion: "0.2.1",
    schemaVersion: 8,
    configPath: "/cfg.json",
    ...over,
  };
}

test("managed mode reports the manifest release", async () => {
  const info = await buildVersionInfo(deps());
  expect(info.mode).toBe("managed");
  expect(info.version).toBe("v0.2.1");
  expect(info.commit).toBe("aaaaaaa1234");
  expect(info.channel).toBe("stable");
  expect(info.scheduler).toBe("launchd");
  expect(info.package_mismatch).toBe(false);
  expect(formatVersion(info)).not.toContain("warn");
});

test("a tag that disagrees with package.json is flagged", async () => {
  const info = await buildVersionInfo(deps({ packageVersion: "0.3.0" }));
  expect(info.package_mismatch).toBe(true);
  expect(formatVersion(info)).toContain("package.json says 0.3.0");
});

test("a main-channel revision is not a package mismatch", async () => {
  const info = await buildVersionInfo(deps({
    mode: { mode: "managed", manifest: { ...installed, channel: "main", version: "main@1a2b3c4" } },
  }));
  expect(info.package_mismatch).toBe(false);
  expect(formatVersion(info)).not.toContain("warn");
});

test("dev mode falls back to git describe", async () => {
  const info = await buildVersionInfo(deps({
    mode: { mode: "dev", manifest: null },
    projectRoot: "/home/u/Projects/meet-assistant",
  }));
  expect(info.mode).toBe("dev");
  expect(info.version).toBe("v0.2.1-3-gea409e6");
  expect(info.channel).toBe("dev");
  expect(info.install_root).toBe("/home/u/Projects/meet-assistant");
  expect(info.package_mismatch).toBe(false);
});

test("dev mode survives a repository without tags", async () => {
  const info = await buildVersionInfo(deps({
    mode: { mode: "dev", manifest: null },
    git: async () => ({ code: 128, stdout: "", stderr: "no names found" }),
  }));
  expect(info.version).toBe("unknown");
});

test("dev mode uses the first non-empty Git output line", async () => {
  const info = await buildVersionInfo(deps({
    mode: { mode: "dev", manifest: null },
    git: async () => ({ code: 0, stdout: "\r\nv0.2.1-3-gea409e6\r\nignored\n", stderr: "" }),
  }));
  expect(info.version).toBe("v0.2.1-3-gea409e6");
});

test("formatVersion prints the operational fields a bug report needs", async () => {
  const text = formatVersion(await buildVersionInfo(deps()));
  for (const fragment of ["version", "mode", "bun", "schema", "scheduler", "1.3.14", "v0.2.1"]) {
    expect(text).toContain(fragment);
  }
});
