import { test, expect } from "bun:test";
import {
  MANIFEST_SCHEMA, ManifestError, parseManifest, serializeManifest, resolveMode,
} from "../src/install/manifest";
import type { Manifest } from "../src/install/manifest";

export function fixture(over: Partial<Manifest> = {}): Manifest {
  return {
    schema: MANIFEST_SCHEMA,
    install_root: "/data/app",
    channel: "stable",
    version: "v0.2.1",
    commit: "abc1234",
    db_schema_version: 8,
    bun_path: "/bun/bin/bun",
    shim_path: "/home/u/.local/bin/meet-assistant",
    config_path: "/home/u/.config/meet-assistant/config.json",
    scheduler: null,
    installed_at: "2026-08-01T00:00:00.000Z",
    updated_at: "2026-08-01T00:00:00.000Z",
    previous: null,
    update_check: null,
    ...over,
  };
}

test("serialize/parse round-trip keeps every field", () => {
  const source = fixture({ previous: { version: "v0.2.0", commit: "0e754d1" } });
  expect(parseManifest(serializeManifest(source))).toEqual(source);
});

test("serialized manifest is pretty-printed and newline-terminated", () => {
  const text = serializeManifest(fixture());
  expect(text.endsWith("\n")).toBe(true);
  expect(text).toContain('\n  "install_root"');
});

test("a newer manifest schema is refused with an actionable message", () => {
  const raw = serializeManifest(fixture()).replace('"schema": 1', '"schema": 2');
  expect(() => parseManifest(raw)).toThrow(ManifestError);
  expect(() => parseManifest(raw)).toThrow("newer than supported");
});

test("broken manifests are refused, not silently defaulted", () => {
  expect(() => parseManifest("{oops")).toThrow(ManifestError);
  expect(() => parseManifest("[]")).toThrow("not an object");
  expect(() => parseManifest('{"install_root":"/x"}')).toThrow("no numeric schema field");
  expect(() => parseManifest('{"schema":1}')).toThrow("missing install_root");
  expect(() => parseManifest(serializeManifest(fixture({ install_root: "" }))))
    .toThrow("missing install_root");
  const withoutDbSchemaVersion = fixture() as Partial<Manifest>;
  delete withoutDbSchemaVersion.db_schema_version;
  expect(() => parseManifest(JSON.stringify(withoutDbSchemaVersion)))
    .toThrow("missing db_schema_version");
  expect(() => parseManifest(serializeManifest(fixture()).replace('"stable"', '"nightly"')))
    .toThrow("channel must be stable or main");
});

test("missing optional blocks normalize to null", () => {
  const raw = JSON.stringify({
    schema: 1, install_root: "/data/app", channel: "main", version: "main@abc1234",
    commit: "abc1234", db_schema_version: 8, bun_path: "/bun", shim_path: "/shim",
    installed_at: "x", updated_at: "x",
  });
  const parsed = parseManifest(raw);
  expect([parsed.scheduler, parsed.previous, parsed.update_check, parsed.config_path])
    .toEqual([null, null, null, null]);
});

test("malformed optional blocks are refused", () => {
  expect(() => parseManifest(serializeManifest({ ...fixture(), config_path: 1 as never })))
    .toThrow("config_path is malformed");
  expect(() => parseManifest(serializeManifest({ ...fixture(), scheduler: "launchd" as never })))
    .toThrow("scheduler is malformed");
  expect(() => parseManifest(serializeManifest({ ...fixture(), previous: {} as never })))
    .toThrow("previous is malformed");
  expect(() => parseManifest(serializeManifest({ ...fixture(), update_check: {} as never })))
    .toThrow("update_check is malformed");
});

test("an older manifest schema is normalized to the current schema", () => {
  expect(parseManifest(serializeManifest(fixture({ schema: 0 }))).schema).toBe(MANIFEST_SCHEMA);
});

test("managed mode requires install_root to be the running project root", () => {
  const real = (path: string) => (path === "/link/app" ? "/data/app" : path);
  expect(resolveMode(fixture(), "/link/app", real).mode).toBe("managed");
});

test("a foreign manifest leaves the process in dev mode but keeps it readable", () => {
  const mode = resolveMode(fixture(), "/home/u/Projects/meet-assistant", (p) => p);
  expect(mode.mode).toBe("dev");
  expect(mode.manifest?.install_root).toBe("/data/app");
});

test("no manifest at all is dev mode", () => {
  expect(resolveMode(null, "/anywhere", (p) => p)).toEqual({ mode: "dev", manifest: null });
});

test("an unresolvable path falls back to the literal path instead of throwing", () => {
  const throwing = (path: string) => { throw new Error(`ENOENT ${path}`); };
  expect(resolveMode(fixture(), "/data/app", throwing).mode).toBe("managed");
});
