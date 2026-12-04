// LEGACY: the old checkout install's manifest (install.json schema 1). The installer now writes schema 2
// (src/install/record.ts) and sets a schema-1 file aside. Kept only because src/cli/deps.ts (versionSources) still
// imports it; delete it with that seam.

export const MANIFEST_SCHEMA = 1;

export type Channel = "stable" | "main";
export type SchedulerKind = "launchd" | "systemd" | "cron";

export interface SchedulerRecord {
  kind: SchedulerKind;
  /** launchd label; null for systemd and cron. */
  label: string | null;
  /** launchd: one plist; systemd: service + timer; cron: empty. */
  unit_paths: string[];
}

export interface Release {
  version: string;
  commit: string;
}

export interface UpdateCheck {
  checked_at: string;
  latest: string | null;
  error: string | null;
}

export interface Manifest {
  schema: number;
  install_root: string;
  channel: Channel;
  version: string;
  commit: string;
  /** Informational field: CURRENT_SCHEMA_VERSION in code is the source of truth. */
  db_schema_version: number;
  bun_path: string;
  shim_path: string;
  config_path: string | null;
  scheduler: SchedulerRecord | null;
  installed_at: string;
  updated_at: string;
  previous: Release | null;
  update_check: UpdateCheck | null;
}

export class ManifestError extends Error {}

const REQUIRED_STRINGS = [
  "install_root", "version", "commit", "bun_path", "shim_path", "installed_at", "updated_at",
] as const;


export function parseManifest(raw: string): Manifest {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new ManifestError(`install.json is not valid JSON: ${(error as Error).message}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ManifestError("install.json is not an object");
  }
  const candidate = value as Partial<Manifest>;
  if (typeof candidate.schema !== "number") {
    throw new ManifestError("install.json has no numeric schema field");
  }
  // Newer manifest read by older code: continuing silently is unsafe because an update
  // would erase fields it does not understand.
  if (candidate.schema > MANIFEST_SCHEMA) {
    throw new ManifestError(
      `install.json schema ${candidate.schema} is newer than supported ${MANIFEST_SCHEMA} — `
      + "run the update through the installed shim, not this checkout"
    );
  }
  for (const key of REQUIRED_STRINGS) {
    const field = candidate[key];
    if (typeof field !== "string" || field === "") {
      throw new ManifestError(`install.json is missing ${key}`);
    }
  }
  if (candidate.channel !== "stable" && candidate.channel !== "main") {
    throw new ManifestError("install.json channel must be stable or main");
  }
  if (typeof candidate.db_schema_version !== "number") {
    throw new ManifestError("install.json is missing db_schema_version");
  }
  if (candidate.config_path !== undefined && candidate.config_path !== null
    && typeof candidate.config_path !== "string") {
    throw new ManifestError("install.json config_path is malformed");
  }
  if (candidate.scheduler !== undefined && candidate.scheduler !== null) {
    const scheduler = candidate.scheduler;
    if (typeof scheduler !== "object" || scheduler === null || Array.isArray(scheduler)
      || (scheduler.kind !== "launchd" && scheduler.kind !== "systemd" && scheduler.kind !== "cron")
      || (scheduler.label !== null && typeof scheduler.label !== "string")
      || !Array.isArray(scheduler.unit_paths)
      || scheduler.unit_paths.some((path) => typeof path !== "string")) {
      throw new ManifestError("install.json scheduler is malformed");
    }
  }
  if (candidate.previous !== undefined && candidate.previous !== null) {
    const previous = candidate.previous;
    if (typeof previous !== "object" || previous === null || Array.isArray(previous)
      || typeof previous.version !== "string" || typeof previous.commit !== "string") {
      throw new ManifestError("install.json previous is malformed");
    }
  }
  if (candidate.update_check !== undefined && candidate.update_check !== null) {
    const updateCheck = candidate.update_check;
    if (typeof updateCheck !== "object" || updateCheck === null || Array.isArray(updateCheck)
      || typeof updateCheck.checked_at !== "string"
      || (updateCheck.latest !== null && typeof updateCheck.latest !== "string")
      || (updateCheck.error !== null && typeof updateCheck.error !== "string")) {
      throw new ManifestError("install.json update_check is malformed");
    }
  }
  return {
    ...(candidate as Manifest),
    schema: MANIFEST_SCHEMA,
    config_path: candidate.config_path ?? null,
    scheduler: candidate.scheduler ?? null,
    previous: candidate.previous ?? null,
    update_check: candidate.update_check ?? null,
  };
}

export function serializeManifest(manifest: Manifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export type InstallMode =
  | { mode: "managed"; manifest: Manifest }
  | { mode: "dev"; manifest: Manifest | null };

/**
 * A manifest is considered ours only when install_root after realpath matches the process's
 * code root (`appRoot()`). Otherwise a developer's working checkout could run `git checkout` over local
 * changes because of a foreign manifest.
 */
export function resolveMode(
  manifest: Manifest | null,
  projectRoot: string,
  realpath: (path: string) => string
): InstallMode {
  if (manifest === null) return { mode: "dev", manifest: null };
  const resolve = (path: string) => {
    try {
      return realpath(path);
    } catch {
      return path;
    }
  };
  return resolve(manifest.install_root) === resolve(projectRoot)
    ? { mode: "managed", manifest }
    : { mode: "dev", manifest };
}
