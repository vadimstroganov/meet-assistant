// Builds the Chrome extension, in one of two modes:
//
//   bun scripts/build-extension.ts                    a local build straight into the extension directory
//                                                     (`extension_dir`, else <data root>/extension) for the configured
//                                                     port: the development loop. Chrome loads it from there once
//                                                     ("Load unpacked"); a daemon started from the checkout reads its
//                                                     build.json and the extension reloads itself onto it. Creates the
//                                                     shared secret when there is none (like install/repair; the
//                                                     daemon never does). The manifest gets the fixed key when config
//                                                     `extension_key` is on (the default), and none when it is off.
//   bun scripts/build-extension.ts --template <dir>   a release TEMPLATE (dist/extension): the bundles carry placeholder
//                                                     strings for the secret, the link key, the origin and the build id,
//                                                     manifest.json keeps its origin placeholder and has no key, and
//                                                     manifest-key.json lies beside it; the installer and the daemon
//                                                     fill it in per machine with the same key rule
//                                                     (src/install/extension-fill.ts).

import { copyFileSync, cpSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { MANIFEST_KEY_FILE, MANIFEST_TEMPLATE, readManifest } from "../extension/build-manifest";
import { loadConfig } from "../src/config";
import { TEMPLATE_PLACEHOLDERS } from "../src/install/extension-fill";
import type { Env } from "../src/paths";
import { currentRecorderPaths } from "../src/recorder/paths";
import { createSecretIfMissing, linkSecret } from "../src/recorder/secret";
import { BUILD_DEFINES } from "../src/recorder/wire-contract";
import { VERSION } from "../src/version";

const SOURCE = join(import.meta.dir, "..", "extension");

export interface ExtensionValues {
  token: string;
  linkSecret: string;
  build: string;
  serviceOrigin: string;
  sampleCodes: string;
}

/** The values a template carries: placeholders the fill replaces, and no payload sampling. */
export const TEMPLATE_VALUES: ExtensionValues = {
  token: TEMPLATE_PLACEHOLDERS.token,
  linkSecret: TEMPLATE_PLACEHOLDERS.linkSecret,
  build: TEMPLATE_PLACEHOLDERS.build,
  serviceOrigin: TEMPLATE_PLACEHOLDERS.origin,
  sampleCodes: "",
};

/** How a local build writes manifest.json: the origin, the fixed key or none, the label. */
export interface LocalManifest {
  serviceOrigin: string;
  key: boolean;
  versionName?: string;
}

/**
 * Bundles the extension into `outDir` with `values` baked in. `manifest` says how a local build writes manifest.json;
 * null writes a template's: the origin placeholder kept, no key, and manifest-key.json beside it for the fill. Writes
 * no build.json: the caller decides.
 */
export async function buildExtension(outDir: string, values: ExtensionValues, manifest: LocalManifest | null): Promise<void> {
  const define = {
    [BUILD_DEFINES.token]: JSON.stringify(values.token),
    [BUILD_DEFINES.linkSecret]: JSON.stringify(values.linkSecret),
    [BUILD_DEFINES.build]: JSON.stringify(values.build),
    [BUILD_DEFINES.serviceOrigin]: JSON.stringify(values.serviceOrigin),
    // Test meetings whose data-channel payloads may be sampled for protocol work
    // (MEET_ASSISTANT_SAMPLE_CODES=abc-defg-hij,...); empty by default, so no payload of a real call is ever kept.
    [BUILD_DEFINES.sampleCodes]: JSON.stringify(values.sampleCodes),
  };
  mkdirSync(outDir, { recursive: true });
  for (const name of ["main", "isolated", "worker"]) {
    const result = await Bun.build({
      entrypoints: [join(SOURCE, "src", `${name}.ts`)],
      outdir: outDir,
      target: "browser",
      // Content scripts are classic scripts: a module bundle would fail to run, silently, at document_start.
      format: "iife",
      minify: false,
      naming: { entry: `${name}.js` },
      // The bearer lives only in the worker bundle; content scripts get the derived link key.
      define: name === "worker" ? define : { ...define, [BUILD_DEFINES.token]: JSON.stringify("") },
    });
    if (!result.success) throw new AggregateError(result.logs, `extension build failed: ${name}`);
  }
  // Extension pages (toolbar popup, meetings view): ES modules that talk to the worker by message and hold no secret.
  const ui = join(SOURCE, "ui");
  for (const name of ["popup", "meetings"]) {
    const result = await Bun.build({ entrypoints: [join(ui, `${name}.ts`)], outdir: outDir, target: "browser", format: "esm", minify: false, naming: { entry: `${name}.js` } });
    if (!result.success) throw new AggregateError(result.logs, `extension build failed: ${name}`);
  }
  for (const file of readdirSync(ui)) if (/\.(html|css)$/u.test(file)) cpSync(join(ui, file), join(outDir, file));
  for (const dir of ["fonts", "img"]) cpSync(join(ui, dir), join(outDir, dir), { recursive: true });
  if (manifest === null) {
    copyFileSync(join(SOURCE, MANIFEST_TEMPLATE), join(outDir, MANIFEST_TEMPLATE));
    copyFileSync(join(SOURCE, MANIFEST_KEY_FILE), join(outDir, MANIFEST_KEY_FILE));
  } else {
    writeFileSync(join(outDir, MANIFEST_TEMPLATE), readManifest(SOURCE, manifest));
  }
}

/** A release template into `outDir` (scripts/release.ts). */
export async function buildTemplate(outDir: string): Promise<void> {
  await buildExtension(outDir, TEMPLATE_VALUES, null);
}

/**
 * The development build into the configured extension directory, for the configured port, with the fixed key unless
 * config `extension_key` is false (the rule the install fill follows too). Each build gets its own id.
 */
export async function buildLocal(env: Env = process.env as Env, home: string = env.HOME ?? homedir()): Promise<{ extensionDir: string; build: string; key: boolean }> {
  const { extensionDir, secretFile, serviceOrigin } = currentRecorderPaths(env, home);
  const key = loadConfig({ env, home }).extensionKey !== false;
  const build = `${new Date().toISOString()}-${Math.random().toString(36).slice(2, 8)}`;
  const token = createSecretIfMissing(secretFile).secret;
  await buildExtension(extensionDir, {
    token,
    linkSecret: linkSecret(token),
    build,
    serviceOrigin,
    sampleCodes: env.MEET_ASSISTANT_SAMPLE_CODES ?? "",
  }, { serviceOrigin, key, versionName: `${VERSION} (${build})` });
  writeFileSync(join(extensionDir, "build.json"), JSON.stringify({ build }));
  return { extensionDir, build, key };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  try {
    if (args[0] === "--template") {
      if (args[1] === undefined) throw new Error("usage: bun scripts/build-extension.ts --template <dir>");
      const outDir = resolve(args[1]);
      await buildTemplate(outDir);
      console.log(`template -> ${outDir}`);
    } else {
      const built = await buildLocal();
      console.log(`built ${built.build} -> ${built.extensionDir}${built.key ? "" : " (no fixed key: extension_key is false)"}`);
    }
  } catch (error) {
    if (error instanceof AggregateError) for (const log of error.errors) console.error(log);
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
