// processCall end to end on synthetic call directories, with an injected provider (once the built-in client with its HTTP
// stubbed): the request pool, the retry at the end of the pass, the cache, zero batches and pruned audio. Plus
// chooseChannels on its own.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_PART_MS, PAGE_GAP_MS, SPLIT_GAP_MS, callEnd, channelPcm, chooseChannels, loadStreams, processCall, sttCacheKey, SttIncomplete,
  type BatchMeta, type PipelineOptions, type PipelineResult, type StreamInfo,
} from "../../src/recorder/pipeline";
import { pruneUnused } from "../../src/recorder/finish";
import { SttError, type RawSegment, type RawWord, type SttResponse } from "../../src/recorder/stt/deepinfra";
import { REQ } from "../../src/recorder/stt/requests";
import { isPlaceholderSpeaker } from "../../src/core/speakers";

// Whole calls through processCall, several per test: a shared CI runner is several times slower than a laptop.
setDefaultTimeout(30_000);

const SR = 16_000;
const T0 = Date.parse("2026-09-23T14:00:00.000Z");
const CALL_S = 120;
const SLOT_S = 2.5;
const PAGE = "test-pool";

// Four speakers take turns: every 10 s each says 1.5 s of a voiced tone. Loudness tells the channels apart in a request.
const VOICES = {
  "self-1": { slot: 0, amp: 3000, hz: 140 },
  "source-1": { slot: 1, amp: 5000, hz: 180 },
  "source-2": { slot: 2, amp: 7000, hz: 120 },
  "source-3": { slot: 3, amp: 9000, hz: 220 },
} as const;
type Voice = keyof typeof VOICES;
const MUTED_S: [number, number] = [68, 74]; // source-2 muted here: three all-zero batches

function noise(seed: number, n: number, amp: number): Int16Array {
  const x = new Int16Array(n);
  let s = seed;
  for (let i = 0; i < n; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    x[i] = Math.round((s / 0x7fffffff * 2 - 1) * amp);
  }
  return x;
}

function speak(x: Int16Array, voice: Voice): Int16Array {
  const { slot, amp, hz } = VOICES[voice];
  for (let k = slot; k * SLOT_S < CALL_S; k += 4) {
    const a = Math.round((k * SLOT_S + 0.5) * SR);
    const pitch = hz + k; // every utterance a little different, so no two requests carry the same audio
    for (let i = a; i < a + 1.5 * SR; i++) x[i] = Math.round(amp * Math.sin((2 * Math.PI * pitch * i) / SR) * (0.6 + 0.4 * Math.sin((2 * Math.PI * 3 * (i - a)) / SR)));
  }
  return x;
}

type ZeroForm = "bytes" | "index" | "index-no-pcm";

// Writes a stream the way the service stores it: 2 s batches, rms per 100 ms, `offset` into the .pcm. With "index", an
// all-zero batch is an index line with `zero: true` and no bytes; "index-no-pcm" also leaves out a .pcm with no bytes.
// The stream starts at `start`, the call's start unless it began later; `extra` goes on every batch as the client sent it.
function writeStream(dir: string, key: string, pcm: Int16Array, zero: ZeroForm, start = T0, extra: Record<string, unknown> = {}): void {
  const kind = key.replace(/-\d+$/u, "");
  const lines: string[] = [];
  const chunks: Buffer[] = [];
  let offset = 0;
  for (let i = 0, seq = 0; i < pcm.length; i += 32_000, seq++) {
    const part = pcm.subarray(i, i + 32_000);
    const rms: number[] = [];
    for (let w = 0; w < part.length; w += 1600) {
      let s = 0;
      const end = Math.min(part.length, w + 1600);
      for (let j = w; j < end; j++) s += (part[j]! / 32768) ** 2;
      rms.push(Math.sqrt(s / (end - w)));
    }
    const silent = part.every((v) => v === 0);
    const meta = { type: "pcm", page: PAGE, key, kind, seq, sampleRate: SR, t0: start + (i / SR) * 1000, samples: part.length, rms, offset, ...extra };
    if (silent && zero !== "bytes") {
      lines.push(JSON.stringify({ ...meta, zero: true }));
      continue;
    }
    lines.push(JSON.stringify(meta));
    chunks.push(Buffer.from(part.buffer, part.byteOffset, part.byteLength));
    offset += part.byteLength;
  }
  writeFileSync(join(dir, `${key}.jsonl`), `${lines.join("\n")}\n`);
  if (zero !== "index-no-pcm" || chunks.length > 0) writeFileSync(join(dir, `${key}.pcm`), Buffer.concat(chunks));
}

const events = (title = "Meet – Pool test") => [
  { page: PAGE, t: T0 - 500, name: "call.joined", data: { type: "call.joined", t: T0 - 500, code: "abc-defg-hij", title, selfName: "Vadim Test" } },
  { page: PAGE, t: T0 - 400, name: "roster", data: { type: "roster", t: T0 - 400, names: ["Vadim Test", "Anna Test", "Boris Test", "Clara Test"] } },
];

const root = mkdtempSync(join(tmpdir(), "gmc2-pipeline-test-"));
let dirs = 0;

function makeCall(opts: { zero?: ZeroForm; extras?: boolean; selfMuted?: boolean } = {}): string {
  const dir = join(root, `call-${++dirs}`);
  cpSync(join(root, "empty"), dir, { recursive: true });
  const zero = opts.zero ?? "bytes";
  const n = CALL_S * SR;
  const self = opts.selfMuted ? new Int16Array(n) : speak(new Int16Array(n), "self-1"); // a muted microphone is exact zeros
  writeStream(dir, "self-1", self, zero);
  const sources: Int16Array[] = [];
  for (const [i, key] of (["source-1", "source-2", "source-3"] as const).entries()) {
    const x = speak(noise(i + 1, n, 3), key);
    if (key === "source-2") x.fill(0, MUTED_S[0] * SR, MUTED_S[1] * SR);
    sources.push(x);
    writeStream(dir, key, x, zero);
  }
  if (opts.extras) {
    writeStream(dir, "source-4", speak(noise(4, n, 3), "source-1"), zero); // Meet's second node on source-1's voice
    writeStream(dir, "source-5", noise(5, n, 3), zero); // an unused slot: room noise only
    const mix = new Int16Array(n);
    for (let i = 0; i < n; i++) mix[i] = Math.max(-32768, Math.min(32767, sources[0]![i]! + sources[1]![i]! + sources[2]![i]!));
    writeStream(dir, "mix-1", mix, zero);
  }
  return dir;
}

// The provider stand-in: one segment per stretch of voice, its words picked from the audio itself, so the same audio
// always gets the same text and different audio different text. Each is followed by an unsure segment in the silence
// after it, which the filters drop: the order of `debug.dropped` shows the order responses were processed in.
const WORDS = ["проверка", "связи", "отчёт", "задача", "релиз", "дизайн", "бюджет", "команда", "клиент", "сервер", "таблица", "встреча", "прогноз", "вопрос", "решение", "график"];
function fakeResponse(audio: Int16Array): SttResponse {
  const segments: RawSegment[] = [];
  const words: RawWord[] = [];
  const F = 320;
  const push = (a: number, b: number) => {
    let h = 0;
    for (let i = a * F; i < b * F; i++) h = (h * 31 + audio[i]!) >>> 0;
    const picked = [WORDS[h % 16]!, WORDS[(h >>> 4) % 16]!, WORDS[(h >>> 8) % 16]!];
    const start = (a * F) / SR, end = (b * F) / SR, step = (end - start) / 3;
    picked.forEach((w, k) => words.push({ start: start + k * step, end: start + (k + 1) * step - 0.05, word: w }));
    segments.push({ start, end, text: ` ${picked.join(" ")}.`, avg_logprob: -0.2 });
    if (end + 0.35 <= audio.length / SR) segments.push({ start: end + 0.15, end: end + 0.35, text: ` ${picked[0]}?`, avg_logprob: -1.5 });
  };
  let first = -1, last = -1;
  for (let f = 0; (f + 1) * F <= audio.length; f++) {
    let peak = 0;
    for (let i = f * F; i < (f + 1) * F; i++) peak = Math.max(peak, Math.abs(audio[i]!));
    if (peak > 500) {
      if (first < 0) first = f;
      last = f;
    } else if (first >= 0 && f - last > 5) {
      push(first, last + 1);
      first = -1;
    }
  }
  if (first >= 0) push(first, last + 1);
  return { text: segments.map((s) => s.text).join(""), language: "ru", segments, words, requestId: null };
}

function channelOf(audio: Int16Array): Voice {
  let peak = 0;
  for (const v of audio) peak = Math.max(peak, Math.abs(v));
  return (Object.keys(VOICES) as Voice[]).reduce((best, k) => (Math.abs(VOICES[k].amp - peak) < Math.abs(VOICES[best].amp - peak) ? k : best));
}

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function run(dir: string, extra: Partial<PipelineOptions> = {}): Promise<{ result: PipelineResult; logs: string[] }> {
  const logs: string[] = [];
  const result = await processCall(dir, {
    apiKey: "",
    selfName: "Vadim Test",
    language: "ru",
    transcribe: async (pcm) => fakeResponse(pcm),
    log: (m) => logs.push(m),
    ...extra,
  });
  return { result, logs };
}

const noProvider = async (): Promise<SttResponse> => { throw new Error("provider called"); };
const view = (r: PipelineResult) => JSON.stringify({ status: r.status, transcript: r.transcript, debug: r.debug, sttGaps: r.sttGaps, usedStreams: r.usedStreams, code: r.code });
const cacheFiles = (dir: string) => (existsSync(join(dir, "stt-cache")) ? readdirSync(join(dir, "stt-cache")).sort() : []);
function snapshot(dir: string): string {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d).sort()) {
      const p = join(d, f);
      const s = statSync(p);
      if (s.isDirectory()) walk(p);
      else out.push(`${p} ${s.size} ${s.mtimeMs}`);
    }
  };
  walk(dir);
  return out.join("\n");
}

let reference: PipelineResult; // width 8, every request answered at once
const targetS = REQ.targetS;

beforeAll(async () => {
  REQ.targetS = 8; // four requests per channel: 16 in all, more than the pool holds at once
  const empty = join(root, "empty");
  mkdirSync(empty);
  writeFileSync(join(empty, "events.jsonl"), `${events().map((e) => JSON.stringify(e)).join("\n")}\n`);
  reference = (await run(makeCall())).result;
});

afterAll(() => {
  REQ.targetS = targetS;
  rmSync(root, { recursive: true, force: true });
});

