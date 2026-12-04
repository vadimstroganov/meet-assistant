// The manifest.json a build writes into the extension's directory, made from the template extension/manifest.json:
// the service origin in its host permissions, the build's label as version_name, and the fixed public key from
// extension/manifest-key.json, which gives the extension the same id on every machine.
//
// The key lives outside the template on purpose. An unpacked extension without a key gets an id derived from its
// directory's path, and an installed extension that suddenly gets a key changes its id: Chrome treats it as another
// extension, its chrome.storage (auto-record, learned captions, notification state) is gone, and until the old copy is
// removed every call is recorded twice. So a build that copies the template as it is keeps an installed extension's
// id, and only a build that asks for the key (config `extension_key`, default true; false for an in-place migration of
// an extension loaded before the key existed) gets it. Used by the dev build (scripts/build-extension.ts) and by the
// fill of a release's template (src/install/extension-fill.ts, which ships manifest-key.json beside manifest.json).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MANIFEST_ORIGIN_PLACEHOLDER } from "../src/recorder/wire-contract";

export const MANIFEST_TEMPLATE = "manifest.json";
export const MANIFEST_KEY_FILE = "manifest-key.json";

export interface ManifestOptions {
  /** The loopback origin the service listens on, e.g. http://127.0.0.1:27190 (the host permission). */
  serviceOrigin: string;
  /** Include the fixed key (config `extension_key`); false keeps the id Chrome derives from the directory's path. */
  key: boolean;
  /** A label shown next to the numeric version in chrome://extensions, e.g. "0.9.0 (build 2026-09-26)". */
  versionName?: string;
}

/** The public key in manifest-key.json's text (base64 DER), or an error naming what is wrong. */
export function publicKeyOf(keyFile: string): string {
  const key = (JSON.parse(keyFile) as { key?: unknown }).key;
  if (typeof key !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/u.test(key)) throw new Error(`${MANIFEST_KEY_FILE} has no base64 "key"`);
  return key;
}

/** The manifest's text as the build writes it, from the template's text and the public key (null: none at hand). */
export function materializeManifest(template: string, publicKey: string | null, options: ManifestOptions): string {
  const manifest = JSON.parse(template.replaceAll(MANIFEST_ORIGIN_PLACEHOLDER, options.serviceOrigin)) as Record<string, unknown>;
  delete manifest.key; // only ever the one asked for below
  if (options.key) {
    if (publicKey === null) throw new Error(`the extension's fixed key is asked for, but there is no ${MANIFEST_KEY_FILE}`);
    manifest.key = publicKey;
  }
  if (options.versionName !== undefined && options.versionName.trim() !== "") manifest.version_name = options.versionName.trim();
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** The same, reading the template and the key from `dir` (extension/, or a release's copy of it). */
export function readManifest(dir: string, options: ManifestOptions): string {
  const template = readFileSync(join(dir, MANIFEST_TEMPLATE), "utf8");
  let publicKey: string | null = null;
  if (options.key) {
    try {
      publicKey = publicKeyOf(readFileSync(join(dir, MANIFEST_KEY_FILE), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return materializeManifest(template, publicKey, options);
}
