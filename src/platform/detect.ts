// Facts about the machine the installer needs: which official Bun build runs here, whether Chromium is confined
// (snap, Flatpak), and which macOS folders a LaunchAgent cannot use. Probing goes through injected seams; the
// decisions are pure functions.

import { join, normalize } from "node:path";
import type { Run } from "./process";

export interface HostFacts {
  os: string;
  arch: string;
  /** A macOS x64 process translated by Rosetta 2 on Apple silicon. */
  rosetta: boolean;
  /** null when unknown (then the regular build is assumed). */
  avx2: boolean | null;
  musl: boolean;
}

/**
 * The official Bun release asset for these facts (`bun-<target>.zip` on github.com/oven-sh/bun), with the same
 * choices as Bun's own installer: Apple silicon under Rosetta gets the native build, x64 without AVX2 the baseline
 * build, Alpine and other musl systems the musl build.
 */
export function bunTarget(host: HostFacts): string {
  const arm = host.arch === "arm64" || host.arch === "aarch64";
  if (host.os === "darwin") {
    if (arm || host.rosetta) return "darwin-aarch64";
    return host.avx2 === false ? "darwin-x64-baseline" : "darwin-x64";
  }
  if (host.os === "linux") {
    if (arm) return host.musl ? "linux-aarch64-musl" : "linux-aarch64";
    const base = host.musl ? "linux-x64-musl" : "linux-x64";
    return host.avx2 === false ? `${base}-baseline` : base;
  }
  throw new Error(`Meet Assistant runs on macOS and Linux, not ${host.os}`);
}

export interface ProbeDeps {
  platform: string;
  arch: string;
  run: Run;
  readFile: (path: string) => string | null;
  exists: (path: string) => boolean;
}

export async function probeHost(deps: ProbeDeps): Promise<HostFacts> {
  const facts: HostFacts = { os: deps.platform, arch: deps.arch, rosetta: false, avx2: null, musl: false };
  if (deps.platform === "darwin") {
    const translated = await deps.run(["sysctl", "-n", "sysctl.proc_translated"], { timeoutMs: 5_000 });
    facts.rosetta = translated.code === 0 && translated.stdout.trim() === "1";
    if (deps.arch === "x64" && !facts.rosetta) {
      const features = await deps.run(["sysctl", "-n", "machdep.cpu.leaf7_features"], { timeoutMs: 5_000 });
      facts.avx2 = features.code === 0 ? /\bAVX2\b/i.test(features.stdout) : null;
    }
  } else if (deps.platform === "linux") {
    const cpuinfo = deps.readFile("/proc/cpuinfo");
    facts.avx2 = cpuinfo === null ? null : /\bavx2\b/.test(cpuinfo);
    if (deps.exists("/etc/alpine-release")) facts.musl = true;
    else {
      const ldd = await deps.run(["ldd", "--version"], { timeoutMs: 5_000 });
      facts.musl = /musl/i.test(`${ldd.stdout}${ldd.stderr}`);
    }
  }
  return facts;
}

/**
 * Chromium from snap or Flatpak cannot read hidden directories in the home (snap's `home` interface), so the
 * unpacked extension must live in a visible one there.
 */
export async function confinedChromium(deps: Pick<ProbeDeps, "run" | "exists">): Promise<string | null> {
  for (const path of ["/snap/bin/chromium", "/snap/bin/brave", "/snap/bin/opera"]) {
    if (deps.exists(path)) return `snap (${path})`;
  }
  const flatpak = await deps.run(["flatpak", "list", "--app", "--columns=application"], { timeoutMs: 10_000 });
  if (flatpak.code === 0) {
    const app = flatpak.stdout.split("\n").map((line) => line.trim())
      .find((line) => /chrom|brave|edge|vivaldi/i.test(line));
    if (app !== undefined) return `Flatpak (${app})`;
  }
  return null;
}

/** The extension directory for a confined Chromium: visible, in the home. */
export function visibleExtensionDir(home: string): string {
  return join(home, "meet-assistant-extension");
}

/**
 * Why macOS refuses `path` for data a LaunchAgent reads (privacy-protected folders: Desktop, Documents, Downloads,
 * iCloud Drive, cloud storage), or null.
 */
export function protectedMacPath(path: string, home: string): string | null {
  const normal = normalize(path);
  const protectedDirs = [
    ["Desktop"], ["Documents"], ["Downloads"],
    ["Library", "Mobile Documents"], ["Library", "CloudStorage"],
  ].map((parts) => join(home, ...parts));
  const hit = protectedDirs.find((dir) => normal === dir || normal.startsWith(`${dir}/`));
  return hit === undefined
    ? null
    : `${path} is inside ${hit}, which macOS protects: a background service cannot read it reliably. Choose a folder elsewhere.`;
}
