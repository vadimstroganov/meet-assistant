// A release ships the Chrome extension as a TEMPLATE (dist/extension, built by `scripts/build-extension.ts
// --template`): the bundles carry placeholder strings where a local build bakes in the shared secret, the link key, the
// service origin and the build id, and manifest.json keeps its origin placeholder. The installer and the daemon fill
// the template into the extension directory Chrome loads (docs/design-v2.md §3.5):
//
// - every file is written under a temporary name and renamed into place, so the directory is never missing or half
//   written when Chrome restarts or the worker reloads;
// - build.json comes LAST: it is what says "this build is complete";
// - a marker file says the directory is ours, so `uninstall` never deletes a directory it did not write; a non-empty
//   directory is written into only when it carries that marker or is this extension (by its manifest name);
// - worker.js carries the bearer secret, so the directory is 0700 and every file 0600 (Chrome runs as the same user),
//   also when the directory already existed with a looser mode (the visible ~/meet-assistant-extension default);
// - the manifest gets the fixed public key from the template's manifest-key.json only when asked (config
//   `extension_key`, default true: the same id on every machine); without it Chrome derives the id from the path, which
//   keeps an extension loaded before the key existed (extension/build-manifest.ts says why that matters).
//
// The build id is `<version>-<sha256(secret|port)[:8]>`: a new release, a new secret or a new port each give a new id,
// and the running daemon can compute its own without reading any file (/v2/build).

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { MANIFEST_KEY_FILE, MANIFEST_TEMPLATE, materializeManifest, publicKeyOf } from "../../extension/build-manifest";
import { MANIFEST_ORIGIN_PLACEHOLDER } from "../recorder/wire-contract";
import { writeFileAtomic } from "./fsutil";

/** The strings a template build bakes in where a local build puts the real values. */
export const TEMPLATE_PLACEHOLDERS = {
  token: "__MA_TEMPLATE_TOKEN__",
  linkSecret: "__MA_TEMPLATE_LINK_SECRET__",
  build: "__MA_TEMPLATE_BUILD__",
  origin: "__MA_TEMPLATE_ORIGIN__",
} as const;

/** Written into every filled extension directory: `uninstall` removes only a directory that carries it. */
export const EXTENSION_MARKER = ".meet-assistant-extension";
const MARKER_TEXT = "This directory is the Meet Assistant Chrome extension, written by meet-assistant.\n"
  + "`meet-assistant uninstall` removes it; remove the extension in chrome://extensions first.\n";

/** The manifest names this extension has shipped under (Meet Catcher before the rebrand). */
export const EXTENSION_NAMES: readonly string[] = ["Meet Assistant", "Meet Catcher"];

const TEXT_EXTENSIONS = new Set([".js", ".json", ".html", ".css", ".txt", ".map", ".svg", ".md"]);

/** `<version>-<first 8 hex of sha256("<secret>|<port>")>`. */
export function buildIdFor(version: string, secret: string, port: number): string {
  return `${version}-${createHash("sha256").update(`${secret}|${port}`).digest("hex").slice(0, 8)}`;
}

/**
 * Chrome's manifest `version` is one to four dot-separated integers (0-65535); anything else (a `-main.abc1234`
 * suffix) goes to `version_name`, which is free text.
 */
export function numericManifestVersion(version: string): string {
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?/.exec(version.trim());
  if (match === null) return "0.0.0";
  const parts = match.slice(1).filter((part): part is string => part !== undefined).map((part) => Math.min(65535, Number(part)));
  return parts.join(".");
}

/** The version a build id starts with (everything before its last `-<8 hex>`). */
export function versionOfBuildId(buildId: string): string {
  return buildId.replace(/-[0-9a-f]{8}$/, "");
}

export interface FillOptions {
  /** A release's `extension/` template (or a checkout's `scripts/build-extension.ts --template` output). */
  templateDir: string;
  /** The directory Chrome loads (`extension_dir`). */
  outDir: string;
  /** The shared secret (the worker's bearer). */
  token: string;
  /** linkSecret(token): what the page realm and the relay share instead of the secret. */
  linkSecret: string;
  /** `http://127.0.0.1:<port>`. */
  origin: string;
  buildId: string;
  /** Give the manifest the fixed `key` from the template's manifest-key.json (a stable extension id); false leaves it
   *  out and Chrome derives the id from the path. */
  includeKey: boolean;
  /** The release version for the manifest; derived from the build id when absent. */
  version?: string;
  /** The atomic writer (a seam for tests that check the order). */
  write?: (path: string, data: string | Uint8Array) => void;
}

