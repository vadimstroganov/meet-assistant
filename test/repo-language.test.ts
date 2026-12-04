import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { REPO_ROOT as PROJECT_ROOT } from "./helpers";

/**
 * The repository is English: code, comments, docs, prompts and every string the product shows. The rule is
 * mechanical rather than stylistic, so it is pinned here instead of in review. The language of generated summaries
 * and of the recorded speech is configuration, not source.
 *
 * Two exceptions, each deliberate:
 * - `test/**` holds Russian speech, names and captions as test data.
 * - A source file may carry Russian as DATA (Whisper's hallucination phrases, Meet's Russian UI labels, language
 *   names shown in their own language, examples of Russian speech in comments about speech handling). Such a file
 *   says so with the marker comment `repo-language: cyrillic-data` and a reason.
 *
 * Tracked files come from `git ls-files`, so ignored local state (`config.json`, databases) is out of scope.
 */
const CYRILLIC = /[Ѐ-ӿ]/;
const MARKER = "repo-language: cyrillic-data";

/**
 * Source files that still carry Russian user-facing text waiting for translation. Empty: the extension UI of the
 * recorder this repo was merged from is English now. Keep it empty; a file listed here is a debt, not an exception.
 */
const PENDING_TRANSLATION = new Set<string>([]);

export function allowsCyrillic(path: string, text: string): boolean {
  // dist/ is the generated release build: it carries the marked source files' data, bundled.
  return path.startsWith("test/") || path.startsWith("dist/") || text.includes(MARKER) || PENDING_TRANSLATION.has(path);
}

test("nothing is waiting for translation", () => {
  expect([...PENDING_TRANSLATION]).toEqual([]);
});

test("no tracked file contains Cyrillic text outside the documented exceptions", () => {
  const listing = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: PROJECT_ROOT });
  if (!listing.success) {
    console.log("Skipping language assertion: git ls-files is unavailable in this checkout.");
    return;
  }

  const offenders: string[] = [];
  for (const path of listing.stdout.toString().split("\0").filter(Boolean)) {
    let text: string;
    try {
      text = readFileSync(new URL(path, `file://${PROJECT_ROOT}/`), "utf8");
    } catch {
      continue; // deleted from the worktree or unreadable: not this test's business
    }
    if (text.includes("\0")) continue; // binary
    if (allowsCyrillic(path, text)) continue;
    const line = text.split("\n").findIndex((candidate) => CYRILLIC.test(candidate));
    if (line !== -1) offenders.push(`${path}:${line + 1}`);
  }

  expect(offenders).toEqual([]);
});
