// install.json: the facts pinned at install (docs/design-v2.md §2) that every later step must agree on: where the
// data and the config live, the port and extension directory the extension was built for, which service manager runs
// the daemon, and which version is active. Schema 2; schema 1 was the old meet-assistant checkout manifest
// (src/install/manifest.ts), which an install over it keeps as `install.json.legacy`.

import { renameSync } from "node:fs";
import { isAbsolute } from "node:path";
import { readJsonFile, writeJsonAtomic } from "./fsutil";

export const INSTALL_SCHEMA = 2;

export type ServiceKind = "launchd" | "systemd" | "none";
export type Channel = "stable" | "main";

export interface InstallRecord {
  schema: 2;
  product: "meet-assistant";
  dataRoot: string;
  configDir: string;
  /** The active version (what `current` points to once confirmed). */
  version: string;
  previousVersion: string | null;
  channel: Channel;
  /** The release repository's origin (credentials removed). */
  source: string | null;
  port: number;
  extensionDir: string;
  serviceKind: ServiceKind;
  shimPath: string;
  /** MEET_ASSISTANT_BUN at install: runtime/bun points there instead of a private Bun. */
  bunOverride: string | null;
  installedAt: string;
  updatedAt: string;
}

export type ReadRecord =
  | { kind: "none" }
  | { kind: "ok"; record: InstallRecord }
  | { kind: "legacy"; schema: number }
  | { kind: "invalid"; error: string };

export function parseInstallRecord(value: unknown): InstallRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("install.json is not an object");
  const v = value as Record<string, unknown>;
  if (v.schema !== INSTALL_SCHEMA) throw new Error(`install.json schema ${String(v.schema)} is not ${INSTALL_SCHEMA}`);
  const str = (key: string, nullable = false): string | null => {
    const field = v[key];
    if (nullable && (field === null || field === undefined)) return null;
    if (typeof field !== "string" || field === "") throw new Error(`install.json has no ${key}`);
    return field;
  };
  const path = (key: string): string => {
    const field = str(key)!;
    if (!isAbsolute(field)) throw new Error(`install.json ${key} is not absolute`);
    return field;
  };
  if (!Number.isInteger(v.port) || (v.port as number) < 1 || (v.port as number) > 65535) throw new Error("install.json has no valid port");
  const serviceKind = v.serviceKind;
  if (serviceKind !== "launchd" && serviceKind !== "systemd" && serviceKind !== "none") throw new Error("install.json serviceKind is not launchd, systemd or none");
  return {
    schema: INSTALL_SCHEMA,
    product: "meet-assistant",
    dataRoot: path("dataRoot"),
    configDir: path("configDir"),
    version: str("version")!,
    previousVersion: str("previousVersion", true),
    channel: v.channel === "main" ? "main" : "stable",
    source: str("source", true),
    port: v.port as number,
    extensionDir: path("extensionDir"),
    serviceKind,
    shimPath: path("shimPath"),
    bunOverride: str("bunOverride", true),
    installedAt: str("installedAt")!,
    updatedAt: str("updatedAt")!,
  };
}

export function readInstallRecord(path: string): ReadRecord {
  const value = readJsonFile<unknown>(path);
  if (value === null) {
    return Bun.file(path).size > 0 ? { kind: "invalid", error: `${path} is not valid JSON` } : { kind: "none" };
  }
  const schema = (value as { schema?: unknown }).schema;
  if (typeof schema === "number" && schema < INSTALL_SCHEMA) return { kind: "legacy", schema };
  try {
    return { kind: "ok", record: parseInstallRecord(value) };
  } catch (error) {
    return { kind: "invalid", error: error instanceof Error ? error.message : String(error) };
  }
}

/** The record, or null for anything else (missing, legacy, invalid). */
export function installRecordOrNull(path: string): InstallRecord | null {
  const read = readInstallRecord(path);
  return read.kind === "ok" ? read.record : null;
}

export function writeInstallRecord(path: string, record: InstallRecord): void {
  writeJsonAtomic(path, record, 0o600);
}

/**
 * The port the daemon listens on, as every command asks it: the configuration's, which a daemon (re)started now binds
 * (`config set port N` + restart moves it before install.json follows), else install.json's while the configuration
 * cannot be read (its port would be the default, not the one the extension was built for).
 */
export function servicePort(config: { port: number; error: string | null }, install: Pick<InstallRecord, "port"> | null): number {
  return config.error === null || install === null ? config.port : install.port;
}

/** Merges `patch` into the record on disk (when there is one) and writes it back. */
export function updateInstallRecord(path: string, patch: Partial<InstallRecord>): InstallRecord | null {
  const current = installRecordOrNull(path);
  if (current === null) return null;
  const next = { ...current, ...patch };
  writeInstallRecord(path, next);
  return next;
}

/** Moves an old-format install.json aside (the old checkout install's manifest), so the new one can be written. */
export function setAsideLegacyRecord(path: string): string {
  const aside = `${path}.legacy`;
  renameSync(path, aside);
  return aside;
}
