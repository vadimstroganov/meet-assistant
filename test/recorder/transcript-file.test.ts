import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Transcript } from "../../src/recorder/pipeline";
import * as files from "../../src/recorder/transcript-file";

const original: Transcript = {
  schema: "google-meet-catcher/transcript@1", id: "google-meet-catcher:page", title: "Original meeting",
  meetingDate: "2026-10-19T10:00:00.000Z", duration: 1, meetingLink: null,
  participants: [], speakers: [], turns: [], gaps: [],
};

function interruptedRename(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir);
  files.writeTranscript(dir, original);
  writeFileSync(join(dir, "done.json"), JSON.stringify({ status: "published" }));
  writeFileSync(join(dir, "rename-pending.json"), JSON.stringify({ title: "Renamed meeting" }));
  // The daemon stopped just after installing the new JSON. The Markdown is still from the old copy.
  writeFileSync(join(dir, "transcript.json"), JSON.stringify({ ...original, title: "Renamed meeting" }));
  return dir;
}

test("startup finishes interrupted renames and keeps unmarked archives unchanged", () => {
  const root = mkdtempSync(join(tmpdir(), "ma-retitle-"));
  try {
    const dir = interruptedRename(root, "first~1");
    const untouched = join(root, "other");
    mkdirSync(untouched);
    writeFileSync(join(untouched, "transcript.json"), "archived data");
    writeFileSync(join(untouched, "transcript.md"), "older Markdown");
    files.recoverTitles(root, () => {});
    files.recoverTitles(root, () => {});
    expect(readFileSync(join(dir, "transcript.md"), "utf8")).toContain("# Renamed meeting");
    expect(existsSync(join(dir, "rename-pending.json"))).toBe(false);
    expect(readFileSync(join(untouched, "transcript.json"), "utf8")).toBe("archived data");
    expect(readFileSync(join(untouched, "transcript.md"), "utf8")).toBe("older Markdown");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("retrying the same title completes both files after an interruption", () => {
  const root = mkdtempSync(join(tmpdir(), "ma-retitle-"));
  try {
    const dir = interruptedRename(root, "page");
    expect(files.setTitle(dir, "Renamed meeting")).toBe(true);
    expect(readFileSync(join(dir, "transcript.md"), "utf8")).toContain("# Renamed meeting");
    expect(existsSync(join(dir, "rename-pending.json"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("rename recovery leaves an interrupted rename outside the recordings directory untouched", () => {
  const root = mkdtempSync(join(tmpdir(), "ma-retitle-"));
  try {
    const calls = join(root, "recordings");
    mkdirSync(calls);
    const outside = interruptedRename(root, "outside");
    symlinkSync(outside, join(calls, "page"));
    files.recoverTitles(calls, () => {});
    expect(readFileSync(join(outside, "transcript.md"), "utf8")).toContain("# Original meeting");
    expect(existsSync(join(outside, "rename-pending.json"))).toBe(true);
    expect(files.setTitle(join(calls, "page"), "Another name")).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
