// README.md and the pages under docs/ are what people read before they install and when something goes wrong: the
// facts they state are pinned here to the code that makes them true, so a change on either side shows up as a failure
// rather than a user following steps that no longer match what they see.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COMMANDS, ENTRY_POINTS, findCommand } from "../src/cli/registry";
import { CONFIG_KEYS, DEFAULTS, DEFAULT_PORT, RETIRED_KEYS } from "../src/config";
import { UPDATE_TOKEN_HINT } from "../src/install/git";
import { clipboardCommands } from "../src/platform/clipboard";
import { LAUNCHD_LABEL } from "../src/platform/service";
import { REPO_ROOT } from "./helpers";

const source = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");
const readme = source("README.md");
/** The user guides: every page a user is sent to, the agent's install guide aside (test/install-with-ai.test.ts). */
const GUIDES = ["README.md", "docs/getting-started.md", "docs/configuration.md", "docs/cli.md", "docs/mcp.md", "docs/lifecycle.md", "docs/search.md", "docs/architecture.md", "docs/troubleshooting.md"];
const guides = new Map(GUIDES.map((path) => [path, source(path)]));
/** The paragraph, list item or table row of `text` that holds `marker` (a numbered list stays one block). */
const block = (text: string, marker: string) => text.split(/\n\s*\n|\n(?=- )|\n(?=\| )/u).find((part) => part.includes(marker)) ?? "";

test("the privacy promise names every outside service the defaults send call data to", () => {
  const promise = block(readme, "What leaves your machine");
  const names: Record<string, string> = { deepinfra: "DeepInfra", voyage: "Voyage" };
  // A new default provider needs a name here and a word in the README.
  for (const provider of [DEFAULTS.sttProvider, DEFAULTS.embedProvider]) expect([provider, promise.includes(names[provider] ?? provider)]).toEqual([provider, true]);
  expect(promise).toContain("go\nto Voyage AI");
  expect(block(readme, "| Search by meaning")).toContain("goes to Voyage AI");
  // The providers table offers what the installer can set up: its questions and the defaults.
  const providers = readme.slice(readme.indexOf("### Providers"), readme.indexOf("## Install and first run"));
  for (const name of ["DeepInfra", "Claude Code", "Codex CLI", "Voyage AI"]) expect([name, providers.includes(`**${name}**`)]).toEqual([name, true]);
  for (const key of ["stt_provider", "llm_provider", "embed_provider"]) expect([key, providers.includes(`\`${key}\``)]).toEqual([key, true]);
});

test("updates: the docs give the command the service itself recommends when it cannot read the repository", () => {
  const command = /`(meet-assistant config set update_token) [^`]*`/u.exec(UPDATE_TOKEN_HINT)?.[1];
  expect(command).toBe("meet-assistant config set update_token");
  expect(block(guides.get("docs/lifecycle.md")!, "update_token")).toContain(`\`${command} <token>\``);
});

test("the interface texts the docs quote are the program's own words", () => {
  // “…”: something the extension shows. Plain "..." quotes are examples and other programs' labels.
  const quoted = [...guides.values()].flatMap((text) => [...text.matchAll(/“([^”]+)”/gu)].map((match) => match[1]!));
  expect(quoted).toContain("Recording service isn't responding"); // not a "grey icon": the extension never changes it
  expect(quoted.length).toBeGreaterThan(3);
  const ui = ["extension/ui/popup.ts", "extension/ui/warnings.ts", "extension/ui/shared.ts", "extension/ui/meetings.ts", "extension/ui/notes.ts"].map(source).join("\n");
  for (const text of quoted) expect([text, ui.includes(text)]).toEqual([text, true]);
  expect(source("extension/src/worker.ts")).not.toContain("setIcon");
});

test("the installer's words the docs repeat are the installer's own", () => {
  const installer = source("src/install/install.ts");
  expect(installer).toContain("Extension connected");
  expect(readme).toContain("**Extension connected**");
  expect(guides.get("docs/getting-started.md")!).toContain("**Extension connected**");
});

test("the clipboard step says how to tell the path was copied, and what Linux needs for it", () => {
  const step = block(guides.get("docs/getting-started.md")!, "Cmd+Shift+G");
  expect(source("src/install/install.ts")).toContain('"   (copied to the clipboard)"');
  expect(step).toContain("`(copied to the clipboard)`");
  for (const [tool] of clipboardCommands("linux", { DISPLAY: ":0" })) expect(step).toContain(`\`${tool}\``);
});

