import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdtempSync, openSync, readSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { readJson, writeJsonAtomic } from "./files";
import { RECORDING_ID_FILE } from "./wire-contract";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
export const isRecordingIdentity = (value: unknown): value is string =>
  typeof value === "string" && (UUID.test(value) || /^legacy:[a-f0-9]{64}$/u.test(value));

export function recordingMembership(identities: readonly string[]) {
  return { count: identities.length, digest: createHash("sha256").update(JSON.stringify(identities)).digest("hex") };
}

export function createRecordingDirectory(dir: string): void {
  const stage = mkdtempSync(join(dirname(dir), ".recording-"));
  try {
    writeJsonAtomic(join(stage, RECORDING_ID_FILE), { id: randomUUID() });
    renameSync(stage, dir);
  } catch (error) {
    try { rmSync(stage, { recursive: true, force: true }); } catch { /* Keep the original creation error. */ }
    throw error;
  }
}

function legacyEvents(path: string): string[] | undefined {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return;
  const fd = openSync(path, "r");
  let first: string | undefined;
  try {
    const chunk = Buffer.allocUnsafe(8192);
    const decoder = new StringDecoder("utf8");
    let tail = "";
    for (;;) {
      const size = readSync(fd, chunk, 0, chunk.length, null);
      const lines = (tail + (size ? decoder.write(chunk.subarray(0, size)) : decoder.end())).split("\n");
      tail = size ? lines.pop()! : "";
      for (const line of lines) {
        if (first !== undefined && !line.includes('"call.joined"')) continue;
        try {
          const event = JSON.parse(line) as { name?: unknown; t?: unknown } | null;
          if (typeof event?.name !== "string" || typeof event.t !== "number") continue;
          first ??= line;
          // A legacy continuation can start with the previous part's leave or roster.
          if (event.name === "call.joined") return [first, line];
        } catch { /* Ignore torn lines. */ }
      }
      if (!size) return first === undefined ? undefined : [first];
    }
  } finally { closeSync(fd); }
}

function legacyIdentity(data: unknown): string {
  return "legacy:" + createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

/** The same identity follows the recording through a directory rename. */
export function recordingIdentity(dir: string): string | null {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
  const marker = join(dir, RECORDING_ID_FILE);
  const stat = lstatSync(marker, { throwIfNoEntry: false });
  if (stat) {
    const id = stat.isFile() ? readJson<{ id?: unknown }>(marker)?.id : undefined;
    return typeof id === "string" && UUID.test(id) ? id : null;
  }
  const events = legacyEvents(join(dir, "events.jsonl"));
  if (events !== undefined) return legacyIdentity(["events", events]);
  // Older recordings without events use their original transcript identity and clock.
  const path = join(dir, "transcript.json");
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
    const transcript = readJson<{ id?: string; meetingDate?: string; turns?: unknown[] }>(path);
    if (typeof transcript?.id === "string" && typeof transcript.meetingDate === "string") {
      return legacyIdentity(["transcript", transcript.id, transcript.meetingDate, transcript.turns]);
    }
  }
  return null;
}