describe("processCall with one request pool", () => {
  test("the reference call is published with every channel", () => {
    expect(reference.status).toBe("published");
    expect(reference.sttGaps).toBe(0);
    expect(reference.code).toBe("abc-defg-hij");
    expect(reference.usedStreams).toEqual(["self-1", "source-1", "source-2", "source-3"]);
    const turns = reference.transcript!.turns;
    expect(new Set(turns.map((t) => t.stream))).toEqual(new Set(["self", "source-1", "source-2", "source-3"]));
    expect(turns.length).toBeGreaterThanOrEqual(40);
    const dropped = reference.debug.dropped as { channel: string; reason: string }[];
    expect(dropped.length).toBe(turns.length - 16); // none after the last voice of a request: no silence left there
    expect(new Set(dropped.map((d) => d.reason))).toEqual(new Set(["low_logprob_low_support"]));
  });

  test("remote voices nobody could name get one placeholder per stream, which the archive's readers recognise and participants never list", () => {
    // Three remotes in the roster and no captions: nothing names the remote streams.
    const t = reference.transcript!;
    const byStream = new Map(t.turns.map((u) => [u.stream, u.speakerName]));
    expect([...byStream].sort()).toEqual([["self", "Vadim Test"], ["source-1", "Speaker 1"], ["source-2", "Speaker 2"], ["source-3", "Speaker 3"]]);
    for (const u of t.turns) expect([u.stream, isPlaceholderSpeaker(u.speakerName)]).toEqual([u.stream, u.stream !== "self"]);
    expect(t.participants.map((p) => p.name)).toEqual(["Vadim Test", "Anna Test", "Boris Test", "Clara Test"]);
    expect(t.speakers.map((s) => s.name)).toEqual(["Vadim Test", "Speaker 1", "Speaker 2", "Speaker 3"]);
  });

  test("width 1 and width 8 with answers in random order give the same result", async () => {
    let calls = 0;
    const slow = (max: number) => async (pcm: Int16Array) => {
      calls++;
      await later(Math.random() * max);
      return fakeResponse(pcm);
    };
    const a = makeCall();
    const b = makeCall();
    const one = await run(a, { concurrency: 1, transcribe: slow(5) });
    const eight = await run(b, { transcribe: slow(30) });
    expect(calls).toBe(32);
    expect(view(one.result)).toBe(view(reference));
    expect(view(eight.result)).toBe(view(reference));
    expect(cacheFiles(a)).toEqual(cacheFiles(b));
    expect(cacheFiles(a).length).toBe(16);
    // One line per finished request: channel#index, audio seconds, ms, attempts.
    expect(eight.logs.filter((l) => /^stt (self|source-\d)#\d \d+\.\ds \d+ms attempts=1$/u.test(l)).length).toBe(16);
    expect(eight.logs.at(-1)).toBe("stt: 16 request(s), 0 cached, 16 sent, 0 failed");
  });

  test("never more than 8 requests in flight, and the channels' requests overlap", async () => {
    const inFlight = new Map<number, Voice>();
    let max = 0;
    let mixed = false;
    const held: (() => void)[] = [];
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let id = 0;
    const { result } = await run(makeCall(), {
      transcribe: async (pcm) => {
        const me = ++id;
        inFlight.set(me, channelOf(pcm));
        max = Math.max(max, inFlight.size);
        if (new Set(inFlight.values()).size > 1) mixed = true;
        // Answers are held until no new request has come for a while: the pool fills as far as it ever will, whatever
        // the machine's speed, and a pool wider than 8 would show here.
        const released = new Promise<void>((resolve) => held.push(resolve));
        clearTimeout(quiet);
        quiet = setTimeout(() => { for (const go of held.splice(0)) go(); }, 1000); // a shared CI runner prepares slowly
        await released;
        inFlight.delete(me);
        return fakeResponse(pcm);
      },
    });
    expect(max).toBe(8);
    expect(mixed).toBe(true);
    expect(view(result)).toBe(view(reference));
  });

  test("a request that fails once is saved by the retry at the end of the pass", async () => {
    let calls = 0;
    const { result, logs } = await run(makeCall(), {
      transcribe: async (pcm) => {
        if (++calls === 3) throw new Error("socket hang up");
        await later(1);
        return fakeResponse(pcm);
      },
    });
    expect(calls).toBe(17);
    expect(view(result)).toBe(view(reference));
    expect(logs.some((l) => /^stt failed self#2 8\.0s \d+ms attempts=1: Error: socket hang up$/u.test(l))).toBe(true);
    expect(logs).toContain("stt: 1 request(s) failed, trying each once more");
    expect(logs.some((l) => /^stt self#2 retry 8\.0s \d+ms attempts=1$/u.test(l))).toBe(true);
  });

  test("a request that keeps failing throws SttIncomplete, or leaves a gap once gaps are allowed", async () => {
    const dir = makeCall();
    let calls = 0;
    const flaky = async (pcm: Int16Array) => {
      calls++;
      if (channelOf(pcm) === "source-2") throw new Error("HTTP 500");
      return fakeResponse(pcm);
    };
    const error = await run(dir, { transcribe: flaky }).catch((e) => e);
    expect(error).toBeInstanceOf(SttIncomplete);
    expect(error.failed).toBe(4);
    expect(error.message).toBe("4 STT request(s) failed");
    expect(calls).toBe(16 + 4); // each of source-2's four requests tried twice
    calls = 0;
    const { result } = await run(dir, { transcribe: flaky, allowGaps: true });
    expect(calls).toBe(8); // the other channels come from the cache
    expect(result.status).toBe("published");
    expect(result.sttGaps).toBe(4);
    expect(result.transcript!.gaps.length).toBe(12); // three pieces per request
    expect(new Set(result.transcript!.gaps.map((g) => `${g.channel} ${g.reason}`))).toEqual(new Set(["source-2 stt_failed"]));
    expect(result.transcript!.turns.some((t) => t.stream === "source-2")).toBe(false);
  });

  test("with gaps allowed, a call the service heard not at all or only a little is not published: SttIncomplete, unreachable", async () => {
    // Found in review 2026-09-27: every request failing on the last attempt gave status `empty` ("nobody said
    // anything"), final, and holes over most of a call were published as its transcript.
    const dir = makeCall();
    const down = async () => {
      throw new Error("fetch failed: ECONNREFUSED");
    };
    const none = await run(dir, { transcribe: down, allowGaps: true }).catch((e) => e);
    expect(none).toBeInstanceOf(SttIncomplete);
    expect(none.unreachable).toBe(true);
    expect(none.reason).toBeNull();
    expect(none.message).toBe("transcription service unreachable: 16 STT request(s) failed, most of the call");
    // Three channels of four lost: mostly holes, still waiting.
    const mostly = await run(makeCall(), {
      transcribe: async (pcm: Int16Array) => {
        if (channelOf(pcm) !== "self-1") throw new Error("HTTP 503");
        return fakeResponse(pcm);
      },
      allowGaps: true,
    }).catch((e) => e);
    expect(mostly).toBeInstanceOf(SttIncomplete);
    expect(mostly.unreachable).toBe(true);
    expect(mostly.failed).toBe(12);
  });

  test("the try at the end of the pass waits once at the last rung, not the whole ladder again (built-in client)", async () => {
    // The real client with its HTTP stubbed: source-2's requests time out at once, the other channels are answered.
    // WAV uploads, so the stub can read the samples back (the client sends FLAC by default).
    process.env.MEET_ASSISTANT_STT_FORMAT = "wav";
    const attempts = new Map<Voice, number>();
    const logs: string[] = [];
    const error = await processCall(makeCall(), {
      apiKey: "",
      selfName: "Vadim Test",
      language: "ru",
      log: (m) => logs.push(m),
      fetch: async (_url, init) => {
        const file = (init.body as FormData).get("file") as Blob;
        const audio = new Int16Array((await file.arrayBuffer()).slice(44)); // after the WAV header
        const voice = channelOf(audio);
        attempts.set(voice, (attempts.get(voice) ?? 0) + 1);
        if (voice === "source-2") throw new DOMException("The operation timed out.", "TimeoutError");
        return Response.json(fakeResponse(audio));
      },
    }).catch((e) => e).finally(() => { delete process.env.MEET_ASSISTANT_STT_FORMAT; });
    expect(error).toBeInstanceOf(SttIncomplete);
    expect(error.failed).toBe(4);
    // Each of source-2's four requests (under 60 s: deadlines of 300 and 600 s) climbs the ladder in the pass,
    // then gets one more attempt at 600 s.
    expect(attempts.get("source-2")).toBe(4 * 2 + 4);
    expect(attempts.get("source-1")).toBe(4);
    expect(logs.filter((l) => /^stt failed source-2#\d \d+\.\ds \d+ms attempts=2: Error: timeout after 600 s$/u.test(l)).length).toBe(4);
    expect(logs.filter((l) => /^stt failed source-2#\d retry \d+\.\ds \d+ms attempts=1: Error: timeout after 600 s$/u.test(l)).length).toBe(4);
  });

  test("a refused key or balance stops the call's requests and is thrown even when gaps are allowed", async () => {
    let calls = 0;
    const { logs, error } = await (async () => {
      const logs: string[] = [];
      const error = await processCall(makeCall(), {
        apiKey: "",
        selfName: "Vadim Test",
        language: "ru",
        allowGaps: true,
        concurrency: 2,
        log: (m) => logs.push(m),
        transcribe: async () => {
          calls++;
          throw new SttError("HTTP 402: insufficient balance", 402, false);
        },
      }).catch((e) => e);
      return { logs, error };
    })();
    expect(calls).toBe(2); // the two already in flight; nothing after the first refusal
    expect(error).toBeInstanceOf(SttIncomplete);
    expect(error.failed).toBe(16);
    expect(error.reason).toBe("HTTP 402: insufficient balance");
    expect(error.message).toBe("16 STT request(s) failed: HTTP 402: insufficient balance");
    expect(logs.some((l) => l.includes("trying each once more"))).toBe(false);
  });

  test("a second run asks the provider nothing, writes nothing, and still lets the event loop in between channels", async () => {
    const dir = makeCall();
    await run(dir);
    const before = snapshot(dir);
    // All from the cache, the run used to be one uninterrupted task; now other work gets a turn after each channel.
    let ticks = 0;
    let probing = true;
    const tick = () => {
      if (!probing) return;
      ticks++;
      setImmediate(tick);
    };
    setImmediate(tick);
    const { result, logs } = await run(dir, { transcribe: noProvider });
    probing = false;
    expect(ticks).toBeGreaterThanOrEqual(3);
    expect(view(result)).toBe(view(reference));
    expect(snapshot(dir)).toBe(before);
    expect(logs).toEqual(["stt: 16 request(s), 16 cached, 0 sent, 0 failed"]);
  });

  test("a torn cache file is a miss and is written again whole", async () => {
    const dir = makeCall();
    await run(dir);
    const file = join(dir, "stt-cache", cacheFiles(dir)[5]!);
    const whole = readFileSync(file, "utf8");
    truncateSync(file, Math.floor(whole.length / 2));
    let calls = 0;
    const { result } = await run(dir, { transcribe: async (pcm) => { calls++; return fakeResponse(pcm); } });
    expect(calls).toBe(1);
    expect(view(result)).toBe(view(reference));
    expect(readFileSync(file, "utf8")).toBe(whole);
    expect(cacheFiles(dir).length).toBe(16); // no temporary files left
  });

  test("events passed in replace events.jsonl", async () => {
    const { result } = await run(makeCall(), { events: events("Meet – Другое название") as PipelineOptions["events"] });
    expect(result.transcript!.title).toBe("Другое название");
    expect(result.transcript!.turns).toEqual(reference.transcript!.turns);
  });

  test("a page that never joined reads no audio", async () => {
    const dir = makeCall();
    writeFileSync(join(dir, "events.jsonl"), "");
    for (const f of readdirSync(dir)) if (f.startsWith("source-")) unlinkSync(join(dir, f));
    const { result } = await run(dir, { transcribe: noProvider });
    expect(result.status).toBe("not_joined");
    expect(result.usedStreams).toEqual([]);
    expect(result.code).toBeNull();
  });

  test("chat messages are turns among the speech, named like the captions are; the panel fills in what the channel missed", async () => {
    const dir = makeCall();
    const ANNA = "spaces/s/devices/2", USER = "spaces/s/devices/1";
    const lines = [
      { page: PAGE, t: T0 - 300, name: "meet.device", data: { d: ANNA, name: "Anna Test", state: 1 } },
      { page: PAGE, t: T0 - 300, name: "roster", data: { names: ["Vadim Test", "Anna Test", "Boris Test", "Clara Test"], self: USER } },
      { page: PAGE, t: T0 + 31_000, name: "meet.chat", data: { items: [{ i: "m1", d: ANNA, x: "https://example.com/mockup", t: T0 + 30_900 }] } },
      { page: PAGE, t: T0 + 31_400, name: "chat", data: { k: "x-1", s: "Anna Test", x: "https://example.com/mockup" } }, // the same, off the panel
      { page: PAGE, t: T0 + 45_000, name: "meet.chat", data: { items: [{ i: "m2", d: USER, x: "see the second column", t: null, p: 1 }] } },
      { page: PAGE, t: T0 + 50_000, name: "chat", data: { k: "x-2", s: "Clara Test", x: "I will be late" } }, // the channel missed this one
      { page: PAGE, t: T0 + (CALL_S + 120) * 1000, name: "meet.chat", data: { items: [{ i: "m3", d: ANNA, x: "after the call", t: null }] } },
    ];
    writeFileSync(join(dir, "events.jsonl"), `${readFileSync(join(dir, "events.jsonl"), "utf8")}${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    const { result } = await run(dir);
    expect(result.status).toBe("published");
    const chat = result.transcript!.turns.filter((t) => t.stream === "chat");
    // Seconds from the call's start, which is the join at T0 - 500: half a second past each event's T0 offset.
    expect(chat.map((t) => [t.speakerName, t.via, t.text, t.startTime, t.endTime])).toEqual([
      ["Anna Test", "chat", "https://example.com/mockup", 31.5, 31.5],
      ["Vadim Test", "chat_private", "see the second column", 45.5, 45.5],
      ["Clara Test", "chat", "I will be late", 50.5, 50.5],
    ]);
    // In time order with the speech, indexed 0..n-1, every speaker id known.
    const starts = result.transcript!.turns.map((t) => t.startTime);
    expect([...starts].sort((a, b) => a - b)).toEqual(starts);
    expect(result.transcript!.turns.map((t) => t.index)).toEqual(result.transcript!.turns.map((_, i) => i));
    expect(result.transcript!.speakers.map((s) => s.name)).toContain("Clara Test");
    expect(result.transcript!.participants.map((p) => p.name)).toContain("Clara Test");
    expect(result.debug.chat).toEqual({ channel: 3, dom: 2, matched: 1, outside: 1, turns: 3 });
  });
});

describe("the call's language", () => {
  // The popup's choice reaches the service as `call.language` events, like a rename.
  function withLanguage(dir: string, ...choices: [number, unknown][]): string {
    const lines = choices.map(([at, language]) => JSON.stringify({ page: PAGE, t: T0 + at, name: "call.language", data: { language } }));
    writeFileSync(join(dir, "events.jsonl"), `${readFileSync(join(dir, "events.jsonl"), "utf8")}${lines.join("\n")}\n`);
    return dir;
  }

  test("without a choice the call is transcribed in the configured language, and the transcript says which", async () => {
    const asked: (string | undefined)[] = [];
    const { result } = await run(makeCall(), { transcribe: async (pcm, language) => (asked.push(language), fakeResponse(pcm)) });
    expect(asked.length).toBeGreaterThan(0);
    expect(new Set(asked)).toEqual(new Set(["ru"]));
    expect(result.transcript!.language).toBe("ru");
    expect(reference.transcript!.language).toBe("ru");
  });

  test("the latest listed choice wins: Whisper, the cache keys and the transcript all use it", async () => {
    const dir = withLanguage(makeCall(), [-100, "ru"], [30_000, "en"], [60_000, "de"], [61_000, ""]);
    const english: string[] = [];
    const russian: string[] = [];
    const asked: (string | undefined)[] = [];
    const { result } = await run(dir, {
      transcribe: async (pcm, language) => {
        asked.push(language);
        english.push(`${sttCacheKey("en", pcm)}.json`);
        russian.push(`${sttCacheKey("ru", pcm)}.json`);
        return fakeResponse(pcm);
      },
    });
    expect(new Set(asked)).toEqual(new Set(["en"]));
    expect(result.transcript!.language).toBe("en");
    expect(cacheFiles(dir)).toEqual(english.sort());
    expect(cacheFiles(dir).some((f) => russian.includes(f))).toBe(false);
    // A second run is served from that cache: the English answers are not asked for again, and not mistaken for Russian.
    const again = await run(dir, { transcribe: noProvider });
    expect(again.result.transcript!.language).toBe("en");
  });

  test("the built-in client sends the chosen language to the provider", async () => {
    process.env.MEET_ASSISTANT_STT_FORMAT = "wav";
    const sent = new Set<unknown>();
    const result = await processCall(withLanguage(makeCall(), [5_000, "en"]), {
      apiKey: "",
      selfName: "Vadim Test",
      language: "ru",
      fetch: async (_url, init) => {
        const form = init.body as FormData;
        sent.add(form.get("language"));
        return Response.json(fakeResponse(new Int16Array((await (form.get("file") as Blob).arrayBuffer()).slice(44)))); // after the WAV header
      },
    }).finally(() => { delete process.env.MEET_ASSISTANT_STT_FORMAT; });
    expect(sent).toEqual(new Set(["en"]));
    expect(result.transcript!.language).toBe("en");
  });
});

describe("fillers and the captions' language", () => {
  // Anna (source-1) says only a filler each time: 1.5 s every 10 s from 3 s on. Meet's captions channel runs through the
  // call with other words: `captions(k)`, a caption every 2 s (none where it gives null), of Anna's device unless `by(k)`
  // names another. A filler no caption confirms is dropped, but only captions in the call's language can confirm
  // anything: an English call whose captions come in Russian (Meet's own CC language) keeps its real "Thank you." In
  // each of Anna's turns a device nobody named captions `unnamed`, and the user's own device (the page marks it) `own`.
  // `spare` comes from the user's other device, which the page did not mark: its revisions come 1-1.5 s after the
  // user's words (0.5-2 s every 10 s), which is how selfUnnamedDevices knows it, and fall in Anna's turn.
  const ANNA = "spaces/s/devices/2", OTHER = "spaces/s/devices/3", USER = "spaces/s/devices/1", SPARE = "spaces/s/devices/4";
  type FillerOpts = { said?: string; unnamed?: string; own?: string; spare?: string; by?: (k: number) => string };
  type Fillers = { dropped: number; otherLanguage: number; unnamed: number };
  async function fillerCall(language: "ru" | "en", captions: string | ((k: number) => string | null), opts: FillerOpts = {}):
    Promise<{ dropped: { text: string; start: number }[]; fillers: Fillers }> {
    const dir = makeCall();
    const said = opts.said ?? "Thank you.";
    const textAt = typeof captions === "string" ? () => captions : captions;
    const by = opts.by ?? (() => ANNA);
    const item = (d: string, u: number, x: string, t: number, v = 1) => ({ page: PAGE, t, name: "meet.captions", data: { items: [{ s: "meet", d, u, v, x, f: 1, t }] } });
    const turns = Array.from({ length: CALL_S / 10 }, (_, j) => T0 + 10_000 * j);
    const inTurns = turns.map((t) => t + 4500);
    const spare = opts.spare;
    const lines = [
      { page: PAGE, t: T0, name: "meet.device", data: { d: ANNA, name: "Anna Test", state: 1 } },
      { page: PAGE, t: T0, name: "roster", data: { names: ["Anna Test"], self: USER } },
      { page: PAGE, t: T0, name: "meet.captions_sub", data: { state: "live", label: "captions_v2", id: 125, sub: 1 } },
      ...Array.from({ length: CALL_S / 2 }, (_, k) => textAt(k)).flatMap((x, k) => (x === null ? [] : [item(by(k), k, x, T0 + k * 2000)])),
      ...(opts.unnamed === undefined ? [] : inTurns.map((t, j) => item(OTHER, 1000 + j, opts.unnamed!, t))),
      ...(opts.own === undefined ? [] : inTurns.map((t, j) => item(USER, 2000 + j, opts.own!, t))),
      ...(spare === undefined ? [] : turns.flatMap((t, j) => [item(SPARE, 3000 + j, spare.slice(0, spare.length >> 1), t + 3000), item(SPARE, 3000 + j, spare, t + 3500, 2)])),
      ...(language === "en" ? [{ page: PAGE, t: T0, name: "call.language", data: { language: "en" } }] : []),
    ].sort((a, b) => a.t - b.t);
    writeFileSync(join(dir, "events.jsonl"), `${readFileSync(join(dir, "events.jsonl"), "utf8")}${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    const filler = (pcm: Int16Array): SttResponse => {
      const r = fakeResponse(pcm);
      const segments = r.segments.map((seg) => ({ ...seg, text: ` ${said}` }));
      const parts = said.split(" ");
      const words = segments.flatMap((seg) => parts.map((w, i) => {
        const step = (seg.end - seg.start) / parts.length;
        return { start: seg.start + i * step, end: seg.start + (i + 1) * step, word: ` ${w}` };
      }));
      return { ...r, text: segments.map((seg) => seg.text).join(""), segments, words };
    };
    const { result } = await run(dir, { transcribe: async (pcm) => (channelOf(pcm) === "source-1" ? filler(pcm) : fakeResponse(pcm)) });
    const dropped = (result.debug.dropped as { text: string; start: number; reason: string }[])
      .filter((d) => d.reason === "filler_without_caption").map((d) => ({ text: d.text, start: d.start }));
    return { dropped, fillers: result.debug.fillers as Fillers };
  }
  const droppedFillers = async (...args: Parameters<typeof fillerCall>) => (await fillerCall(...args)).dropped;

  test("a Russian call drops the unconfirmed filler, as measured", async () => {
    expect((await droppedFillers("ru", "добрый день коллеги")).length).toBeGreaterThan(0);
  });

  test("an English call keeps its fillers when the captions are not in English", async () => {
    expect(await droppedFillers("en", "добрый день коллеги")).toEqual([]);
  });

  test("an English call with English captions drops a filler they do not confirm", async () => {
    expect((await droppedFillers("en", "good morning everyone")).length).toBeGreaterThan(0);
  });

  // Meet's CC switched on in English late in a Russian call: from then on the captions of Russian speech come in
  // English, while most of the call's captions are still Russian.
  const englishLate = (k: number) => (k < 36 ? "добрый день коллеги" : "good morning everyone");

  test("the language is judged around each filler: where the captions came in another language, a filler stays", async () => {
    const dropped = await droppedFillers("ru", englishLate, { said: "Спасибо." });
    expect(dropped.length).toBeGreaterThan(3); // the Russian stretch's still go
    expect(dropped.filter((d) => d.start > 75)).toEqual([]);
  });

  test("an English call drops the unconfirmed fillers where its captions came in English, though most came in Russian", async () => {
    const dropped = await droppedFillers("en", englishLate);
    expect(dropped.filter((d) => d.start > 75).length).toBeGreaterThan(3);
    expect(dropped.filter((d) => d.start < 60)).toEqual([]);
  });

  // Our own subscription asks in the call's language, so captions in another come only while Meet's own CC is on in it:
  // a stretch that starts and ends, often short, and at any density.
  const RU = "добрый день коллеги", EN = "good morning everyone";

  test("a stretch of Meet's CC in another language in the middle of the call keeps the fillers inside it", async () => {
    // 60-80 s in English: the two fillers inside it stay, every other goes.
    const { dropped, fillers } = await fillerCall("ru", (k) => (k >= 30 && k < 40 ? EN : RU), { said: "Спасибо." });
    expect(dropped.filter((d) => d.start > 58 && d.start < 80)).toEqual([]);
    expect(dropped.length).toBe(10);
    expect(fillers).toEqual({ dropped: 10, otherLanguage: 2, unnamed: 0 });
    // Captioned a third as densely as the Russian around it: 3.5 s and 13.5 s into it too.
    const sparse = await droppedFillers("ru", (k) => (k >= 30 && k < 40 ? (k % 3 === 0 ? EN : null) : RU), { said: "Спасибо." });
    expect(sparse.filter((d) => d.start > 58 && d.start < 80)).toEqual([]);
    expect(sparse.length).toBe(10);
  });

  test("a switch to another language shortly before the call ends keeps the goodbye", async () => {
    const dropped = await droppedFillers("ru", (k) => (k >= 55 ? EN : RU), { said: "Спасибо." });
    expect(dropped.filter((d) => d.start > 105)).toEqual([]);
    expect(dropped.length).toBe(11);
  });

  test("Meet's CC in another language for the rest of the call, captioning little but the fillers, keeps them", async () => {
    // Russian captions for 24 s, then only Meet's English take on each "Спасибо." (as the auditor measured it).
    const dropped = await droppedFillers("ru", (k) => (k < 12 ? RU : k % 5 === 2 ? "spa see bah" : null), { said: "Спасибо." });
    expect(dropped.filter((d) => d.start > 25)).toEqual([]);
    expect(dropped.filter((d) => d.start < 20).length).toBe(2);
  });

  test("Russian captions with a few Latin words in them still drop the fillers they do not confirm", async () => {
    expect((await droppedFillers("ru", "коллеги откройте тикет jira api", { said: "Спасибо." })).length).toBe(12);
  });

  test("the language around a filler is read from any device's captions, the user's own and nobody's too", async () => {
    // Anna's captions stop at 60 s, when Meet's CC goes on in English; from then on only another device's come.
    for (const d of [OTHER, USER]) {
      const dropped = await droppedFillers("ru", (k) => (k < 30 ? RU : EN), { said: "Спасибо.", by: (k) => (k < 30 ? ANNA : d) });
      expect(dropped.filter((f) => f.start > 60)).toEqual([]);
      expect(dropped.length).toBe(6);
    }
  });

  test("a filler with only a few caption words around it is judged by the call's captions: a stray Latin word keeps none", async () => {
    // Russian captions for 30 s, then a lone "ok" every 20 s.
    const dropped = await droppedFillers("ru", (k) => (k < 15 ? "добрый день коллеги" : k % 10 === 0 ? "ok" : null), { said: "Спасибо." });
    expect(dropped.filter((d) => d.start > 60).length).toBeGreaterThan(3);
  });

  test("a device nobody could name confirms the filler its captions carry", async () => {
    const { dropped, fillers } = await fillerCall("ru", "добрый день коллеги", { said: "Спасибо.", unnamed: "Спасибо" });
    expect(dropped).toEqual([]);
    expect(fillers).toEqual({ dropped: 0, otherLanguage: 0, unnamed: 12 });
  });

  test("the user's own captions never confirm a remote filler", async () => {
    expect((await droppedFillers("ru", "добрый день коллеги", { said: "Спасибо.", own: "Спасибо" })).length).toBeGreaterThan(3);
  });

  test("nor do those of a device of the user's that the page did not mark", async () => {
    expect((await droppedFillers("ru", "добрый день коллеги", { said: "Спасибо.", spare: "Спасибо" })).length).toBe(12);
  });
});

describe("zero batches", () => {
  test("stored as index lines they give the same channel audio, cache keys and transcript", async () => {
    const bytes = makeCall({ zero: "bytes" });
    const index = makeCall({ zero: "index" });
    const zeroLines = readFileSync(join(index, "self-1.jsonl"), "utf8").split("\n").filter((l) => l.includes('"zero":true')).length;
    expect(zeroLines).toBeGreaterThan(30);
    expect(readFileSync(join(index, "source-2.jsonl"), "utf8").split("\n").filter((l) => l.includes('"zero":true')).length).toBe(3);
    expect(statSync(join(index, "self-1.pcm")).size).toBeLessThan(statSync(join(bytes, "self-1.pcm")).size / 3);
    const start = T0 - 500, end = T0 + CALL_S * 1000;
    const byKey = (dir: string) => new Map(loadStreams(dir).map((s) => [s.key, s]));
    const a = byKey(bytes), b = byKey(index);
    for (const key of Object.keys(VOICES)) {
      const pa = channelPcm(bytes, [a.get(key)!], start, end), pb = channelPcm(index, [b.get(key)!], start, end);
      expect(Buffer.compare(Buffer.from(pa.buffer), Buffer.from(pb.buffer))).toBe(0);
    }
    const ra = await run(bytes), rb = await run(index);
    expect(view(ra.result)).toBe(view(reference));
    expect(view(rb.result)).toBe(view(reference));
    expect(cacheFiles(index)).toEqual(cacheFiles(bytes));
  });

  test("a muted self stream works with an empty .pcm and with no .pcm at all", async () => {
    const bytes = makeCall({ selfMuted: true, zero: "bytes" });
    const empty = makeCall({ selfMuted: true, zero: "index" });
    const none = makeCall({ selfMuted: true, zero: "index-no-pcm" });
    expect(statSync(join(empty, "self-1.pcm")).size).toBe(0);
    expect(existsSync(join(none, "self-1.pcm"))).toBe(false);
    const results = await Promise.all([bytes, empty, none].map((d) => run(d)));
    expect(results[0]!.result.status).toBe("published");
    expect(results[0]!.result.usedStreams).toEqual(["self-1", "source-1", "source-2", "source-3"]);
    expect(results[0]!.result.transcript!.turns.some((t) => t.stream === "self")).toBe(false);
    expect(view(results[1]!.result)).toBe(view(results[0]!.result));
    expect(view(results[2]!.result)).toBe(view(results[0]!.result));
    expect(cacheFiles(none)).toEqual(cacheFiles(bytes));
  });
});

describe("pruned audio", () => {
  test("without the unused streams' audio the transcript is the same; without a used stream's the error names it", async () => {
    const dir = makeCall({ extras: true, zero: "index" });
    const first = (await run(dir)).result;
    expect(first.usedStreams).toEqual(["self-1", "source-1", "source-2", "source-3"]);
    expect(first.debug.channelNotes).toEqual(["source-4 duplicates source-1", "mix-1 skipped, sources cover 1.00 of it"]);
    // What the transcript read from another stream (nothing of these that arrives late is missing from it); not the
    // silent slot, whose voice, should any arrive late, no other stream carried.
    expect(first.debug.coveredStreams).toEqual(["mix-1", "source-4"]);
    expect(first.transcript!.turns).toEqual(reference.transcript!.turns);
    for (const key of ["source-4", "source-5", "mix-1"]) unlinkSync(join(dir, `${key}.pcm`));
    const again = (await run(dir, { transcribe: noProvider })).result;
    expect(view(again)).toBe(view(first));
    unlinkSync(join(dir, "source-2.pcm"));
    await expect(run(dir, { transcribe: noProvider })).rejects.toThrow("audio of source-2 is missing: pruned or deleted");
    // Found before anything is sent: no request is paid for the channels that come first.
    rmSync(join(dir, "stt-cache"), { recursive: true });
    let calls = 0;
    await expect(run(dir, { transcribe: async (pcm) => { calls++; return fakeResponse(pcm); } })).rejects.toThrow("audio of source-2 is missing");
    expect(calls).toBe(0);
  });
});

describe("speaker mixes", () => {
  // No source stream carries the voices (Meet decodes them itself, the case where the mix is the remote channel), and
  // Meet replaces its speaker AudioContext halfway (a new output device): mix-1 holds the first minute, mix-4 the rest.
  function mixCall(): string {
    const dir = join(root, `call-${++dirs}`);
    cpSync(join(root, "empty"), dir, { recursive: true });
    const n = CALL_S * SR, half = n / 2;
    writeStream(dir, "self-1", speak(new Int16Array(n), "self-1"), "index");
    const heard = new Int16Array(n);
    for (const key of ["source-1", "source-2", "source-3"] as const) {
      const voice = speak(new Int16Array(n), key);
      for (let i = 0; i < n; i++) heard[i] = heard[i]! + voice[i]!;
    }
    writeStream(dir, "mix-1", heard.subarray(0, half), "index");
    writeStream(dir, "mix-4", heard.subarray(half), "index", T0 + (half / SR) * 1000);
    return dir;
  }

  test("a speaker context replaced mid-call: both halves are transcribed, as one remote channel", async () => {
    const { result } = await run(mixCall());
    expect(result.usedStreams).toEqual(["self-1", "mix-1", "mix-4"]);
    expect(result.debug.channelNotes).toEqual(["mix-1+mix-4 used (source coverage 0.00)"]);
    expect(result.debug.coveredStreams).toEqual([]);
    const remote = result.transcript!.turns.filter((t) => t.stream !== "self");
    expect(new Set(remote.map((t) => t.stream))).toEqual(new Set(["mix-1"]));
    // One turn per round of the three voices, in both minutes (before, only the last mix was transcribed and the first
    // minute's remote speech was lost).
    expect(remote.map((t) => Math.floor(t.startTime / 10))).toEqual(Array.from({ length: CALL_S / 10 }, (_, i) => i));
  });

  test("with the mixes chosen, every per-person stream is covered by them, a silent one too", async () => {
    const dir = mixCall();
    writeStream(dir, "source-7", noise(7, CALL_S * SR, 3), "index"); // a slot Meet never played through
    const { result } = await run(dir);
    expect(result.usedStreams).toEqual(["self-1", "mix-1", "mix-4"]);
    expect(result.debug.coveredStreams).toEqual(["source-7"]);
  });

  test("a call finished again after its unused audio was deleted chooses among the streams it still has", async () => {
    const dir = mixCall();
    // Finished by a version that transcribed only the last mix: mix-1's audio was deleted as unused.
    unlinkSync(join(dir, "mix-1.pcm"));
    writeFileSync(join(dir, "audio-pruned.json"), JSON.stringify({ at: "2026-09-23T15:00:00.000Z", streams: ["mix-1"], bytes: 1 }));
    const { result } = await run(dir);
    expect(result.status).toBe("published");
    expect(result.usedStreams).toEqual(["self-1", "mix-4"]);
    // Audio gone with no record of it being pruned is still an error that names the stream.
    rmSync(join(dir, "audio-pruned.json"));
    await expect(run(dir, { transcribe: noProvider })).rejects.toThrow("audio of mix-1 is missing: pruned or deleted");
  });

  test("the record of pruned audio outlives every later finish, and audio put back is read again", async () => {
    const dir = mixCall();
    const mix1 = readFileSync(join(dir, "mix-1.pcm"));
    unlinkSync(join(dir, "mix-1.pcm"));
    writeFileSync(join(dir, "audio-pruned.json"), JSON.stringify({ at: "2026-09-23T15:00:00.000Z", streams: ["mix-1"], bytes: mix1.length }));
    // Finished again by hand: published, then pruned as record() does (nothing is left to delete).
    const first = (await run(dir)).result;
    expect(first.usedStreams).toEqual(["self-1", "mix-4"]);
    expect(pruneUnused(dir, first.usedStreams, Date.now()).streams).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, "audio-pruned.json"), "utf8"))).toMatchObject({ streams: ["mix-1"], bytes: mix1.length });
    // Before, that prune wrote an empty record, and every later finish failed on mix-1's missing audio.
    const second = (await run(dir, { transcribe: noProvider })).result; // the same requests: all cached
    expect(second.status).toBe("published");
    expect(second.usedStreams).toEqual(["self-1", "mix-4"]);
    // mix-1's audio put back by hand: it is a candidate again, and a prune after that no longer lists it.
    writeFileSync(join(dir, "mix-1.pcm"), mix1);
    const restored = (await run(dir)).result;
    expect(restored.usedStreams).toEqual(["self-1", "mix-1", "mix-4"]);
    pruneUnused(dir, restored.usedStreams, Date.now());
    expect(JSON.parse(readFileSync(join(dir, "audio-pruned.json"), "utf8")).streams).toEqual([]);
  });
});

describe("the user's shared audio", () => {
  // A 1:1 call (the roster names one other person) in which the user presents a tab playing a video with sound. The
  // extension reads the shared audio from its own sender as a `source` stream marked `share` on every batch; the
  // microphone hears the video from the speakers too, more quietly. Before, the extension sent it as a second self
  // stream, summed with the microphone: the video's words were the user's.
  const VIDEO = "В этом ролике мы покажем новый релиз.";
  const ANNA = "Анна спрашивает про сроки запуска.";
  const BORIS = "Борис отвечает, что сервер готов.";
  const SELF = "Я отвечаю, что всё идёт по плану.";
  // One segment per stretch of voice, its text by how loud it is (the stretch's peak).
  const byPeak = (text: (peak: number) => string) => async (audio: Int16Array): Promise<SttResponse> => {
    const F = 320;
    const segments: RawSegment[] = [];
    let first = -1, last = -1, loudest = 0;
    const push = () => segments.push({ start: (first * F) / SR, end: ((last + 1) * F) / SR, text: ` ${text(loudest)}`, avg_logprob: -0.2 });
    for (let f = 0; (f + 1) * F <= audio.length; f++) {
      let peak = 0;
      for (let i = f * F; i < (f + 1) * F; i++) peak = Math.max(peak, Math.abs(audio[i]!));
      if (peak > 500) {
        if (first < 0) [first, loudest] = [f, 0];
        last = f;
        loudest = Math.max(loudest, peak);
      } else if (first >= 0 && f - last > 5) {
        push();
        first = -1;
      }
    }
    if (first >= 0) push();
    return { text: segments.map((s) => s.text).join(""), language: "ru", segments, words: [], requestId: null };
  };
  // The video (7000) and its echo in the microphone (1400), Anna (5000), the user (3000).
  const byLoudness = byPeak((peak) => (peak > 6000 || peak < 2000 ? VIDEO : peak > 4000 ? ANNA : SELF));
  // A call with the user and `names`, its streams as the service stores them (`true`: marked `share`).
  function callWith(names: string[], streams: [key: string, pcm: Int16Array, share?: boolean][]): string {
    const dir = join(root, `call-${++dirs}`);
    mkdirSync(dir);
    const call = [
      { page: PAGE, t: T0 - 500, name: "call.joined", data: { type: "call.joined", t: T0 - 500, code: "abc-defg-hij", title: "Meet – Demo", selfName: "Vadim Test" } },
      { page: PAGE, t: T0 - 400, name: "roster", data: { type: "roster", t: T0 - 400, names: ["Vadim Test", ...names] } },
    ];
    writeFileSync(join(dir, "events.jsonl"), `${call.map((e) => JSON.stringify(e)).join("\n")}\n`);
    for (const [key, pcm, share] of streams) writeStream(dir, key, pcm, "index", T0, share === true ? { share } : {});
    return dir;
  }
  function shareCall(): string {
    const n = CALL_S * SR;
    const video = speak(noise(2, n, 3), "source-2");
    const mic = speak(new Int16Array(n), "self-1");
    for (let i = 0; i < n; i++) mic[i] = mic[i]! + Math.round(video[i]! * 0.2);
    return callWith(["Anna Test"], [["self-1", mic], ["source-1", speak(noise(1, n, 3), "source-1")], ["source-2", video, true]]);
  }
  // A voiced stretch of [from, to) seconds into the call at `amp`, added to `x`.
  const tone = (x: Int16Array, from: number, to: number, amp: number, hz: number): Int16Array => {
    for (let i = Math.round(from * SR); i < Math.round(to * SR); i++) {
      x[i] = x[i]! + Math.round(amp * Math.sin((2 * Math.PI * hz * i) / SR) * (0.6 + 0.4 * Math.sin((2 * Math.PI * 3 * i) / SR)));
    }
    return x;
  };
  // A narrated video: three sentences in turn, 3 s each with 0.5 s pauses from 10 s to 100 s, told apart by loudness
  // (6000, 7000, 8000). Only the third has the letters of a "Да." in it.
  const NARRATION = ["В этом ролике мы покажем новый релиз.", "Сначала посмотрим на главный экран.", "Когда данные загружены, давайте откроем отчёт."];
  const YES = "Да.";
  const narration = (): Int16Array => {
    const x = noise(2, CALL_S * SR, 3);
    for (let k = 0; 10 + k * 3.5 + 3 <= 100; k++) tone(x, 10 + k * 3.5, 13 + k * 3.5, [6000, 7000, 8000][k % 3]!, 130 + k);
    return x;
  };
  const narrated = (text: (peak: number) => string) => byPeak((peak) => (peak > 7500 ? NARRATION[2]! : peak > 6500 ? NARRATION[1]! : peak > 5500 ? NARRATION[0]! : text(peak)));
  const said = (result: PipelineResult, name: string) => [...new Set(result.transcript!.turns.filter((u) => u.speakerName === name).map((u) => u.text))];

  test("is transcribed as a channel of its own under Presentation: never the user's words, nor the other participant's", async () => {
    const { result } = await run(shareCall(), { transcribe: byLoudness });
    expect(result.status).toBe("published");
    const t = result.transcript!;
    const said = (name: string) => [...new Set(t.turns.filter((u) => u.speakerName === name).map((u) => u.text))];
    // The only other person in the call is never the video, whatever the roster offers; the microphone's echo of it is
    // dropped: the user said only what the user said.
    expect(said("Anna Test")).toEqual([ANNA]);
    expect(said("Vadim Test")).toEqual([SELF]);
    expect(said("Presentation")).toEqual([VIDEO]);
    expect(new Set(t.turns.filter((u) => u.speakerName === "Presentation").map((u) => `${u.stream} ${u.via}`))).toEqual(new Set(["share share"]));
    expect(result.usedStreams).toEqual(["self-1", "source-1", "source-2"]);
    expect((result.debug.streams as { key: string; kind: string }[]).map((s) => `${s.key} ${s.kind}`).sort()).toEqual(["self-1 self", "source-1 source", "source-2 share"]);
    expect((result.debug.channels as { channel: string; kind: string }[]).map((c) => `${c.channel} ${c.kind}`)).toEqual(["self self", "source-1 remote", "share share"]);
    expect(t.turns.filter((u) => u.speakerName === "Presentation").map((u) => Math.floor(u.startTime / 10))).toEqual(Array.from({ length: CALL_S / 10 }, (_, i) => i));
    // A label, not a person: in the speakers, never among the participants.
    expect(t.speakers.map((s) => s.name)).toContain("Presentation");
    expect(t.participants.map((p) => p.name)).toEqual(["Vadim Test", "Anna Test"]);
  });

  test("a screen's system audio carrying the call: what the remote channels say is theirs, however short the pauses", async () => {
    // Anna and Boris take turns with 1 s pauses; the shared screen's system audio plays both of them. Merged first, the
    // shared audio's segments were one turn of the whole conversation, which no remote turn covered.
    const n = CALL_S * SR;
    const anna = noise(1, n, 3), boris = noise(3, n, 3), system = noise(2, n, 3);
    for (let k = 0; k < 12; k++) {
      const [voice, amp] = k % 2 === 0 ? [anna, 5000] as const : [boris, 9000] as const;
      tone(voice, 5 + k * 4, 8 + k * 4, amp, 150 + 10 * k);
      tone(system, 5 + k * 4, 8 + k * 4, amp, 150 + 10 * k);
    }
    const dir = callWith(["Anna Test", "Boris Test"], [["self-1", new Int16Array(n)], ["source-1", anna], ["source-3", boris], ["source-2", system, true]]);
    const { result } = await run(dir, { transcribe: byPeak((peak) => (peak > 7000 ? BORIS : ANNA)) });
    expect(result.status).toBe("published");
    expect(said(result, "Presentation")).toEqual([]);
    expect(result.transcript!.turns.map((u) => `${u.stream} ${u.text}`)).toEqual(Array.from({ length: 12 }, (_, k) => (k % 2 === 0 ? `source-1 ${ANNA}` : `source-3 ${BORIS}`)));
  });

  test("a short reply of the user's while a narrated video plays is the user's, whatever else the video says", async () => {
    // The user (with headphones: no echo) says "Да." during the first sentence; Anna talks after the video.
    const n = CALL_S * SR;
    const dir = callWith(["Anna Test"], [
      ["self-1", tone(new Int16Array(n), 11, 12, 3000, 200)], ["source-1", tone(noise(1, n, 3), 105, 108, 5000, 180)], ["source-2", narration(), true],
    ]);
    const { result } = await run(dir, { transcribe: narrated((peak) => (peak > 4000 ? ANNA : YES)) });
    expect(said(result, "Vadim Test")).toEqual([YES]);
    expect(said(result, "Anna Test")).toEqual([ANNA]);
    const presented = said(result, "Presentation");
    expect(presented.length).toBe(1);
    for (const sentence of NARRATION) expect(presented[0]).toContain(sentence);
  });

  test("the video summed into the user's own stream (Meet sent a track it made of it): every stretch of it is echo of the shared audio", async () => {
    // The self channel carries the narration at full level, merged into one turn of 90 s; no single segment of the
    // shared audio covers it, all of them together do. What the user says after the video stays the user's.
    const n = CALL_S * SR;
    const video = narration();
    const dir = callWith(["Anna Test"], [
      ["self-1", tone(new Int16Array(n), 104, 107, 3000, 200)], ["self-3", video.slice()], ["source-1", tone(noise(1, n, 3), 110, 113, 5000, 180)],
      ["source-2", video, true],
    ]);
    const { result } = await run(dir, { transcribe: narrated((peak) => (peak > 4000 ? ANNA : SELF)) });
    expect(said(result, "Vadim Test")).toEqual([SELF]);
    expect(said(result, "Anna Test")).toEqual([ANNA]);
    expect(said(result, "Presentation").length).toBe(1);
    expect(result.usedStreams).toEqual(["self-1", "self-3", "source-1", "source-2"]);
  });
});

describe("the call's end", () => {
  // A stream as ingest stores it, batch by batch: `null` is a batch of digital silence (its index line alone), else a
  // voiced tone in the first 1.5 s of the batch.
  function writeTimed(dir: string, key: string, batches: [number, boolean][], hz = 150, amp = 6000): void {
    const kind = key.replace(/-\d+$/u, "");
    const lines: string[] = [];
    const chunks: Buffer[] = [];
    let offset = 0;
    batches.forEach(([t0, voiced], seq) => {
      const meta = { type: "pcm", page: PAGE, key, kind, seq, sampleRate: SR, t0, samples: 2 * SR, offset };
      if (!voiced) {
        lines.push(JSON.stringify({ ...meta, rms: Array(20).fill(0), zero: true }));
        return;
      }
      const pcm = new Int16Array(2 * SR);
      const pitch = hz + (seq % 7) * 3; // every utterance a little different
      for (let i = 0; i < 1.5 * SR; i++) pcm[i] = Math.round(amp * Math.sin((2 * Math.PI * pitch * i) / SR) * (0.6 + 0.4 * Math.sin((2 * Math.PI * 3 * i) / SR)));
      lines.push(JSON.stringify({ ...meta, rms: Array.from({ length: 20 }, (_, w) => (w < 15 ? 0.1 : 0)) }));
      chunks.push(Buffer.from(pcm.buffer));
      offset += pcm.byteLength;
    });
    writeFileSync(join(dir, `${key}.jsonl`), `${lines.join("\n")}\n`);
    writeFileSync(join(dir, `${key}.pcm`), Buffer.concat(chunks));
  }
  // Batches every 2 s over [from, to) seconds after T0.
  const every2s = (from: number, to: number, voiced: boolean): [number, boolean][] =>
    Array.from({ length: Math.ceil((to - from) / 2) }, (_, k) => [T0 + (from + 2 * k) * 1000, voiced]);
  const ev = (t: number, name: string, data: Record<string, unknown> = {}) => ({ page: PAGE, t, name, data });
  function callWith(name: string, evs: object[], streams: Record<string, [number, boolean][]>): string {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "events.jsonl"), `${evs.map((e) => JSON.stringify(e)).join("\n")}\n`);
    for (const [key, batches] of Object.entries(streams)) writeTimed(dir, key, batches, key.startsWith("self") ? 140 : 190);
    return dir;
  }
  const joinedAt = (t: number, extra: Record<string, unknown> = {}) => ev(t, "call.joined", { code: "abc-defg-hij", title: "Meet – Weekly sync", selfName: "Vadim Test", ...extra });

  test("a Rejoin in the same tab takes the leave before it back: what follows is transcribed, up to the next leave or pause", async () => {
    // Found in the audit 2026-09-29: a Leave clicked by accident, Rejoin within the grace, and 45 minutes of the call
    // that ended without a new call.ended were cut off at the first Leave.
    const self = [...every2s(0, 60, true), ...every2s(60, 76, false), ...every2s(76, 300, true), ...every2s(300, 400, false)];
    const rejoined = [joinedAt(T0), ev(T0 + 60_000, "call.ended", { reason: "user" }), joinedAt(T0 + 75_000)];
    const cases: [string, object[], number, string][] = [
      ["no end", rejoined, T0 + 298_000 + 1_500 + 60_000, "last_activity"], // a minute after the last voice
      ["paused", [...rejoined, ev(T0 + 320_000, "capture.stopped", { reason: "user" })], T0 + 325_000, "leave"],
      ["left", [...rejoined, ev(T0 + 320_000, "call.ended", { reason: "user" })], T0 + 325_000, "leave"],
      ["resumed", [joinedAt(T0), ev(T0 + 60_000, "capture.stopped"), joinedAt(T0 + 75_000, { resumed: true })], T0 + 359_500, "last_activity"],
    ];
    for (const [name, evs, end, by] of cases) {
      const { result } = await run(callWith(`rejoin-${name}`, evs, { "self-1": self }));
      expect([name, result.debug.callEndMs, (result.debug.callEnd as { by: string }).by]).toEqual([name, end, by]);
      expect([name, result.transcript!.turns.at(-1)!.endTime > 290]).toEqual([name, true]);
    }
    // A leave that stands still ends the call there.
    const { result } = await run(callWith("rejoin-none", [joinedAt(T0), ev(T0 + 60_000, "call.ended")], { "self-1": self }));
    expect([result.debug.callEndMs, (result.debug.callEnd as { by: string }).by]).toEqual([T0 + 65_000, "leave"]);
    expect(result.transcript!.turns.at(-1)!.endTime).toBeLessThan(65);
  });

  test("a part cut at a long hole picks its channels from what its own stretch heard, not the parts after it", async () => {
    // Found in review 2026-09-29: Friday's remote voice only on mix-1, a 16 h hole, Monday on source-2 and mix-1. Chosen
    // from the whole directory, the sources covered the mixes, Friday's part took the silent source and came out empty.
    const monday = 16 * 3600;
    const evs = [joinedAt(T0), joinedAt(T0 + monday * 1000), ev(T0 + (monday + 125) * 1000, "call.ended", { reason: "user" })];
    const dir = callWith("cut-channels", evs, {
      "self-1": [...every2s(0, 30, false), ...every2s(monday, monday + 120, false)],
      "source-2": [...every2s(0, 30, false), ...every2s(monday, monday + 120, true)],
      "mix-1": [...every2s(0, 30, true), ...every2s(monday, monday + 120, true)],
    });
    const { result } = await run(dir);
    expect((result.debug.callEnd as { by: string }).by).toBe("page_gap");
    expect(result.usedStreams).toContain("mix-1");
    expect(result.transcript!.turns.length).toBeGreaterThan(0);
  });

  test("a call closed for silence ends a minute after its last voice, not at the silence the tab sent until then", async () => {
    const { result } = await run(callWith("silence", [joinedAt(T0)], { "self-1": [...every2s(0, 60, true), ...every2s(60, 780, false)] }));
    expect(result.debug.callEndMs).toBe(T0 + 58_000 + 1_500 + 60_000);
    expect(result.transcript!.duration).toBe(2);
  });

  test("a call left or paused more than ten minutes into a silence ends a minute after its last voice all the same", async () => {
    // Found in review 2026-09-29: held open through a break its tab was in the call for (finish.ts IN_CALL_SILENT_MS),
    // a call that ended with a Leave in the silence took the silence up to it into its channels and its duration.
    const quiet = [...every2s(0, 60, true), ...every2s(60, 720, false)];
    for (const name of ["call.ended", "capture.stopped"]) {
      const { result } = await run(callWith(`long-silence-${name}`, [joinedAt(T0), ev(T0 + 720_000, name, { reason: "user" })], { "self-1": quiet }));
      expect([name, result.debug.callEndMs, (result.debug.callEnd as { by: string }).by, result.transcript!.duration]).toEqual([name, T0 + 58_000 + 1_500 + 60_000, "last_activity", 2]);
    }
    // Left sooner: the call ends at the Leave, as ever.
    const { result } = await run(callWith("short-silence-left", [joinedAt(T0), ev(T0 + 600_000, "call.ended", { reason: "user" })], { "self-1": [...every2s(0, 60, true), ...every2s(60, 620, false)] }));
    expect([result.debug.callEndMs, (result.debug.callEnd as { by: string }).by, result.transcript!.duration]).toEqual([T0 + 605_000, "leave", 10]);
  });

  test("a laptop asleep in a call: the call ends where every stream fell silent, not at the wake, and the sleep is never laid out", async () => {
    // Found in the audit 2026-09-29: the lid closed in a call; on waking each stream sent what it had buffered, dated
    // at the wake (the page's performance clock stood still), then silence and a leave. The call spanned the sleep:
    // 14 hours of zeros per channel overnight, RangeError: Out of memory after a weekend, a call failed for good.
    const wake = 2 * 3600; // s after T0
    const evs = [joinedAt(T0 - 500), ev(T0 - 400, "roster", { names: ["Vadim Test", "Anna Test"] }), ev(T0 + (wake + 25) * 1000, "call.ended", { reason: "control_gone" })];
    const woken = (voiced: boolean) => [[T0 + wake * 1000, voiced] as [number, boolean], ...every2s(wake + 2, wake + 22, false)];
    const dir = callWith("sleep", evs, {
      "self-1": [...every2s(0, 60, true), ...woken(true)],
      "source-2": [...every2s(0, 60, false), ...woken(true)],
    });
    const { result, logs } = await run(dir);
    expect(result.debug.callEndMs).toBe(T0 + 60_000);
    expect(result.debug.callEnd).toMatchObject({ by: "page_gap", gap: [T0 + 60_000, T0 + wake * 1000] });
    expect(result.transcript!.duration).toBe(1);
    expect(result.transcript!.turns.length).toBeGreaterThan(0);
    expect(result.transcript!.turns.every((t) => t.endTime <= 61)).toBe(true);
    expect(logs.some((l) => l.includes("no stream sent anything for 119 min"))).toBe(true);
    expect(result.next).toBeNull();
  });

  test("a call rejoined after a night asleep: this part ends at the sleep and says where the next one starts", async () => {
    const wake = 16 * 3600; // s after T0
    const evs = [joinedAt(T0), ev(T0 + (wake + 5) * 1000, "call.ended", { reason: "control_gone" }), joinedAt(T0 + (wake + 20) * 1000), ev(T0 + (wake + 80) * 1000, "call.ended", { reason: "user" })];
    const dir = callWith("rejoined-after-night", evs, {
      "self-1": [...every2s(0, 60, true), [T0 + wake * 1000, true], ...every2s(wake + 2, wake + 80, false)],
      "source-2": [...every2s(0, 60, false), [T0 + wake * 1000, false], ...every2s(wake + 2, wake + 20, false), ...every2s(wake + 20, wake + 80, true)],
    });
    const { result, logs } = await run(dir);
    const next = { at: T0 + 60_000, from: T0 + (wake + 20) * 1000, byJoin: true };
    expect(result.next).toEqual(next);
    expect(result.debug).toMatchObject({ callEndMs: T0 + 60_000, callEnd: { by: "page_gap", next } });
    expect(result.transcript!.duration).toBe(1);
    expect(result.transcript!.turns.every((t) => t.endTime <= 61 && t.stream === "self")).toBe(true);
    expect(logs).toContain(`the call ends at ${new Date(T0 + 60_000).toISOString()}: no stream sent anything for 959 min after it (the laptop slept); it goes on as the next part from ${new Date(next.from).toISOString()}`);
  });

  test("a call left before a night asleep and rejoined after it ends at its leave, not where the lid closed", async () => {
    // Found in review 2026-09-29: Leave, the tab left open on Meet's "you left" screen for 20 minutes while the call's
    // finish waited (no STT key), the lid closed, a Rejoin on waking: the part was listed 20.5 min long, to the lid.
    const wake = 16 * 3600;
    const evs = [joinedAt(T0), ev(T0 + 30_000, "call.ended", { reason: "user" }), joinedAt(T0 + (wake + 20) * 1000), ev(T0 + (wake + 80) * 1000, "call.ended", { reason: "user" })];
    const dir = callWith("left-before-night", evs, {
      "self-1": [...every2s(0, 30, true), ...every2s(30, 1200, false), ...every2s(wake, wake + 80, false)],
      "source-2": [...every2s(0, 1200, false), ...every2s(wake, wake + 20, false), ...every2s(wake + 20, wake + 80, true)],
    });
    const { result, logs } = await run(dir);
    const next = { at: T0 + 35_000, from: T0 + (wake + 20) * 1000, byJoin: true };
    expect(result.next).toEqual(next);
    expect(result.debug).toMatchObject({ callEndMs: T0 + 35_000, callEnd: { by: "page_gap", gap: [T0 + 1_200_000, T0 + wake * 1000], next } });
    expect(result.transcript!.duration).toBe(1);
    expect(logs).toContain(`the call ends at its leave, ${new Date(T0 + 35_000).toISOString()}: no stream sent anything for 940 min from ${new Date(T0 + 1_200_000).toISOString()} on (the laptop slept); it goes on as the next part from ${new Date(next.from).toISOString()}`);
  });

  test("another meeting joined in the same tab ends the call: its own title, language and people, and that meeting is the next part", async () => {
    // Found in the audit 2026-09-29 (recording-path#5): Meet moves a tab from one meeting to the next without a page
    // load, so the page id stays. Both meetings were one call, under the first one's code with the second one's title
    // and language, and everyone's names.
    const evs = [
      joinedAt(T0 - 500), ev(T0 - 400, "roster", { names: ["Vadim Test", "Anna Test"] }), ev(T0 - 300, "call.language", { language: "en" }),
      ev(T0 + 62_000, "call.ended", { reason: "url" }),
      joinedAt(T0 + 90_000, { code: "xyz-abcd-efg", title: "Meet – Design review" }), ev(T0 + 90_000, "call.language", { language: null }),
      ev(T0 + 91_000, "roster", { names: ["Vadim Test", "Boris Test", "Clara Test"] }), ev(T0 + 95_000, "call.title", { title: "Design review, renamed" }),
    ];
    const streams = {
      "self-1": [...every2s(0, 60, true), ...every2s(60, 200, false)],
      "source-2": [...every2s(0, 90, false), ...every2s(90, 200, true)],
    };
    const { result, logs } = await run(callWith("same-tab", evs, streams));
    const next = { at: T0 + 67_000, from: T0 + 90_000, byJoin: true, newMeeting: true as const };
    expect(result.next).toEqual(next);
    expect(result.debug).toMatchObject({ callEndMs: T0 + 67_000, language: "en", callEnd: { by: "leave", next } });
    const t = result.transcript!;
    expect([t.id, t.title, t.language, t.meetingLink, t.duration]).toEqual([`google-meet-catcher:${PAGE}`, "Weekly sync", "en", "https://meet.google.com/abc-defg-hij", 1]);
    expect(t.participants.map((p) => p.name)).toEqual(["Vadim Test", "Anna Test"]);
    expect(t.turns.every((x) => x.endTime <= 67.5 && x.stream === "self")).toBe(true);
    expect(logs).toContain(`another meeting was joined in the same tab at ${new Date(T0 + 90_000).toISOString()}: the call ends at ${new Date(T0 + 67_000).toISOString()}, and that meeting is a part of its own`);
    // With no leave between them (an event lost), the call ends at that join.
    const noLeave = await run(callWith("same-tab-no-leave", evs.filter((e) => e.name !== "call.ended"), streams));
    expect(noLeave.result.debug).toMatchObject({ callEndMs: T0 + 90_000, callEnd: { by: "new_meeting", next: { ...next, at: T0 + 90_000 } } });
  });

  test("a part the call goes on after chooses its channels by its own audio, not by the next part's", async () => {
    // The first meeting's remote speech came only through the speaker mix; the meeting joined next in the same tab had
    // a playback stream per person, which also covered most of the mix's windows. Judged over the whole directory the
    // mix was skipped as covered, and the first meeting was finished without anything the others said.
    const evs = [joinedAt(T0), ev(T0 + 32_000, "call.ended", { reason: "url" }), joinedAt(T0 + 60_000, { code: "xyz-abcd-efg" }), ev(T0 + 300_000, "call.ended")];
    const { result } = await run(callWith("own-channels", evs, {
      "self-1": every2s(0, 300, false),
      "mix-1": [...every2s(0, 30, true), ...every2s(30, 60, false), ...every2s(60, 300, true)],
      "source-3": every2s(60, 300, true),
    }));
    expect([result.status, result.next?.newMeeting, result.usedStreams]).toEqual(["published", true, ["self-1", "mix-1"]]);
    expect(result.transcript!.turns.length).toBeGreaterThan(0);
    expect(result.transcript!.turns.every((t) => t.stream === "mix-1" && t.endTime <= 37)).toBe(true);
  });

  test("a part's title counts within its meeting, its id within the page", async () => {
    const dir = callWith("meeting-part", [joinedAt(T0)], { "self-1": every2s(0, 30, true) });
    const title = async (extra: Partial<PipelineOptions>) => { const t = (await run(dir, extra)).result.transcript!; return [t.id, t.title]; };
    expect(await title({ part: 2, meetingPart: 1 })).toEqual([`google-meet-catcher:${PAGE}-part2`, "Weekly sync"]);
    expect(await title({ part: 3, meetingPart: 2 })).toEqual([`google-meet-catcher:${PAGE}-part3`, "Weekly sync (part 2)"]);
    expect(await title({ part: 2 })).toEqual([`google-meet-catcher:${PAGE}-part2`, "Weekly sync (part 2)"]);
  });
});

describe("callEnd", () => {
  // Streams in memory: a batch every 2 s over [from, to) seconds after T0, voiced (rms 0.1) or silent.
  const stream = (key: string, ...spans: [number, number, boolean][]): StreamInfo => {
    const batches = spans.flatMap(([from, to, voiced]) => Array.from({ length: Math.ceil((to - from) / 2) }, (_, k) => ({
      page: PAGE, key, kind: key.replace(/-\d+$/u, "") as BatchMeta["kind"], seq: 0, sampleRate: SR, t0: T0 + (from + 2 * k) * 1000, samples: 2 * SR,
      rms: Array(20).fill(voiced ? 0.1 : 0), offset: 0,
    })));
    return { key, kind: batches[0]!.kind, batches, activeWindows: new Set(), firstMs: batches[0]!.t0, lastMs: batches.at(-1)!.t0 + 2000 };
  };
  const joined = { page: PAGE, t: T0, name: "call.joined", data: {} };
  const captionAt = (s: number) => ({ page: PAGE, t: T0 + s * 1000, name: "meet.captions", data: { items: [{ s: "meet", d: "spaces/s/devices/2", u: 1, v: 1, x: "да", t: T0 + s * 1000 }] } });
  const H = 3600;

  test("after a hole with no batch from any stream, only captions or remote voice beyond a chime say the call went on", () => {
    // Before the sleep: 60 s of the call. After it (at 1 h): what each stream had buffered, then a minute of silence.
    const call: [number, number, boolean] = [0, 60, true];
    const woke: [number, number, boolean][] = [[H, H + 2, true], [H + 2, H + 60, false]];
    const at = (streams: StreamInfo[], events: object[] = [joined]) => callEnd(events as never, streams, T0);
    // The microphone's noise after the wake, Meet's chime on the mix: not the call.
    const noise = stream("self-1", call, [H, H + 60, true]);
    const chime = stream("mix-1", [0, 60, false], [H, H + 2, true], [H + 2, H + 4, true], [H + 4, H + 60, false]);
    expect(at([noise, chime])).toMatchObject({ callEndMs: T0 + 60_000, by: "page_gap", gap: [T0 + 60_000, T0 + H * 1000] });
    expect(at([stream("self-1", call, ...woke), stream("source-2", [0, 60, false], ...woke)]).by).toBe("page_gap");
    // Someone spoke after it: a hole shorter than SPLIT_GAP_MS (59 min here) is laid out as silence, in the same part.
    const talk = stream("source-2", [0, 60, false], [H, H + 2, true], [H + 2, H + 10, true], [H + 10, H + 200, false]);
    expect(at([stream("self-1", call, ...woke), talk])).toMatchObject({ callEndMs: T0 + (H + 10 + 60) * 1000, by: "last_activity" });
    expect(at([noise, talk])).toMatchObject({ callEndMs: T0 + (H + 60 + 60) * 1000, by: "last_activity" });
    expect(at([noise, chime], [joined, captionAt(H + 30)])).toMatchObject({ callEndMs: T0 + (H + 60) * 1000, by: "last_activity" });
    // A caption said just before the lid closed, sent on waking (the page sends captions every second), is no sign.
    expect(at([noise, chime], [joined, captionAt(61)])).toMatchObject({ callEndMs: T0 + 60_000, by: "page_gap" });
    // A stream that begins after the hole has no buffer from before it: its first batch counts.
    expect(at([noise, stream("source-7", [H + 20, H + 26, true], [H + 26, H + 60, false])]).by).toBe("last_activity");
    // Unless it is the user's shared tab still playing after the wake: the user's side, like the microphone.
    expect(at([noise, { ...stream("source-7", [H + 20, H + 26, true], [H + 26, H + 60, false]), kind: "share" }]).by).toBe("page_gap");
    // A hole shorter than PAGE_GAP_MS is a pause like any other; the lobby before the join is no hole.
    const pause = PAGE_GAP_MS / 1000 - 4;
    expect(at([stream("self-1", [-H, -H + 2, false], call, [60 + pause, 60 + pause + 30, false])])).toMatchObject({ callEndMs: T0 + 120_000, by: "last_activity" });
  });

  test("a call no stream carried audio in ends at its leave, else a minute after its last caption, whatever its streams did", () => {
    const ended = (s: number) => ({ page: PAGE, t: T0 + s * 1000, name: "call.ended", data: { reason: "user" } });
    const zero = (s: StreamInfo): StreamInfo => ({ ...s, batches: s.batches.map((b) => ({ ...b, rms: b.rms.map(() => 0), zero: true })) });
    const events = [joined, captionAt(30), ended(60)];
    // No stream at all (a phone for audio), the lobby's preview before the join (companion mode), exact silence.
    for (const streams of [[], [stream("self-1", [-60, -2, true])], [zero(stream("self-1", [0, 40, false])), zero(stream("source-2", [0, 90, false]))]]) {
      expect(callEnd(events as never, streams, T0)).toMatchObject({ callEndMs: T0 + 65_000, by: "leave", audio: false });
      expect(callEnd([joined, captionAt(30)] as never, streams, T0)).toMatchObject({ callEndMs: T0 + 90_000, by: "last_activity", audio: false });
      // A leave long after the last caption (the tab closed, the laptop woken, the next day) does not stretch it.
      expect(callEnd([joined, captionAt(30), ended(20 * H)] as never, streams, T0)).toMatchObject({ callEndMs: T0 + 90_000, by: "last_activity" });
      expect(callEnd([joined, captionAt(30), ended(630)] as never, streams, T0)).toMatchObject({ callEndMs: T0 + 635_000, by: "leave" });
    }
    // Any audio in the call, however little: never past the last audio received, as before (and a leave long after the
    // last sign is no end either, as for a call held through a break).
    expect(callEnd(events as never, [stream("self-1", [0, 40, false])], T0)).toMatchObject({ callEndMs: T0 + 40_000, by: "leave", audio: true });
    expect(callEnd([joined, captionAt(30), ended(20 * H)] as never, [stream("self-1", [0, 40, false])], T0)).toMatchObject({ callEndMs: T0 + 40_000, by: "last_activity", audio: true });
  });

  test("a part has audio only when its own stretch has: what the streams carried after its end is not its", () => {
    const ended = (s: number) => ({ page: PAGE, t: T0 + s * 1000, name: "call.ended", data: { reason: "user" } });
    const rejoined = (s: number) => ({ page: PAGE, t: T0 + s * 1000, name: "call.joined", data: {} });
    const zero = (s: StreamInfo): StreamInfo => ({ ...s, batches: s.batches.map((b) => ({ ...b, rms: b.rms.map(() => 0), zero: true })) });
    // Companion mode on Friday (the microphone's exact silence, captions), the lid closed without a leave, the same tab
    // rejoined with audio on Monday: the Friday part ends where the lid closed, without audio of its own.
    const monday = 3 * 24 * H;
    const friday = [zero(stream("self-1", [0, 120, false])), stream("source-2", [monday, monday + 60, true])];
    expect(callEnd([joined, captionAt(30), rejoined(monday), ended(monday + 60)] as never, friday, T0)).toMatchObject({
      callEndMs: T0 + 120_000, by: "page_gap", audio: false, next: { at: T0 + 120_000, from: T0 + monday * 1000, byJoin: true },
    });
    // Bytes without voice (a chime too quiet to count, comfort noise) long after the last caption, the call left open.
    expect(callEnd([joined, captionAt(30)] as never, [zero(stream("self-1", [0, 600, false])), stream("mix-3", [300, 302, false])], T0)).toMatchObject({
      callEndMs: T0 + 90_000, by: "last_activity", audio: false,
    });
    // Audio within the part: a call with audio, as before.
    expect(callEnd([joined, captionAt(30)] as never, [zero(stream("self-1", [0, 600, false])), stream("mix-3", [60, 62, false])], T0))
      .toMatchObject({ callEndMs: T0 + 90_000, by: "last_activity", audio: true });
  });

  test("a part without audio cut at a hole ends at a leave that stood before a minute after its last sign was up", () => {
    // A call without audio left 30 s after its last caption, the tab left open on Meet's "you left" screen until the lid
    // closed, rejoined days later: the part before the hole ends at that leave, as one with audio does (the hole
    // starts at its last caption here, before the leave: no stream says when the page stopped).
    const ended = (s: number) => ({ page: PAGE, t: T0 + s * 1000, name: "call.ended", data: { reason: "user" } });
    const monday = 3 * 24 * H;
    const events = [joined, captionAt(30), ended(60), { ...joined, t: T0 + monday * 1000 }, captionAt(monday + 20), ended(monday + 60)];
    expect(callEnd(events as never, [], T0)).toMatchObject({
      callEndMs: T0 + 65_000, by: "page_gap", gap: [T0 + 30_000, T0 + monday * 1000], audio: false, next: { at: T0 + 65_000, from: T0 + monday * 1000, byJoin: true },
    });
    // Not left before then: a minute after its last caption, as before.
    expect(callEnd([joined, captionAt(30), ended(95), ...events.slice(3)] as never, [], T0)).toMatchObject({ callEndMs: T0 + 90_000, by: "page_gap", audio: false });
  });

  test("without audio, a hole is where the page sent no batch, caption or join: the meeting before a lid closed is a part of its own", () => {
    // Found in review 2026-09-29: a phone for audio (no stream at all), the lid closed after Friday's meeting without a
    // leave, the same tab rejoined on Monday: no hole could be seen, and Friday was cut at 12 h, Monday dated up to 12 h
    // before its join. With a stream only on Monday (its lobby's preview, or audio), the hole was measured from Friday's
    // join and the Friday part ended where it began.
    const ended = (s: number) => ({ page: PAGE, t: T0 + s * 1000, name: "call.ended", data: { reason: "user" } });
    const rejoined = (s: number) => ({ page: PAGE, t: T0 + s * 1000, name: "call.joined", data: {} });
    const monday = 3 * 24 * H;
    const events = [joined, captionAt(30), captionAt(600), rejoined(monday), captionAt(monday + 30), ended(monday + 60)];
    // A minute after its last caption, as a call closed for silence; Monday is the next part, from its join.
    const friday = { callEndMs: T0 + 660_000, by: "page_gap", audio: false, next: { at: T0 + 660_000, from: T0 + monday * 1000, byJoin: true } };
    expect(callEnd(events as never, [], T0)).toMatchObject({ ...friday, gap: [T0 + 600_000, T0 + monday * 1000] });
    const lobbies = [stream("self-1", [-20, -2, true]), stream("self-1", [monday - 20, monday - 2, true])];
    for (const [name, streams] of [["lobbies", lobbies], ["audio on Monday", [stream("source-2", [monday + 5, monday + 60, true])]]] as const) {
      expect([name, callEnd(events as never, [...streams], T0)]).toMatchObject([name, friday]);
    }
    // Meet came back by itself (captions, no join): from them.
    expect(callEnd([joined, captionAt(30), captionAt(600), captionAt(monday + 30), ended(monday + 60)] as never, [], T0))
      .toMatchObject({ callEndMs: T0 + 660_000, by: "page_gap", next: { at: T0 + 660_000, from: T0 + (monday + 30) * 1000, byJoin: false } });
    // A hole shorter than SPLIT_GAP_MS the call went on after (twenty silent minutes, a Rejoin) is the same part.
    expect(callEnd([joined, captionAt(30), rejoined(1800), captionAt(1830), ended(1860)] as never, [], T0)).toMatchObject({ callEndMs: T0 + 1_865_000, by: "leave", next: null });
    // Exact silence the tab sent until the lid closed: the part ends where it stopped.
    const zero = (s: StreamInfo): StreamInfo => ({ ...s, batches: s.batches.map((b) => ({ ...b, rms: b.rms.map(() => 0), zero: true })) });
    expect(callEnd(events as never, [zero(stream("self-1", [0, 700, false]))], T0)).toMatchObject({ callEndMs: T0 + 700_000, by: "page_gap", next: { at: T0 + 700_000, from: T0 + monday * 1000 } });
    // A phone for audio for 70 min, captions all along, then the laptop's audio: the part without audio never takes in
    // the audio after it (it would not be transcribed); it is judged by its streams, and the audio is the next part.
    const switched = [joined, ...Array.from({ length: 14 }, (_, k) => captionAt(30 + 300 * k)), ended(4500)];
    expect(callEnd(switched as never, [stream("source-2", [4200, 4500, true])], T0))
      .toMatchObject({ callEndMs: T0 + 60_000, by: "page_gap", audio: false, next: { from: T0 + 4_200_000, byJoin: false } });
    // With audio, only its streams say where the page ran, as before.
    expect(callEnd([joined, captionAt(30), captionAt(1200), captionAt(H)] as never, [stream("self-1", [0, 60, true]), stream("self-1", [2 * H, 2 * H + 60, false])], T0))
      .toMatchObject({ callEndMs: T0 + 60_000, by: "page_gap", audio: true, next: { at: T0 + 60_000, from: T0 + 2 * H * 1000, byJoin: false } });
  });

  test("one part never spans more than MAX_PART_MS, whatever the wall clock did: the rest is the next part", () => {
    const long = stream("self-1", [0, 13 * H, true]);
    const cut = T0 + MAX_PART_MS;
    expect(callEnd([joined] as never, [long], T0)).toMatchObject({ callEndMs: cut, by: "max_part", next: { at: cut, from: cut, byJoin: false } });
    expect(MAX_PART_MS).toBe(12 * H * 1000);
    // A call that ends within it has no next part.
    expect(callEnd([joined] as never, [stream("self-1", [0, 60, true])], T0).next).toBeNull();
  });

  test("a night or a weekend asleep that the call resumed after is a part boundary: what follows the wake is the next part", () => {
    // Found in review 2026-09-29: Friday's (or yesterday's) call left open with the lid closed, and on waking the old
    // tab rejoined into the same recurring link: the hole was laid out, the part cut at 12 h, and the meeting after the
    // wake was never transcribed (its audio expired three days later).
    const ended = (s: number) => ({ page: PAGE, t: T0 + s * 1000, name: "call.ended", data: { reason: "user" } });
    const rejoined = (s: number) => ({ ...joined, t: T0 + s * 1000 });
    for (const hours of [16, 66]) {
      const wake = hours * H;
      // Before the sleep: an hour of the call. On waking: what each stream had buffered, the "you left" screen for 20 s,
      // a Rejoin, and a 10-minute meeting with the other side speaking and captions, then Leave.
      const self = stream("self-1", [0, H, true], [wake, wake + 2, true], [wake + 2, wake + 620, false]);
      const other = stream("source-2", [0, H, true], [wake, wake + 2, true], [wake + 2, wake + 20, false], [wake + 20, wake + 600, true], [wake + 600, wake + 620, false]);
      const events = [joined, ended(wake + 5), rejoined(wake + 20), captionAt(wake + 30), captionAt(wake + 590), ended(wake + 610)];
      const end = callEnd(events as never, [self, other], T0);
      expect([hours, end]).toMatchObject([hours, { callEndMs: T0 + H * 1000, by: "page_gap", gap: [T0 + H * 1000, T0 + wake * 1000], next: { at: T0 + H * 1000, from: T0 + (wake + 20) * 1000, byJoin: true } }]);
      // Meet came back by itself (captions and the other side speaking, no join): the next part starts at the wake.
      const back = callEnd([joined, captionAt(wake + 30), ended(wake + 610)] as never, [self, other], T0);
      expect([hours, back]).toMatchObject([hours, { callEndMs: T0 + H * 1000, by: "page_gap", next: { at: T0 + H * 1000, from: T0 + wake * 1000, byJoin: false } }]);
      // Nothing of a call after the wake (the tab's buffer, silence, Meet dropping the call): no next part.
      const dropped = callEnd([joined, ended(wake + 5)] as never, [self, stream("source-2", [0, H, true], [wake, wake + 2, true], [wake + 2, wake + 20, false])], T0);
      expect([hours, dropped]).toMatchObject([hours, { callEndMs: T0 + H * 1000, by: "page_gap", next: null }]);
      // Left before the lid closed (the tab kept sending silence for 20 min): the part ends at that leave, whatever the
      // Rejoin after the wake took back for the next part.
      const tab = stream("self-1", [0, 30, true], [30, 1200, false], [wake, wake + 620, false]);
      const heard = stream("source-2", [0, 30, true], [30, 1200, false], [wake, wake + 20, false], [wake + 20, wake + 600, true], [wake + 600, wake + 620, false]);
      const early = callEnd([joined, ended(30), rejoined(wake + 20), ended(wake + 610)] as never, [tab, heard], T0);
      expect([hours, early]).toMatchObject([hours, {
        callEndMs: T0 + 35_000, by: "page_gap", gap: [T0 + 1_200_000, T0 + wake * 1000], next: { at: T0 + 35_000, from: T0 + (wake + 20) * 1000, byJoin: true },
      }]);
      // A leave 5 min before the lid closed that nothing took back ends the part there too; one after the lid, not.
      expect(callEnd([joined, ended(H - 300), rejoined(wake + 20)] as never, [self, other], T0)).toMatchObject({ callEndMs: T0 + (H - 295) * 1000, by: "page_gap" });
      expect(callEnd([joined, ended(H - 300), rejoined(H - 250), rejoined(wake + 20)] as never, [self, other], T0)).toMatchObject({ callEndMs: T0 + H * 1000, by: "page_gap" });
    }
  });

  test("a pause that a resume ended goes on in the same part, however little the other side said; a long one is a part boundary", () => {
    // Found in review 2026-09-29: paused for 15 min while the part's finish was still pending (STT down), resumed, and
    // 20 min in which only the user spoke were cut at the pause.
    const resumed = (s: number) => ({ ...joined, t: T0 + s * 1000, data: { resumed: true } });
    const stopped = (s: number) => ({ page: PAGE, t: T0 + s * 1000, name: "capture.stopped", data: { reason: "user" } });
    const left = (s: number) => ({ page: PAGE, t: T0 + s * 1000, name: "call.ended", data: { reason: "user" } });
    // While paused the relay drops every batch.
    const short = stream("self-1", [0, 60, true], [960, 2160, true]);
    expect(callEnd([joined, stopped(60), resumed(960), left(2160)] as never, [short], T0)).toMatchObject({ callEndMs: T0 + 2_160_000, by: "leave", next: null });
    expect(callEnd([joined, stopped(60), resumed(960)] as never, [short], T0)).toMatchObject({ callEndMs: T0 + 2_160_000, by: "last_activity", next: null });
    // Paused for two hours: the call goes on as the next part from the resume.
    const long = stream("self-1", [0, 60, true], [2 * H + 60, 2 * H + 1260, true]);
    expect(callEnd([joined, stopped(60), resumed(2 * H + 60), left(2 * H + 1260)] as never, [long], T0))
      .toMatchObject({ callEndMs: T0 + 60_000, by: "page_gap", next: { at: T0 + 60_000, from: T0 + (2 * H + 60) * 1000, byJoin: true } });
    expect(SPLIT_GAP_MS).toBe(H * 1000);
  });

  test("a call closed after a long silence in the call ends a minute after its last words, whatever the tab reported meanwhile", () => {
    // A workshop's break: ten minutes of talk, then 25 minutes of silence with the tab reporting once a minute that it
    // is in the call (dom.health), which keeps the call open (finish.ts IN_CALL_SILENT_MS) but is no sign of speech.
    const reports = Array.from({ length: 35 }, (_, m) => ({ page: PAGE, t: T0 + (m + 1) * 60_000, name: "dom.health", data: { type: "dom.health", leave: true, cc: 1, capTier: 1, tiles: 3 } }));
    const talk = stream("self-1", [0, 600, true], [600, 2100, false]);
    expect(callEnd([joined, ...reports] as never, [talk], T0)).toMatchObject({ callEndMs: T0 + 660_000, by: "last_activity", lastActivityMs: T0 + 600_000, next: null });
  });

  test("a Leave or a pause that ends a long silence in the call ends it a minute after its last words, not at the Leave", () => {
    // Found in review 2026-09-29: a workshop that ended at its break (nobody spoke again), held open while its tab was in
    // the call, then left 20 min into the silence, was laid out, timed and listed up to the Leave: 30 min instead of 11.
    const talk = stream("self-1", [0, 600, true], [600, 1800, false]);
    const at = (name: string, s: number) => ({ page: PAGE, t: T0 + s * 1000, name, data: { reason: "user" } });
    for (const name of ["call.ended", "capture.stopped"]) {
      expect([name, callEnd([joined, at(name, 1800)] as never, [talk], T0)]).toMatchObject([name, { callEndMs: T0 + 660_000, by: "last_activity", lastActivityMs: T0 + 600_000, next: null }]);
      // Ten minutes after the last words or sooner, the Leave ends the call, as ever.
      expect([name, callEnd([joined, at(name, 900)] as never, [talk], T0)]).toMatchObject([name, { callEndMs: T0 + 905_000, by: "leave" }]);
      expect([name, callEnd([joined, at(name, 1200)] as never, [talk], T0)]).toMatchObject([name, { callEndMs: T0 + 1_205_000, by: "leave" }]);
      expect([name, callEnd([joined, at(name, 1201)] as never, [talk], T0)]).toMatchObject([name, { callEndMs: T0 + 660_000, by: "last_activity" }]);
    }
    // A Rejoin during the silence is a sign of its own: the Leave after it counts from there.
    expect(callEnd([joined, at("call.ended", 1300), { ...joined, t: T0 + 1_320_000 }, at("call.ended", 1700)] as never, [talk], T0))
      .toMatchObject({ callEndMs: T0 + 1_705_000, by: "leave", lastActivityMs: T0 + 1_320_000 });
    expect(PAGE_GAP_MS).toBe(600_000);
  });

  test("a join to another meeting that ends a long silence in the call ends it a minute after its last words, as a Leave would", () => {
    // The break hold keeps a call open while its tab is in the call (finish.ts IN_CALL_SILENT_MS); Meet moving the tab on
    // to another meeting twenty minutes into that silence ends it as a Leave there would have (parts.ts meetingChange),
    // and the other meeting is still the next part.
    const talk = stream("self-1", [0, 600, true], [600, 1800, false]);
    const joinedA = { ...joined, data: { code: "abc-defg-hij" } };
    const other = (s: number) => ({ page: PAGE, t: T0 + s * 1000, name: "call.joined", data: { code: "xyz-abcd-efg" } });
    expect(callEnd([joinedA, other(1500)] as never, [talk], T0)).toMatchObject({
      callEndMs: T0 + 660_000, by: "last_activity", lastActivityMs: T0 + 600_000, next: { at: T0 + 660_000, from: T0 + 1_500_000, byJoin: true, newMeeting: true },
    });
    // Ten minutes after the last words or sooner, the join ends the call where it comes.
    expect(callEnd([joinedA, other(1200)] as never, [talk], T0))
      .toMatchObject({ callEndMs: T0 + 1_200_000, by: "new_meeting", next: { at: T0 + 1_200_000, from: T0 + 1_200_000, newMeeting: true } });
    expect(callEnd([joinedA, other(1201)] as never, [talk], T0)).toMatchObject({ callEndMs: T0 + 660_000, by: "last_activity", next: { from: T0 + 1_201_000 } });
  });

  test("a part voice reopened after its meeting was left, with nothing of a call before another meeting's join, heard that meeting's lobby", () => {
    // Found in review 2026-09-29: the microphone's preview in the next meeting's lobby reopened the finished page as the
    // meeting before going on; cut at the next meeting's join, what the user said in that lobby was published as its
    // "(part 2)". parts.ts continuation puts the leave that stood first, then the meeting's join dated at the voice.
    const leftBefore = { page: PAGE, t: T0 - 300_000, name: "call.ended", data: { reason: "url" } };
    const joinedB = { page: PAGE, t: T0 + 20_000, name: "call.joined", data: { code: "xyz-abcd-efg" } };
    const joinedA = { ...joined, data: { code: "abc-defg-hij" } };
    const carried = { ...joined, data: { code: "abc-defg-hij", carried: true } };
    const lobby = stream("self-1", [0, 20, true], [20, 60, false]);
    const next = { at: T0, from: T0 + 20_000, byJoin: true, newMeeting: true };
    expect(callEnd([leftBefore, carried, joinedB] as never, [lobby], T0)).toMatchObject({ callEndMs: T0, by: "lobby", next });
    // A chime on the speakers is nothing of a call either.
    expect(callEnd([leftBefore, carried, joinedB] as never, [lobby, stream("mix-1", [0, 2, true], [2, 60, false])], T0).by).toBe("lobby");
    // The meeting went on: the other side spoke, captions came, or its own join came again (a Rejoin).
    const spoke = stream("source-2", [0, 10, true], [10, 60, false]);
    expect(callEnd([leftBefore, carried, joinedB] as never, [lobby, spoke], T0)).toMatchObject({ callEndMs: T0 + 20_000, by: "new_meeting", next: { ...next, at: T0 + 20_000 } });
    expect(callEnd([leftBefore, carried, captionAt(5), joinedB] as never, [lobby], T0).by).toBe("new_meeting");
    expect(callEnd([leftBefore, carried, { ...joinedA, t: T0 + 5_000 }, joinedB] as never, [lobby], T0).by).toBe("new_meeting");
    // Not after a leave (a call closed for silence that voice goes on with), or with no other meeting: as before.
    expect(callEnd([carried, joinedB] as never, [lobby], T0).by).toBe("new_meeting");
    expect(callEnd([leftBefore, carried] as never, [lobby], T0).by).toBe("last_activity");
    // Only a part voice reopened after a leave, never one whose first join the page sent. Found in review 2026-09-29: a
    // recording paused in the first meeting's lobby starts with a leave too; with captions and the other side's audio
    // not flowing, the ten minutes the user spoke in it were dropped as a lobby when the next meeting was joined.
    const stopped = { page: PAGE, t: T0 - 60_000, name: "capture.stopped", data: { reason: "user" } };
    const talked = stream("self-1", [0, 600, true], [600, 700, false]);
    const leftA = { page: PAGE, t: T0 + 600_000, name: "call.ended", data: { reason: "user" } };
    const later = { ...joinedB, t: T0 + 660_000 };
    expect(callEnd([stopped, joinedA, leftA, later] as never, [talked], T0))
      .toMatchObject({ callEndMs: T0 + 605_000, by: "leave", next: { at: T0 + 605_000, from: T0 + 660_000, byJoin: true, newMeeting: true } });
    // Nor one a Rejoin reopened, a leave kept aside since the finish before it.
    const roster = { page: PAGE, t: T0 - 900_000, name: "roster", data: { names: ["Vadim Test", "Anna Test"] } };
    expect(callEnd([roster, leftBefore, joinedA, joinedB] as never, [lobby], T0).by).toBe("new_meeting");
  });
});

describe("chooseChannels", () => {
  const info = (key: string, windows: number[]): StreamInfo => ({
    key, kind: key.replace(/-\d+$/u, "") as StreamInfo["kind"], batches: [], activeWindows: new Set(windows), firstMs: 0, lastMs: 0,
  });
  const range = (a: number, b: number) => Array.from({ length: b - a }, (_, i) => a + i);

  test("of two equally active duplicates the lower stream number is kept, whatever the directory order", () => {
    for (const order of [["source-8", "source-4"], ["source-4", "source-8"]]) {
      const c = chooseChannels(order.map((k) => info(k, range(0, 50))));
      expect(c.remote.map((s) => s.key)).toEqual(["source-4"]);
      expect(c.notes).toEqual(["source-8 duplicates source-4"]);
    }
  });

  test("equally active channels are ordered by number, 9 before 10; more activity still comes first", () => {
    const c = chooseChannels([info("source-10", range(0, 40)), info("source-9", range(100, 140)), info("source-11", range(200, 260)), info("self-5", [])]);
    expect(c.remote.map((s) => s.key)).toEqual(["source-11", "source-9", "source-10"]);
    expect(c.self.map((s) => s.key)).toEqual(["self-5"]);
  });

  test("silent sources are dropped; a mix the sources do not cover replaces them; of two duplicate mixes the lower number is kept", () => {
    const quiet = info("source-3", [1, 2]);
    const c = chooseChannels([info("mix-2", range(0, 30)), info("source-1", range(500, 520)), quiet, info("mix-1", range(0, 30))]);
    expect(c.remote.map((s) => s.key)).toEqual(["mix-1"]);
    expect(c.notes).toEqual(["mix-2 duplicates mix-1", "mix-1 used (source coverage 0.00)"]);
  });

  test("mixes are selected like sources: every one that is not a duplicate, the most active first", () => {
    // A speaker context replaced twice: three mixes one after another, and a short one inside the first one's activity.
    const c = chooseChannels([info("mix-9", range(250, 300)), info("mix-5", range(100, 250)), info("mix-1", range(0, 100)), info("mix-3", range(40, 45)), info("self-2", [])]);
    expect(c.remote.map((s) => s.key)).toEqual(["mix-5", "mix-1", "mix-9"]);
    expect(c.notes).toEqual(["mix-3 duplicates mix-1", "mix-5+mix-1+mix-9 used (source coverage 0.00)"]);
    // Sources that carry only part of what the mixes heard give way to all of them.
    const partly = chooseChannels([info("source-1", range(0, 100)), info("mix-1", range(0, 150)), info("mix-2", range(150, 300))]);
    expect(partly.remote.map((s) => s.key)).toEqual(["mix-1", "mix-2"]);
    expect(partly.notes).toEqual(["mix-1+mix-2 used (source coverage 0.33)"]);
  });

  test("mixes that heard a long stretch no source carries replace the sources, however much of the rest they cover", () => {
    // 40 min of speech in the sources and in mix-1; then the speaker context is replaced and the last 20 min are heard
    // only in mix-4 (the sources cover two thirds of the mixes). Before, those 20 min were not transcribed.
    const c = chooseChannels([info("source-1", range(0, 12_000)), info("source-2", range(12_000, 24_000)), info("mix-1", range(0, 24_000)), info("mix-4", range(24_000, 36_000))]);
    expect(c.remote.map((s) => s.key)).toEqual(["mix-1", "mix-4"]);
    expect(c.notes).toEqual(["mix-1+mix-4 used (source coverage 0.67, 1200 s heard only in them)"]);
    // A minute heard only in the mixes is enough; a moment less is not.
    const sources = [info("source-1", range(0, 10_000)), info("mix-1", range(0, 10_000))];
    expect(chooseChannels([...sources, info("mix-2", range(20_000, 20_600))]).remote.map((s) => s.key)).toEqual(["mix-1", "mix-2"]);
    expect(chooseChannels([...sources, info("mix-2", range(20_000, 20_599))]).remote.map((s) => s.key)).toEqual(["source-1"]);
  });

  test("a mix whose windows fall a window off the sources' (another t0) is covered by them, however long the call", () => {
    // Two hours of short utterances; every one starts a window earlier in the mix than in the source.
    const source: number[] = [], mix: number[] = [];
    for (let k = 1; k <= 2_000; k++) {
      source.push(...range(k * 20, k * 20 + 10));
      mix.push(...range(k * 20 - 1, k * 20 + 10));
    }
    const c = chooseChannels([info("source-1", source), info("mix-1", mix)]);
    expect(c.remote.map((s) => s.key)).toEqual(["source-1"]);
    expect(c.notes).toEqual(["mix-1 skipped, sources cover 0.91 of it"]);
  });

  test("the user's shared audio is a channel of its own whatever the remote channels are, never self and never a source", () => {
    const share = (key: string, windows: number[]): StreamInfo => ({ ...info(key, windows), kind: "share" });
    // The mix replaces the sources; the shared audio (which Meet does not play back) stays. The same shared track sent
    // twice is taken once, and one that stayed silent (a Docs tab) not at all.
    const c = chooseChannels([
      info("self-1", range(0, 50)), info("source-2", range(0, 10)), share("source-6", range(100, 200)), share("source-5", range(100, 200)),
      share("source-9", [7]), info("mix-1", range(0, 300)),
    ]);
    expect(c.self.map((s) => s.key)).toEqual(["self-1"]);
    expect(c.remote.map((s) => s.key)).toEqual(["mix-1"]);
    expect(c.share.map((s) => s.key)).toEqual(["source-5"]);
    expect(c.notes).toEqual(["source-6 duplicates source-5", "mix-1 used (source coverage 0.03)"]);
    // Two presentations one after the other: both, in stream order.
    const two = chooseChannels([share("source-8", range(500, 600)), share("source-3", range(0, 50)), info("source-1", range(0, 600))]);
    expect(two.share.map((s) => s.key)).toEqual(["source-3", "source-8"]);
    expect(two.remote.map((s) => s.key)).toEqual(["source-1"]);
  });

  test("a mix the sources leave uncovered for a moment (a sound in another context) does not displace them", () => {
    const c = chooseChannels([info("source-1", range(0, 100)), info("source-2", range(100, 200)), info("mix-1", range(0, 200)), info("mix-7", range(300, 305))]);
    expect(c.remote.map((s) => s.key)).toEqual(["source-1", "source-2"]);
    expect(c.notes).toEqual(["mix-1+mix-7 skipped, sources cover 0.98 of it"]);
  });
});
