// LEGACY: the old `version` report over the schema-1 manifest. `meet-assistant version` is src/cli/commands/version.ts
// now; this stays only because src/cli/deps.ts (versionSources) still imports its types. Delete it with that seam.

import type { InstallMode } from "./manifest";
import type { ProcResult } from "../summarize/claude";

/** A git runner in the code root (the caller pins cwd and the binary). */
export type Git = (args: string[]) => Promise<ProcResult>;

export interface VersionInfo {
  mode: "managed" | "dev";
  version: string;
  commit: string;
  channel: string;
  install_root: string;
  bun_version: string;
  schema_version: number;
  config_path: string | null;
  scheduler: string;
  package_version: string;
  package_mismatch: boolean;
  manifest_error: string | null;
}

export interface VersionDeps {
  mode: InstallMode;
  git: Git;
  projectRoot: string;
  bunVersion: string;
  packageVersion: string;
  schemaVersion: number;
  configPath: string | null;
  manifestError?: string | null;
}


export async function buildVersionInfo(deps: VersionDeps): Promise<VersionInfo> {
  const common = {
    bun_version: deps.bunVersion,
    schema_version: deps.schemaVersion,
    config_path: deps.configPath,
    package_version: deps.packageVersion,
    manifest_error: deps.manifestError ?? null,
  };
  if (deps.mode.mode === "managed") {
    const manifest = deps.mode.manifest;
    return {
      ...common,
      mode: "managed",
      version: manifest.version,
      commit: manifest.commit,
      channel: manifest.channel,
      install_root: manifest.install_root,
      scheduler: manifest.scheduler?.kind ?? "none",
      // The "tag == package.json" invariant applies only to a release installation:
      // on the main channel the version is main@<sha>, while `update --to <ref>` stores the raw ref.
      package_mismatch: /^v\d/.test(manifest.version)
        && manifest.version !== `v${deps.packageVersion}`,
    };
  }
  const describedResult = await deps.git(["describe", "--tags", "--always", "--dirty"]);
  const described = describedResult.code === 0
    ? describedResult.stdout.split("\n").map((line) => line.trim()).find((line) => line !== "") ?? null
    : null;
  const headResult = await deps.git(["rev-parse", "HEAD"]);
  const head = headResult.code === 0
    ? headResult.stdout.split("\n").map((line) => line.trim()).find((line) => line !== "") ?? null
    : null;
  return {
    ...common,
    mode: "dev",
    version: described ?? "unknown",
    commit: head ?? "unknown",
    channel: "dev",
    install_root: deps.projectRoot,
    scheduler: "unknown",
    package_mismatch: false,
  };
}

export function formatVersion(info: VersionInfo): string {
  const rows: [string, string][] = [
    ["version", info.version],
    ["mode", info.mode],
    ["commit", info.commit],
    ["channel", info.channel],
    ["root", info.install_root],
    ["bun", info.bun_version],
    ["schema", String(info.schema_version)],
    ["config", info.config_path ?? "(defaults)"],
    ["scheduler", info.scheduler],
  ];
  let text = rows.map(([key, value]) => `${key.padEnd(9)} ${value}`).join("\n");
  if (info.package_mismatch) {
    text += `\nwarn      installed tag ${info.version} but package.json says ${info.package_version}`;
  }
  if (info.manifest_error !== null) {
    text += `\nwarn      install manifest unreadable: ${info.manifest_error}`;
  }
  return text;
}
