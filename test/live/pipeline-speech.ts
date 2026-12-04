// Runs the whole post-call pipeline on a synthetic call made from a known Russian script, against the real
// DeepInfra endpoint: a "remote" stream carrying the speech (with pauses) and a muted "self" stream of zeros.
// Manual and paid (a few cents of DeepInfra): never part of `bun test`.
//
// Usage: DEEPINFRA_API_KEY=<key> bun run test/live/pipeline-speech.ts <speech audio> [<reference script.txt>]
//   <speech audio>   any file ffmpeg reads (MEET_ASSISTANT_TEST_AUDIO when not given)
//   <reference>      the text read aloud, printed after the transcript to compare (MEET_ASSISTANT_TEST_SCRIPT)
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processCall, toMarkdown } from "../../src/recorder/pipeline";

const audio = process.argv[2] ?? process.env.MEET_ASSISTANT_TEST_AUDIO;
const reference = process.argv[3] ?? process.env.MEET_ASSISTANT_TEST_SCRIPT;
const key = process.env.DEEPINFRA_API_KEY?.trim();
if (audio === undefined || !key) {
  console.error("usage: DEEPINFRA_API_KEY=<key> bun run test/live/pipeline-speech.ts <speech audio> [<reference script.txt>]");
  process.exit(2);
}
const raw = execFileSync("ffmpeg", ["-loglevel", "error", "-i", audio, "-af", "apad=pad_dur=3", "-ar", "16000", "-ac", "1", "-f", "s16le", "-"], { maxBuffer: 64 << 20 });
const speech = new Int16Array(raw.buffer, raw.byteOffset, raw.length / 2);
const dir = mkdtempSync(join(tmpdir(), "ma-live-pipeline-"));
const t0 = Date.parse("2026-09-23T14:00:00.000Z");
const page = "test-speech";

function writeStream(key: string, kind: string, pcm: Int16Array, start: number): void {
  const batch = 32000; // 2 s
  let offset = 0;
  for (let i = 0, seq = 0; i < pcm.length; i += batch, seq++) {
    const part = pcm.subarray(i, i + batch);
    const rms: number[] = [];
    for (let w = 0; w < part.length; w += 1600) {
      let s = 0;
      const end = Math.min(part.length, w + 1600);
      for (let j = w; j < end; j++) s += (part[j]! / 32768) ** 2;
      rms.push(Math.sqrt(s / (end - w)));
    }
    appendFileSync(join(dir, `${key}.pcm`), Buffer.from(part.buffer, part.byteOffset, part.byteLength));
    appendFileSync(join(dir, `${key}.jsonl`), `${JSON.stringify({ page, key, kind, seq, sampleRate: 16000, t0: start + (i / 16000) * 1000, samples: part.length, rms, offset })}\n`);
    offset += part.byteLength;
  }
}

// Two turns of the remote speaker separated by 6 s of room-level noise, then the self stream (muted zeros).
const noise = (n: number, amp: number) => Int16Array.from({ length: n }, () => Math.round((Math.random() * 2 - 1) * amp));
const remote = new Int16Array(speech.length * 2 + 16000 * 6);
remote.set(speech, 0);
remote.set(noise(16000 * 6, 20), speech.length);
remote.set(speech, speech.length + 16000 * 6);
writeStream("source-1", "source", remote, t0);
writeStream("self-1", "self", new Int16Array(remote.length), t0);
writeFileSync(join(dir, "events.jsonl"), [
  { page, t: t0 - 500, name: "call.joined", data: { type: "call.joined", t: t0 - 500, code: "abc-defg-hij", title: "Meet – Pipeline test", selfName: null } },
  { page, t: t0 - 400, name: "roster", data: { type: "roster", t: t0 - 400, names: ["Vadim Test", "Probe Guest"] } },
].map((e) => JSON.stringify(e)).join("\n") + "\n");

const started = Date.now();
const result = await processCall(dir, { apiKey: key, selfName: "Vadim Test", language: "ru", log: console.log });
console.log(`status=${result.status} in ${Date.now() - started} ms`);
console.log(JSON.stringify(result.debug.channels, null, 1));
console.log("dropped:", JSON.stringify(result.debug.dropped));
if (result.transcript) console.log(toMarkdown(result.transcript));
if (reference !== undefined) console.log("reference:\n" + readFileSync(reference, "utf8"));