test("macOS lists the service under the program it runs: the installer says bun, and so do the docs", () => {
  expect(source("src/install/install.ts")).toContain("Background Items Added: bun");
  const platform = block(guides.get("docs/getting-started.md")!, "Login Items");
  expect(platform).toContain("`bun`");
  expect(platform).toContain(`\`${LAUNCHD_LABEL}\``);
  expect(block(guides.get("docs/troubleshooting.md")!, "Login Items")).toContain("`bun`");
});

test("every meet-assistant command the docs show exists, with the flags it shows", () => {
  // `help` is the list itself (src/cli/registry.ts), not a command of the registry.
  const entryPoints = new Set([...ENTRY_POINTS.map((entry) => entry.usage), "help"]);
  let count = 0;
  for (const [path, text] of guides) {
    for (const [, name, rest] of text.matchAll(/`meet-assistant ([a-z-]+)([^`]*)`/gu)) {
      count++;
      const command = findCommand(name!);
      expect([path, name, command !== undefined || entryPoints.has(name!)]).toEqual([path, name, true]);
      for (const flag of rest!.match(/--[a-z-]+/gu) ?? []) expect([path, name, flag, command?.usage.includes(flag)]).toEqual([path, name, flag, true]);
    }
  }
  expect(count).toBeGreaterThan(30);
});

test("the CLI page lists every command, and no command that does not exist", () => {
  const page = guides.get("docs/cli.md")!;
  for (const command of COMMANDS) expect([command.name, new RegExp(`\`${command.name}\\b`, "u").test(page)]).toEqual([command.name, true]);
});

test("the configuration page documents every key with its default, and names no key that does not exist", () => {
  const page = guides.get("docs/configuration.md")!;
  const keys = new Set(CONFIG_KEYS.map((spec) => spec.key));
  for (const key of keys) expect([key, page.includes(`\`${key}\``)]).toEqual([key, true]);
  // Every snake_case word in backticks that the tables name as a key is one.
  const rows = page.split("\n").filter((line) => line.startsWith("| `"));
  expect(rows.length).toBeGreaterThan(20);
  for (const row of rows) {
    for (const [, key] of row.split(" | ")[0]!.matchAll(/`([a-z_]+)`/gu)) expect([key, keys.has(key!)]).toEqual([key, true]);
  }
  for (const retired of RETIRED_KEYS) expect([retired, page.includes(`\`${retired}\``)]).toEqual([retired, false]);
  // The defaults a reader is most likely to act on.
  expect(block(page, "| `port`")).toContain(`\`${DEFAULT_PORT}\``);
  expect(block(page, "| `stt_model`")).toContain(`\`${DEFAULTS.sttModel}\``);
  expect(block(page, "| `audio_retention_days`")).toContain(`\`${DEFAULTS.audioRetentionDays}\``);
  expect(block(page, "| `auto_update_delay_hours`")).toContain(`\`${DEFAULTS.autoUpdateDelayHours}\``);
  expect(block(page, "| `ai_max_summaries_per_hour`")).toContain(`\`${DEFAULTS.aiMaxSummariesPerHour}\``);
  expect(block(page, "| `embed_model`")).toContain(`\`${DEFAULTS.embedModel}\``);
  expect(block(page, "| `embed_model`")).toContain(`\`${DEFAULTS.embedDim}\``);
  expect(block(page, "| `language`")).toContain(`\`${DEFAULTS.language}\``);
  expect(block(page, "| `output_language`")).toContain(`\`${DEFAULTS.outputLanguage}\``);
});

test("every settings command the docs show changes a configuration key", () => {
  const keys = new Set(CONFIG_KEYS.map((spec) => spec.key));
  for (const [path, text] of guides) {
    for (const [, key] of text.matchAll(/config (?:get|set|unset) ([a-z_]+)/gu)) expect([path, key, keys.has(key!)]).toEqual([path, key, true]);
  }
});

test("the MCP page lists exactly the tools the server serves", async () => {
  const { buildTools } = await import("../src/mcp/index");
  const { openDb, migrate } = await import("../src/db/index");
  const db = openDb(":memory:");
  migrate(db);
  const served = Object.keys(buildTools(db, null)).sort();
  const page = guides.get("docs/mcp.md")!;
  const listed = [...page.matchAll(/^\| \*\*`([a-z_]+)`\*\*/gmu)].map((match) => match[1]!).sort();
  expect(listed).toEqual(served);
  expect(page).toContain(`The ${served.length} tools`);
  expect(readme).toContain(`${served.length} read-only MCP tools`);
});
