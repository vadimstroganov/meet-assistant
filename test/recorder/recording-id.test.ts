import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRecordingDirectory, isRecordingIdentity, recordingIdentity, recordingMembership } from "../../src/recorder/recording-id";
import { validMembershipGuard } from "../../extension/src/shared";

const root = mkdtempSync(join(tmpdir(), "ma-recording-id-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

test("new directories contain a UUID before use, and a rename preserves it", () => {
  const dir = join(root, "new");
  createRecordingDirectory(dir);
  const id = JSON.parse(readFileSync(join(dir, "recording-id.json"), "utf8")).id;
  expect(isRecordingIdentity(id)).toBe(true);
  expect(recordingIdentity(dir)).toBe(id);
  renameSync(dir, dir + "~1");
  createRecordingDirectory(dir);
  expect(recordingIdentity(dir + "~1")).toBe(id);
  expect(recordingIdentity(dir)).not.toBe(id);
  expect(() => createRecordingDirectory(dir)).toThrow();
  expect(readdirSync(root).some(name => name.startsWith(".recording-"))).toBe(false);
});

test("legacy identity hashes the first valid event and first join, without changing files", () => {
  const dir = join(root, "events");
  mkdirSync(dir);
  const first = JSON.stringify({ t: 1, name: "page.loaded", data: {} });
  const joined = JSON.stringify({ t: 20, name: "call.joined", data: { code: "abc-defg-hij" } });
  const text = `torn\nnull\n${first}\n${JSON.stringify({ t: 10, name: "roster", data: { names: ["я".repeat(9000)] } })}\n${joined}`;
  writeFileSync(join(dir, "events.jsonl"), text);
  expect(recordingIdentity(dir)).toBe("legacy:" + hash(["events", [first, joined]]));
  writeFileSync(join(dir, "events.jsonl"), text + '\n{"t":30,"name":"call.ended"}\n');
  expect(recordingIdentity(dir)).toBe("legacy:" + hash(["events", [first, joined]]));
  expect(readdirSync(dir)).toEqual(["events.jsonl"]);
  writeFileSync(join(dir, "events.jsonl"), first + "\n");
  expect(recordingIdentity(dir)).toBe("legacy:" + hash(["events", [first]]));
});

test("legacy transcripts use their original id, date and turns, independently of title and directory", () => {
  const dir = join(root, "transcript");
  mkdirSync(dir);
  const transcript = { id: "original", meetingDate: "2026-01-01T10:00:00Z", turns: [{ text: "Hello" }], title: "First title" };
  writeFileSync(join(dir, "transcript.json"), JSON.stringify(transcript));
  const id = "legacy:" + hash(["transcript", transcript.id, transcript.meetingDate, transcript.turns]);
  expect(recordingIdentity(dir)).toBe(id);
  writeFileSync(join(dir, "transcript.json"), JSON.stringify({ ...transcript, title: "Changed title" }));
  renameSync(dir, dir + "~1");
  expect(recordingIdentity(dir + "~1")).toBe(id);
  expect(readdirSync(dir + "~1")).toEqual(["transcript.json"]);
});

test("invalid identity markers and symbolic links cannot silently become legacy identities", () => {
  const dir = join(root, "invalid");
  mkdirSync(dir);
  writeFileSync(join(dir, "events.jsonl"), '{"t":1,"name":"call.joined"}\n');
  writeFileSync(join(dir, "recording-id.json"), '{"id":"invalid"}');
  expect(recordingIdentity(dir)).toBeNull();
  symlinkSync(dir, join(root, "linked"));
  expect(recordingIdentity(join(root, "linked"))).toBeNull();
  expect(recordingIdentity(join(root, "missing"))).toBeNull();
});

test("membership is an ordered digest, and wire guards reject malformed values", () => {
  const ids = ["legacy:" + "a".repeat(64), "legacy:" + "b".repeat(64)];
  const guard = recordingMembership(ids);
  expect(guard).toEqual({ count: 2, digest: hash(ids) });
  expect(recordingMembership([...ids].reverse()).digest).not.toBe(guard.digest);
  expect(validMembershipGuard(guard)).toBe(true);
  for (const value of [null, {}, { ...guard, count: 0 }, { ...guard, count: 1.5 },
    { ...guard, count: Number.MAX_SAFE_INTEGER + 1 }, { ...guard, digest: "A".repeat(64) }, { ...guard, digest: "a" }]) {
    expect(validMembershipGuard(value)).toBe(false);
  }
});