export interface FillResult {
  buildId: string;
  files: number;
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) out.push(relative(dir, path));
    }
  };
  walk(dir);
  return out.sort();
}

function checkValues(o: FillOptions): void {
  if (!/^[0-9a-f]{16,256}$/i.test(o.token)) throw new Error("the secret must be hex");
  if (!/^[0-9a-f]{16,256}$/i.test(o.linkSecret)) throw new Error("the link secret must be hex");
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(o.origin)) throw new Error(`bad service origin ${o.origin}`);
  if (!/^[A-Za-z0-9._+-]{1,120}$/.test(o.buildId)) throw new Error(`bad build id ${o.buildId}`);
}

function manifestName(dir: string): string | null {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as { name?: unknown };
    return typeof manifest.name === "string" ? manifest.name : null;
  } catch {
    return null;
  }
}

/**
 * Why `dir` must not be written into, or null. Fine: a missing or empty directory, one with our marker, or this
 * extension built by an older install (its manifest name). Anything else, another extension included, is refused: the
 * fill would overwrite it and `uninstall` would later delete it.
 */
export function foreignDirectoryProblem(dir: string): string | null {
  if (!existsSync(dir)) return null;
  if (!statSync(dir).isDirectory()) return `${dir} is not a directory`;
  const entries = readdirSync(dir).filter((name) => name !== ".DS_Store");
  if (entries.length === 0) return null;
  if (entries.includes(EXTENSION_MARKER)) return null;
  const name = entries.includes("manifest.json") ? manifestName(dir) : null;
  if (name !== null && EXTENSION_NAMES.includes(name)) return null;
  return name !== null
    ? `${dir} holds another extension ("${name}"); choose another extension_dir`
    : `${dir} is not empty and is not the Meet Assistant extension directory; choose another extension_dir`;
}

function fillManifest(text: string, o: FillOptions): string {
  const version = o.version ?? versionOfBuildId(o.buildId);
  // The key is read only when asked for; asked for and missing or malformed, the fill fails rather than change the id.
  const publicKey = o.includeKey ? templateKey(o.templateDir) : null;
  const manifest = JSON.parse(materializeManifest(text, publicKey, { serviceOrigin: o.origin, key: o.includeKey, versionName: version })) as Record<string, unknown>;
  manifest.version = numericManifestVersion(version);
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** The fixed public key a template carries in manifest-key.json, or null when there is none. */
function templateKey(dir: string): string | null {
  let text: string;
  try {
    text = readFileSync(join(dir, MANIFEST_KEY_FILE), "utf8");
  } catch {
    return null;
  }
  return publicKeyOf(text);
}

function fillText(text: string, o: FillOptions): string {
  return text
    .replaceAll(TEMPLATE_PLACEHOLDERS.token, o.token)
    .replaceAll(TEMPLATE_PLACEHOLDERS.linkSecret, o.linkSecret)
    .replaceAll(TEMPLATE_PLACEHOLDERS.build, o.buildId)
    .replaceAll(TEMPLATE_PLACEHOLDERS.origin, o.origin);
}

const ALL_PLACEHOLDERS = [...Object.values(TEMPLATE_PLACEHOLDERS), MANIFEST_ORIGIN_PLACEHOLDER];

/**
 * Fills the template into `outDir`. Everything is computed and checked in memory first (no placeholder may survive),
 * then written file by file (temp + rename), the marker next, build.json last. Files the template does not have are
 * left alone: nothing in the directory is ever deleted.
 */
export function fillExtension(o: FillOptions): FillResult {
  checkValues(o);
  const foreign = foreignDirectoryProblem(o.outDir);
  if (foreign !== null) throw new Error(foreign);
  if (!existsSync(join(o.templateDir, "manifest.json"))) throw new Error(`${o.templateDir} is not an extension template (no manifest.json)`);

  const outputs: { path: string; data: string | Uint8Array }[] = [];
  for (const file of listFiles(o.templateDir)) {
    // The key file is read into the manifest; Chrome needs nothing else of it.
    if (file === "build.json" || file === EXTENSION_MARKER || file === MANIFEST_KEY_FILE) continue;
    const source = join(o.templateDir, file);
    if (!TEXT_EXTENSIONS.has(extname(file).toLowerCase())) {
      outputs.push({ path: file, data: readFileSync(source) });
      continue;
    }
    const text = readFileSync(source, "utf8");
    const filled = file === MANIFEST_TEMPLATE ? fillManifest(text, o) : fillText(text, o);
    const left = ALL_PLACEHOLDERS.find((placeholder) => filled.includes(placeholder));
    if (left !== undefined) throw new Error(`${file} still contains ${left} after filling`);
    outputs.push({ path: file, data: filled });
  }

  mkdirSync(o.outDir, { recursive: true, mode: 0o700 });
  chmodSync(o.outDir, 0o700);
  const write = o.write ?? ((path: string, data: string | Uint8Array) => writeFileAtomic(path, data, 0o600));
  for (const output of outputs) write(join(o.outDir, output.path), output.data);
  write(join(o.outDir, EXTENSION_MARKER), MARKER_TEXT);
  write(join(o.outDir, "build.json"), `${JSON.stringify({ build: o.buildId })}\n`);
  return { buildId: o.buildId, files: outputs.length + 2 };
}

/** The build id recorded in an extension directory's build.json, or null. */
export function installedBuildId(dir: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, "build.json"), "utf8")) as { build?: unknown };
    return typeof parsed.build === "string" ? parsed.build : null;
  } catch {
    return null;
  }
}

