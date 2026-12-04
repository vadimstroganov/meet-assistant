// `doctor --report`: one text file to send when asking for help: status, doctor, the installed versions and the last
// 300 log lines, with every key, token and the shared secret masked.

import { readdirSync } from "node:fs";
import { CONFIG_KEYS, type Config } from "../config";
import { linkSecret } from "../recorder/secret";

export const REPORT_LOG_LINES = 300;

/** Every secret value this machine holds (config keys, the shared secret and its link key), longest first. */
export function knownSecrets(cfg: Config, secret: string | null): string[] {
  const values: string[] = [];
  for (const spec of CONFIG_KEYS) {
    if (!spec.secret) continue;
    const value = cfg[spec.field];
    if (typeof value === "string" && value.length >= 6) values.push(value);
  }
  if (secret !== null) values.push(secret, linkSecret(secret));
  return [...new Set(values)].sort((a, b) => b.length - a.length);
}

export function maskSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) out = out.replaceAll(secret, "***");
  return out
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/g, "$1***")
    .replace(/(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]+/gi, "$1***")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1***@")
    .replace(/\b(sk|glpat|pa|gldt)-[A-Za-z0-9_-]{8,}/g, "$1-***");
}

export function installedVersions(versionsDir: string): string[] {
  try {
    return readdirSync(versionsDir).sort();
  } catch {
    return [];
  }
}

export function buildDiagnosticReport(o: {
  now: Date;
  statusText: string;
  doctorText: string;
  versionText: string;
  versions: string[];
  logLines: string[];
  secrets: readonly string[];
}): string {
  const sections = [
    `Meet Assistant diagnostic report, ${o.now.toISOString()}`,
    "== version", o.versionText,
    "== status", o.statusText,
    "== doctor", o.doctorText,
    "== installed versions", o.versions.length === 0 ? "(none)" : o.versions.join("\n"),
    `== last ${o.logLines.length} log lines`, o.logLines.join("\n"),
  ];
  return `${maskSecrets(sections.join("\n\n"), o.secrets)}\n`;
}
