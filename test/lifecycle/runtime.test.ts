import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bunTarget, confinedChromium, probeHost, protectedMacPath, visibleExtensionDir } from "../../src/platform/detect";
import type { Run } from "../../src/platform/process";
import { runProcess } from "../../src/platform/process";
import {
  bunOverride, ensureRuntimeBun, expectedSha256, installPinnedBun, isPrivateTarget, linkRuntimeBun, privateBunTarget,
  privateTargetVersion, runtimeLinkTarget, unusedPrivateBuns,
} from "../../src/install/runtime";
import { scratchDir } from "./fixtures";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("the Bun build follows the official installer's choices", () => {
  const host = { os: "darwin", arch: "arm64", rosetta: false, avx2: null, musl: false };
  expect(bunTarget(host)).toBe("darwin-aarch64");
  expect(bunTarget({ ...host, arch: "x64", rosetta: true })).toBe("darwin-aarch64");
  expect(bunTarget({ ...host, arch: "x64", avx2: true })).toBe("darwin-x64");
  expect(bunTarget({ ...host, arch: "x64", avx2: false })).toBe("darwin-x64-baseline");
  expect(bunTarget({ ...host, os: "linux", arch: "x64", avx2: true })).toBe("linux-x64");
  expect(bunTarget({ ...host, os: "linux", arch: "x64", avx2: false })).toBe("linux-x64-baseline");
  expect(bunTarget({ ...host, os: "linux", arch: "x64", avx2: true, musl: true })).toBe("linux-x64-musl");
  expect(bunTarget({ ...host, os: "linux", arch: "x64", avx2: false, musl: true })).toBe("linux-x64-musl-baseline");
  expect(bunTarget({ ...host, os: "linux", arch: "arm64" })).toBe("linux-aarch64");
  expect(bunTarget({ ...host, os: "linux", arch: "arm64", musl: true })).toBe("linux-aarch64-musl");
  expect(() => bunTarget({ ...host, os: "win32" })).toThrow("macOS and Linux");
});

test("host probing reads Rosetta, AVX2 and musl through its seams", async () => {
  const answers: Record<string, string> = { "sysctl.proc_translated": "1", "machdep.cpu.leaf7_features": "RDWRFSGS AVX2 BMI2" };
  const run: Run = async (cmd) => {
    if (cmd[0] === "sysctl") return { code: 0, stdout: `${answers[cmd[2]!] ?? ""}\n`, stderr: "" };
    if (cmd[0] === "ldd") return { code: 1, stdout: "", stderr: "musl libc (x86_64)\nVersion 1.2.4" };
    return { code: 127, stdout: "", stderr: "" };
  };
  expect(await probeHost({ platform: "darwin", arch: "x64", run, readFile: () => null, exists: () => false })).toMatchObject({ rosetta: true });
  answers["sysctl.proc_translated"] = "0";
  expect(await probeHost({ platform: "darwin", arch: "x64", run, readFile: () => null, exists: () => false })).toMatchObject({ rosetta: false, avx2: true });
  const linux = await probeHost({ platform: "linux", arch: "x64", run, readFile: () => "flags : fpu sse2", exists: () => false });
  expect(linux).toMatchObject({ avx2: false, musl: true });
  expect(await probeHost({ platform: "linux", arch: "x64", run, readFile: () => "flags : avx2", exists: (p) => p === "/etc/alpine-release" })).toMatchObject({ avx2: true, musl: true });
});

test("a snap or Flatpak Chromium moves the extension to a visible directory; macOS protected folders are refused", async () => {
  const none: Run = async () => ({ code: 0, stdout: "org.gnome.Calculator\n", stderr: "" });
  expect(await confinedChromium({ run: none, exists: () => false })).toBeNull();
  expect(await confinedChromium({ run: none, exists: (p) => p === "/snap/bin/chromium" })).toContain("snap");
  const flatpak: Run = async () => ({ code: 0, stdout: "org.chromium.Chromium\n", stderr: "" });
  expect(await confinedChromium({ run: flatpak, exists: () => false })).toBe("Flatpak (org.chromium.Chromium)");
  expect(visibleExtensionDir("/home/u")).toBe("/home/u/meet-assistant-extension");
  expect(protectedMacPath("/Users/u/Documents/ma", "/Users/u")).toContain("macOS protects");
  expect(protectedMacPath("/Users/u/Library/Mobile Documents/com~apple~CloudDocs/x", "/Users/u")).toContain("macOS protects");
  expect(protectedMacPath("/Users/u/.local/share/meet-assistant", "/Users/u")).toBeNull();
  expect(protectedMacPath("/Users/u/DocumentsArchive", "/Users/u")).toBeNull();
});

const FAKE_BUN = (version: string) => `#!/bin/sh\necho ${version}\n`;

