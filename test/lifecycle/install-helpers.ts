// A home to install into (tmp HOME, a release directory with the real extension template, a clone with an annotated
// tag, a fake Bun) and a runner that fakes the login shell, the AI CLIs and the service managers: installs run offline.

import { chmodSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "../../src/cli/args";
import { INSTALL_BOOLEAN_FLAGS, makeInstallCommand } from "../../src/cli/commands/install";
import type { LifecycleSeams } from "../../src/install/seams";
import { resolvePaths } from "../../src/paths";
import { buildTemplate } from "../../scripts/build-extension";
import { REPO_ROOT } from "../helpers";
import { cliDeps, seams, spyRun } from "./cli-helpers";
import { scratchDir, Upstream, writeRelease } from "./fixtures";

let templateCache: string | null = null;

export async function releaseDir(root: string, version: string): Promise<string> {
  if (templateCache === null || !existsSync(templateCache)) {
    const holder = scratchDir("ma-install-template-", []);
    process.once("exit", () => rmSync(holder, { recursive: true, force: true }));
    templateCache = join(holder, "extension");
    await buildTemplate(templateCache);
  }
  const dir = join(root, "release", version);
  writeRelease(dir, { version });
  rmSync(join(dir, "extension"), { recursive: true, force: true });
  cpSync(templateCache, join(dir, "extension"), { recursive: true });
  cpSync(join(REPO_ROOT, "prompts"), join(dir, "prompts"), { recursive: true });
  cpSync(join(REPO_ROOT, "boot", "boot.js"), join(dir, "boot.js"));
  return dir;
}

export const SHELL_ENV = "__MEET_ASSISTANT_ENV_START__\nPATH=/login/shell/bin:/usr/bin:/bin\nHTTPS_PROXY=http://proxy.corp:3128\nSECRET_TOKEN=never-kept\n\n__MEET_ASSISTANT_ENV_END__\n";

export interface Box {
  home: string;
  env: Record<string, string>;
  release: string;
  upstream: Upstream;
  fakeBun: string;
  paths: ReturnType<typeof resolvePaths>;
}

export async function box(dirs: string[], version = "0.9.1"): Promise<Box> {
  const home = scratchDir("ma-install-", dirs);
  const upstream = new Upstream(home);
  upstream.release({ version }, { taggedAt: new Date(Date.now() - 48 * 3600_000) });
  const fakeBun = join(home, "fake-bun", "bun");
  mkdirSync(join(home, "fake-bun"), { recursive: true });
  writeFileSync(fakeBun, "#!/bin/sh\necho 1.3.14\n");
  chmodSync(fakeBun, 0o755);
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    SHELL: "/bin/zsh",
    MEET_ASSISTANT_BUN: fakeBun,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  return { home, env, release: await releaseDir(home, version), upstream, fakeBun, paths: resolvePaths(env, home) };
}

export type Answer = { code: number; stdout?: string; stderr?: string } | null;

/** The real runner for git and tar; fakes for the login shell, the AI CLIs, flatpak and the service managers. */
export function installRun(extra: (cmd: readonly string[]) => Answer = () => null) {
  return spyRun((cmd) => {
    const fromExtra = extra(cmd);
    if (fromExtra !== null) return fromExtra;
    if (cmd[0] === "/bin/zsh") return { code: 0, stdout: `Welcome!\n${SHELL_ENV}` };
    if (["flatpak", "systemctl", "launchctl", "pbcopy", "wl-copy", "xclip", "xsel", "claude", "codex"].includes(cmd[0]!)) return { code: 127, stderr: "not found" };
    return null;
  });
}

export async function install(b: Box, argv: string[], over: Partial<LifecycleSeams> = {}) {
  const c = cliDeps(b.env, b.home);
  const command = makeInstallCommand(seams({ releaseDir: b.release, version: "0.9.1", run: installRun(), ...over }));
  const code = await command.run(parseArgs(["install", ...argv], [...INSTALL_BOOLEAN_FLAGS]), c.deps);
  return { code, out: c.out.join("\n"), err: c.err.join("\n") };
}

export const UNATTENDED = ["--yes", "--no-service", "--skip-chrome", "--no-mcp", "--source"];
