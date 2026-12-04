// docs/install-with-ai.md is what a user's AI agent follows to install Meet Assistant without a person reading the
// code: every command, flag, key and message it names is pinned here to the code that has to answer to it, so a rename
// on either side fails the suite instead of sending an agent down steps that no longer exist.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COMMANDS, ENTRY_POINTS, findCommand } from "../src/cli/registry";
import { CONFIG_KEYS } from "../src/config";
import { REPO_ROOT } from "./helpers";

const source = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");
const guide = source("docs/install-with-ai.md");

/** Flags of other programs the guide shows: git's `fetch --tags`, systemd's `--user`. */
const FOREIGN_FLAGS = new Set(["--tags", "--user"]);

test("every meet-assistant command the guide shows exists, with the flags it shows", () => {
  const entryPoints = new Set(ENTRY_POINTS.map((entry) => entry.usage));
  const shown = [...guide.matchAll(/\bmeet-assistant ([a-z][a-z-]*)([^`\n]*)/gu)];
  expect(shown.length).toBeGreaterThan(15);
  for (const [, name, rest] of shown) {
    const command = findCommand(name!);
    expect([name, command !== undefined || entryPoints.has(name!)]).toEqual([name, true]);
    for (const flag of rest!.match(/--[a-z-]+/gu) ?? []) expect([name, flag, command?.usage.includes(flag)]).toEqual([name, flag, true]);
  }
});

test("every flag the guide names is one the installer or a command takes", () => {
  const known = source("install.sh") + COMMANDS.map((command) => command.usage).join("\n");
  const flags = new Set(guide.match(/--[a-z][a-z-]*/gu) ?? []);
  expect(flags.size).toBeGreaterThan(10);
  for (const flag of flags) expect([flag, FOREIGN_FLAGS.has(flag) || new RegExp(`${flag}\\b`, "u").test(known)]).toEqual([flag, true]);
});

test("every setting the guide changes is a configuration key", () => {
  const keys = new Set(CONFIG_KEYS.map((spec) => spec.key));
  const named = [...guide.matchAll(/config (?:get|set|unset) ([a-z_]+)/gu)].map((match) => match[1]!);
  expect(named).toContain("deepinfra_api_key");
  for (const key of named) expect([key, keys.has(key)]).toEqual([key, true]);
});

test("the installer's output sections the guide names are the installer's own", () => {
  const installer = source("src/install/install.ts");
  const sections = [...guide.matchAll(/`== ([^`]+)`/gu)].map((match) => match[1]!);
  expect(sections).toContain("Done");
  for (const section of sections) {
    expect([section, installer.includes(`step("${section}")`) || installer.includes(`"\\n== ${section}"`)]).toEqual([section, true]);
  }
});

test("the messages the troubleshooting table quotes are the program's own words", () => {
  const table = guide.slice(guide.indexOf("## When something fails"));
  const words = ["install.sh", "src/install/install.ts", "src/install/wizard.ts", "src/platform/detect.ts", "src/status.ts"]
    .map(source).join("\n");
  const quoted: string[] = [];
  for (const row of table.split("\n").filter((line) => line.startsWith("| ") && !line.startsWith("| What") && !line.startsWith("|---"))) {
    const cell = row.split(" | ")[0]!.slice(2);
    for (const match of cell.matchAll(/`` (.+?) ``|`([^`]+)`/gu)) quoted.push(match[1] ?? match[2]!);
  }
  expect(quoted.length).toBeGreaterThan(10);
  for (const text of quoted) expect([text, words.includes(text)]).toEqual([text, true]);
});