function fakeRelease(version: string, target: string, tamper = false) {
  const zip = new TextEncoder().encode(`zip of bun ${version} for ${target}`);
  const sha = createHash("sha256").update(tamper ? new Uint8Array([1]) : zip).digest("hex");
  const shasums = `${"0".repeat(64)}  bun-windows-x64.zip\n${sha}  bun-${target}.zip\n`;
  const requested: string[] = [];
  const fetchFn = (async (url: string | URL | Request) => {
    const href = String(url);
    requested.push(href);
    if (href.endsWith(`/bun-v${version}/bun-${target}.zip`)) return new Response(zip);
    if (href.endsWith(`/bun-v${version}/SHASUMS256.txt`)) return new Response(shasums);
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const extract = async (_zip: string, dir: string) => {
    mkdirSync(join(dir, `bun-${target}`), { recursive: true });
    writeFileSync(join(dir, `bun-${target}`, "bun"), FAKE_BUN(version));
    chmodSync(join(dir, `bun-${target}`, "bun"), 0o755);
  };
  return { fetchFn, extract, requested };
}

test("the pinned Bun is downloaded, checksum-verified, unpacked without the install script, and run once", async () => {
  const runtimeDir = join(scratchDir("ma-runtime-", dirs), "runtime");
  const release = fakeRelease("1.3.14", "darwin-aarch64");
  const bun = await installPinnedBun({ runtimeDir, fetch: release.fetchFn, run: runProcess, extract: release.extract, releases: "https://mirror.invalid" }, "1.3.14", "darwin-aarch64");
  expect(bun).toBe(join(runtimeDir, "bun-1.3.14", "bin", "bun"));
  expect(release.requested.sort()).toEqual([
    "https://mirror.invalid/bun-v1.3.14/SHASUMS256.txt",
    "https://mirror.invalid/bun-v1.3.14/bun-darwin-aarch64.zip",
  ]);
  expect(readdirSync(runtimeDir)).toEqual(["bun-1.3.14"]);
  expect(readdirSync(join(runtimeDir, "bun-1.3.14"))).toEqual(["bin"]);
  // Installed: the next call downloads nothing.
  const again = fakeRelease("1.3.14", "darwin-aarch64");
  expect(await installPinnedBun({ runtimeDir, fetch: again.fetchFn, run: runProcess, extract: again.extract }, "1.3.14", "darwin-aarch64")).toBe(bun);
  expect(again.requested).toEqual([]);
});

test("a checksum mismatch or a binary that reports another version installs nothing", async () => {
  const runtimeDir = join(scratchDir("ma-runtime-", dirs), "runtime");
  const tampered = fakeRelease("1.3.14", "linux-x64", true);
  await expect(installPinnedBun({ runtimeDir, fetch: tampered.fetchFn, run: runProcess, extract: tampered.extract }, "1.3.14", "linux-x64")).rejects.toThrow("checksum mismatch");
  expect(existsSync(join(runtimeDir, "bun-1.3.14"))).toBe(false);
  expect(existsSync(join(runtimeDir, "bun-1.3.14.partial"))).toBe(false);

  const wrong = fakeRelease("1.3.14", "linux-x64");
  const extractOther = async (zip: string, dir: string) => {
    await wrong.extract(zip, dir);
    writeFileSync(join(dir, "bun-linux-x64", "bun"), FAKE_BUN("1.0.0"));
  };
  await expect(installPinnedBun({ runtimeDir, fetch: wrong.fetchFn, run: runProcess, extract: extractOther }, "1.3.14", "linux-x64")).rejects.toThrow("is not 1.3.14");
  expect(existsSync(join(runtimeDir, "bun-1.3.14"))).toBe(false);
  expect(expectedSha256("abc  other.zip\n", "bun-linux-x64.zip")).toBeNull();
});

test("runtime/bun: a private pinned Bun as a relative link, or MEET_ASSISTANT_BUN as given", async () => {
  const runtimeDir = join(scratchDir("ma-runtime-", dirs), "runtime");
  const release = fakeRelease("1.3.14", "linux-x64");
  const pinned = await ensureRuntimeBun({ runtimeDir, fetch: release.fetchFn, run: runProcess, extract: release.extract, version: "1.3.14", target: async () => "linux-x64", override: null, link: true });
  expect(pinned).toEqual({ bun: join(runtimeDir, privateBunTarget("1.3.14")), linkTarget: "bun-1.3.14/bin/bun", changed: true });
  expect(readlinkSync(join(runtimeDir, "bun"))).toBe("bun-1.3.14/bin/bun");
  expect(isPrivateTarget("bun-1.3.14/bin/bun")).toBe(true);
  expect(privateTargetVersion(runtimeLinkTarget(runtimeDir))).toBe("1.3.14");

  const nix = await ensureRuntimeBun({ runtimeDir, fetch: release.fetchFn, run: runProcess, version: "1.3.14", target: async () => { throw new Error("never probed"); }, override: "/home/u/.nix-profile/bin/bun", link: true });
  expect(nix).toEqual({ bun: "/home/u/.nix-profile/bin/bun", linkTarget: "/home/u/.nix-profile/bin/bun", changed: true });
  expect(readlinkSync(join(runtimeDir, "bun"))).toBe("/home/u/.nix-profile/bin/bun");
  expect(isPrivateTarget("/home/u/.nix-profile/bin/bun")).toBe(false);
  expect(linkRuntimeBun(runtimeDir, "/home/u/.nix-profile/bin/bun")).toBe(false);

  expect(bunOverride({ MEET_ASSISTANT_BUN: "/nix/profile/bin/bun" })).toBe("/nix/profile/bin/bun");
  expect(bunOverride({})).toBeNull();
  expect(() => bunOverride({ MEET_ASSISTANT_BUN: "bun" })).toThrow("absolute");
});

test("unused private Buns: not pinned by a kept release and not linked", () => {
  const runtimeDir = join(scratchDir("ma-runtime-", dirs), "runtime");
  for (const v of ["1.3.10", "1.3.14", "1.3.15"]) mkdirSync(join(runtimeDir, `bun-${v}`, "bin"), { recursive: true });
  mkdirSync(join(runtimeDir, "bun-1.3.16.partial"), { recursive: true });
  linkRuntimeBun(runtimeDir, "bun-1.3.15/bin/bun");
  expect(unusedPrivateBuns(runtimeDir, ["1.3.14"])).toEqual([join(runtimeDir, "bun-1.3.10")]);
});