/**
 * What is wrong with a release's extension template, or an empty list: the manifest parses, keeps its origin
 * placeholder and has no key of its own (manifest-key.json beside it holds a valid one), every file it references
 * exists, the worker carries the token, build and origin placeholders, and the content scripts carry the link-key
 * placeholder (and never the token). Used by the release build and the selftest.
 */
export function templateProblems(dir: string): string[] {
  const problems: string[] = [];
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
  } catch (error) {
    return [`manifest.json: ${error instanceof Error ? error.message : String(error)}`];
  }
  if (manifest.key !== undefined) problems.push(`manifest.json carries a key: it belongs in ${MANIFEST_KEY_FILE}, added only when extension_key asks for it`);
  try {
    if (templateKey(dir) === null) problems.push(`${MANIFEST_KEY_FILE} is missing (the fill could not give the extension its fixed id)`);
  } catch (error) {
    problems.push(`${MANIFEST_KEY_FILE}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const hosts = Array.isArray(manifest.host_permissions) ? manifest.host_permissions : [];
  if (!hosts.some((host) => typeof host === "string" && host.includes(MANIFEST_ORIGIN_PLACEHOLDER))) {
    problems.push(`manifest.json host_permissions lack ${MANIFEST_ORIGIN_PLACEHOLDER}`);
  }
  const referenced = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string") referenced.add(value);
  };
  for (const script of Array.isArray(manifest.content_scripts) ? manifest.content_scripts : []) {
    for (const file of (script as { js?: unknown[] }).js ?? []) add(file);
    for (const file of (script as { css?: unknown[] }).css ?? []) add(file);
  }
  add((manifest.background as { service_worker?: unknown } | undefined)?.service_worker);
  const action = manifest.action as { default_popup?: unknown; default_icon?: Record<string, unknown> } | undefined;
  add(action?.default_popup);
  for (const icon of Object.values(action?.default_icon ?? {})) add(icon);
  for (const icon of Object.values((manifest.icons as Record<string, unknown> | undefined) ?? {})) add(icon);
  for (const file of referenced) {
    if (!existsSync(join(dir, file))) problems.push(`manifest.json references ${file}, which is missing`);
  }
  const read = (file: string): string | null => {
    try {
      return readFileSync(join(dir, file), "utf8");
    } catch {
      return null;
    }
  };
  const worker = read("worker.js");
  if (worker === null) problems.push("worker.js is missing");
  else {
    for (const key of ["token", "build", "origin"] as const) {
      if (!worker.includes(TEMPLATE_PLACEHOLDERS[key])) problems.push(`worker.js lacks the ${key} placeholder`);
    }
  }
  for (const file of ["main.js", "isolated.js"]) {
    const text = read(file);
    if (text === null) problems.push(`${file} is missing`);
    else {
      if (!text.includes(TEMPLATE_PLACEHOLDERS.linkSecret)) problems.push(`${file} lacks the link-key placeholder`);
      if (text.includes(TEMPLATE_PLACEHOLDERS.token)) problems.push(`${file} carries the token placeholder (the bearer belongs in worker.js only)`);
    }
  }
  if (existsSync(join(dir, "build.json"))) problems.push("a template has no build.json (the fill writes it)");
  return problems;
}
