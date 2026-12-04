import { expect, test } from "bun:test";
import { join } from "node:path";
import { appRoot, bundledPrompt, resolveConfigDir, resolveConfigFile, resolveDataRoot, resolvePaths } from "../src/paths";
import { recorderPaths } from "../src/recorder/paths";
import { REPO_ROOT } from "./helpers";

test("the default layout: XDG config and data dirs under HOME", () => {
  expect(resolvePaths({}, "/home/u")).toEqual({
    configDir: "/home/u/.config/meet-assistant",
    configFile: "/home/u/.config/meet-assistant/config.json",
    secretFile: "/home/u/.config/meet-assistant/secret",
    dataRoot: "/home/u/.local/share/meet-assistant",
    dbPath: "/home/u/.local/share/meet-assistant/calls.db",
    recordingsDir: "/home/u/.local/share/meet-assistant/recordings",
    stateDir: "/home/u/.local/share/meet-assistant/state",
    logsDir: "/home/u/.local/share/meet-assistant/logs",
    locksDir: "/home/u/.local/share/meet-assistant/locks",
    backupsDir: "/home/u/.local/share/meet-assistant/backups",
    versionsDir: "/home/u/.local/share/meet-assistant/versions",
    currentLink: "/home/u/.local/share/meet-assistant/current",
    runtimeDir: "/home/u/.local/share/meet-assistant/runtime",
    runtimeBun: "/home/u/.local/share/meet-assistant/runtime/bun",
    repoGit: "/home/u/.local/share/meet-assistant/repo.git",
    bootJs: "/home/u/.local/share/meet-assistant/boot.js",
    installJson: "/home/u/.local/share/meet-assistant/install.json",
    defaultExtensionDir: "/home/u/.local/share/meet-assistant/extension",
    shimPath: "/home/u/.local/bin/meet-assistant",
    llmWorkDir: "/home/u/.local/share/meet-assistant/state/llm-work",
  });
});

test("absolute XDG_DATA_HOME / XDG_CONFIG_HOME are honoured; relative ones are ignored, as the spec says", () => {
  const env = { XDG_DATA_HOME: "/xdg/data", XDG_CONFIG_HOME: "/xdg/config" };
  expect(resolveDataRoot(env, "/home/u")).toBe("/xdg/data/meet-assistant");
  expect(resolveConfigDir(env, "/home/u")).toBe("/xdg/config/meet-assistant");
  const relative = { XDG_DATA_HOME: "data", XDG_CONFIG_HOME: "./config" };
  expect(resolveDataRoot(relative, "/home/u")).toBe("/home/u/.local/share/meet-assistant");
  expect(resolveConfigDir(relative, "/home/u")).toBe("/home/u/.config/meet-assistant");
});

test("MEET_ASSISTANT_HOME / _CONFIG_DIR / _CONFIG win over XDG and are normalized", () => {
  const env = {
    MEET_ASSISTANT_HOME: " /box/data/../data ", MEET_ASSISTANT_CONFIG_DIR: "/box/config",
    XDG_DATA_HOME: "/xdg/data", XDG_CONFIG_HOME: "/xdg/config",
  };
  const paths = resolvePaths(env, "/home/u");
  expect(paths.dataRoot).toBe("/box/data");
  expect(paths.recordingsDir).toBe("/box/data/recordings");
  expect(paths.configDir).toBe("/box/config");
  expect(paths.configFile).toBe("/box/config/config.json");
  expect(paths.secretFile).toBe("/box/config/secret");
  expect(resolveConfigFile({ ...env, MEET_ASSISTANT_CONFIG: "/etc/ma.json" }, "/home/u")).toBe("/etc/ma.json");
  // The secret stays in the config dir even when the config file is elsewhere.
  expect(resolvePaths({ ...env, MEET_ASSISTANT_CONFIG: "/etc/ma.json" }, "/home/u").secretFile).toBe("/box/config/secret");
  // Blank overrides are unset.
  expect(resolveDataRoot({ MEET_ASSISTANT_HOME: "  " }, "/home/u")).toBe("/home/u/.local/share/meet-assistant");
});

test("relative overrides and a relative HOME are refused instead of depending on the cwd", () => {
  expect(() => resolvePaths({ MEET_ASSISTANT_HOME: "data" }, "/home/u")).toThrow("MEET_ASSISTANT_HOME must be an absolute path");
  expect(() => resolvePaths({ MEET_ASSISTANT_CONFIG_DIR: "cfg" }, "/home/u")).toThrow("MEET_ASSISTANT_CONFIG_DIR must be an absolute path");
  expect(() => resolveConfigFile({ MEET_ASSISTANT_CONFIG: "c.json" }, "/home/u")).toThrow("MEET_ASSISTANT_CONFIG must be an absolute path");
  expect(() => resolvePaths({}, "relative-home")).toThrow("HOME must be an absolute path");
});

test("appRoot is the checkout root here (a bundle's own directory in a release), and ships the summary prompt", () => {
  expect(appRoot()).toBe(REPO_ROOT);
  expect(appRoot(join(REPO_ROOT, "src"))).toBe(REPO_ROOT);
  expect(appRoot(REPO_ROOT)).toBe(REPO_ROOT); // a bundle next to prompts/
  expect(bundledPrompt("summary.md")).toBe(join(REPO_ROOT, "prompts", "summary.md"));
});

test("the recorder's paths: recordings dir, configured or default extension dir, secret, port and origin", () => {
  const paths = resolvePaths({ MEET_ASSISTANT_HOME: "/box" }, "/home/u");
  expect(recorderPaths(paths, { port: 27190, extensionDir: null })).toEqual({
    callsDir: "/box/recordings",
    extensionDir: "/box/extension",
    secretFile: "/home/u/.config/meet-assistant/secret",
    port: 27190,
    serviceOrigin: "http://127.0.0.1:27190",
  });
  expect(recorderPaths(paths, { port: 47190, extensionDir: "/opt/ext" })).toMatchObject({ extensionDir: "/opt/ext", serviceOrigin: "http://127.0.0.1:47190" });
});
