// reconcileInstall (docs/design-v2.md §3.5): what every start of a release and every install/repair makes true, by
// the NEW code, so an older version never has to know what a newer one needs:
//
// - the extension directory holds this release's template filled for this machine (secret, port, key choice), with
//   build.json last, so the worker reloads onto it once it sees the running daemon's build id;
// - the shim and the service unit have their expected content (both are version-independent; a changed unit is
//   written but never reloaded from inside the daemon, which would kill it: "restart required" is logged instead);
// - install.json names the running version (and the previous one), except while this start is a pending update's new
//   version: then the updater writes it once the activation is confirmed, so a version boot.js reverts never becomes
//   install.json's `previousVersion` of the old one (which `rollback` would otherwise move forward to).
//
// Idempotent and cheap: files are rewritten only when their content differs, except the extension, whose fill is a
// few small atomic writes.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Paths } from "../paths";
import { renderShim, renderUnit, unitPath, type ServiceKind } from "../platform/service";
import { linkSecret } from "../recorder/secret";
import { serviceOrigin } from "../recorder/paths";
import { buildIdFor, fillExtension } from "./extension-fill";
import { errorText, writeFileAtomic } from "./fsutil";
import type { InstallRecord } from "./record";
import { updateInstallRecord } from "./record";
import type { ReleaseInfo } from "./release-info";
import { isPendingActivation, readActivation } from "./update-state";

export interface ReconcileInputs {
  paths: Paths;
  home: string;
  /** The running release's directory (the bundle's own) and its release.json. */
  releaseDir: string;
  release: ReleaseInfo;
  port: number;
  extensionDir: string;
  secret: string | null;
  includeKey: boolean;
  install: InstallRecord | null;
  now: () => Date;
  log: (line: string) => void;
}

export interface ReconcileReport {
  buildId: string | null;
  extension: "filled" | "error";
  extensionError?: string;
  shim: "unchanged" | "written" | "skipped";
  unit: "unchanged" | "written" | "skipped";
  /** The unit file changed: the running service still uses the old definition until a restart from a terminal. */
  restartRequired: boolean;
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** The service unit for this data root, as install writes it (null: no service). */
export function expectedUnit(kind: ServiceKind, paths: Paths): string | null {
  return renderUnit(kind, { dataRoot: paths.dataRoot, bun: paths.runtimeBun, bootJs: paths.bootJs, serviceLog: join(paths.logsDir, "service.out") });
}

export function expectedShim(paths: Paths): string {
  return renderShim(paths.runtimeBun, paths.bootJs);
}

export function reconcileInstall(i: ReconcileInputs): ReconcileReport {
  const report: ReconcileReport = { buildId: null, extension: "error", shim: "skipped", unit: "skipped", restartRequired: false };
  if (i.secret === null) {
    report.extensionError = "no secret: run meet-assistant install --repair";
  } else {
    const buildId = buildIdFor(i.release.version, i.secret, i.port);
    try {
      fillExtension({
        templateDir: join(i.releaseDir, "extension"),
        outDir: i.extensionDir,
        token: i.secret,
        linkSecret: linkSecret(i.secret),
        origin: serviceOrigin(i.port),
        buildId,
        includeKey: i.includeKey,
        version: i.release.version,
      });
      report.extension = "filled";
      report.buildId = buildId;
    } catch (error) {
      report.extensionError = errorText(error);
      i.log(`reconcile: extension not written: ${report.extensionError}`);
    }
  }

  if (i.install !== null) {
    const shim = expectedShim(i.paths);
    if (readText(i.install.shimPath) === shim) report.shim = "unchanged";
    else {
      try {
        writeFileAtomic(i.install.shimPath, shim, 0o755);
        report.shim = "written";
      } catch (error) {
        i.log(`reconcile: shim not written: ${errorText(error)}`);
      }
    }
    const unit = expectedUnit(i.install.serviceKind, i.paths);
    const path = unitPath(i.install.serviceKind, i.home);
    if (unit !== null && path !== null) {
      if (readText(path) === unit) report.unit = "unchanged";
      else {
        try {
          writeFileAtomic(path, unit, 0o644);
          report.unit = "written";
          report.restartRequired = true;
          i.log(`reconcile: the service definition changed (${path}); it applies after \`meet-assistant restart\` from a terminal`);
        } catch (error) {
          i.log(`reconcile: unit not written: ${errorText(error)}`);
        }
      }
    }
    const patch: Partial<InstallRecord> = {};
    const activation = readActivation(i.paths.stateDir);
    const confirming = isPendingActivation(activation) && activation.to === i.release.version;
    if (!confirming && i.install.version !== i.release.version) Object.assign(patch, { version: i.release.version, previousVersion: i.install.version });
    if (i.install.port !== i.port) patch.port = i.port;
    if (i.install.extensionDir !== i.extensionDir) patch.extensionDir = i.extensionDir;
    if (Object.keys(patch).length > 0) updateInstallRecord(i.paths.installJson, { ...patch, updatedAt: i.now().toISOString() });
  }
  return report;
}
