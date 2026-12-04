// Real-browser check of the capture layer, the thing the previous implementation never had.
//
// A private copy of the service and of the extension (own port, own data directory) runs against Chrome for
// Testing, where "meet.google.com" resolves to a local HTTPS page shaped after what Meet was measured to do:
//   - the microphone is sent through an RTCPeerConnection transceiver and muted halfway with enabled = false;
//   - two decoded "remote" voices (440 and 660 Hz) are played through createMediaStreamSource -> gain -> speakers;
//   - a WebRTC receiver track is fed into WebAudio, as Meet did in a 1:1 call ("remote audio");
//   - a clone of the microphone is fed into WebAudio and stays enabled while muted, as Meet does (must NOT be read);
//   - a hostile page script offers its own port to the page realm (must receive nothing).
// The browser runs with --mute-audio: headless Chrome still plays to the system speakers otherwise.
//
// Usage: bun run test/e2e/capture.e2e.ts

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME =
  process.env.MEET_ASSISTANT_TEST_CHROME ??
  `${process.env.HOME}/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
const PAGE_PORT = 8443;
const SERVICE_PORT = 47291;
const SECONDS = Number(process.env.MEET_ASSISTANT_E2E_SECONDS ?? 16);
const root = join(import.meta.dir, "..", "..");

// The private service's data (recordings, calls.db, state) and config stay under `work`; a dead proxy keeps a call it
// might finish from reaching any provider, and no AI or search provider is configured.
const work = mkdtempSync(join(tmpdir(), "meet-assistant-e2e-"));
const env = {
  ...process.env,
  MEET_ASSISTANT_PORT: String(SERVICE_PORT),
  MEET_ASSISTANT_HOME: join(work, "data"),
  MEET_ASSISTANT_CONFIG_DIR: join(work, "config"),
  MEET_ASSISTANT_CONFIG: join(work, "config", "config.json"),
  MEET_ASSISTANT_EXTENSION_DIR: join(work, "extension"),
  MEET_ASSISTANT_DB_PATH: join(work, "data", "calls.db"),
  MEET_ASSISTANT_DEEPINFRA_API_KEY: "e2e-no-network",
  MEET_ASSISTANT_LLM_PROVIDER: "none",
  MEET_ASSISTANT_EMBED_PROVIDER: "none",
  MEET_ASSISTANT_AUTO_UPDATE: "false",
  HTTPS_PROXY: "http://127.0.0.1:9",
  HTTP_PROXY: "http://127.0.0.1:9",
  NO_PROXY: "127.0.0.1,localhost",
};
execFileSync("bun", ["run", join(root, "scripts", "build-extension.ts")], { env, stdio: "ignore" });
const service = spawn("bun", ["run", join(root, "src", "cli", "main.ts"), "daemon"], { env, stdio: "ignore" });

const PAGE = `<!doctype html><title>Meet – e2e</title><script>
(async () => {
  // A hostile or buggy page script: it offers its own port with a made-up proof and listens on it.
  const spy = new MessageChannel();
  window.__spy = 0;
  spy.port1.onmessage = () => { window.__spy++; };
  window.postMessage({ "gmc2-hello": { nonce: "spy-nonce-0000000", proof: "00" } }, location.origin, [spy.port2]);

  const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
  const micTrack = mic.getAudioTracks()[0];
  const a = new RTCPeerConnection(), b = new RTCPeerConnection();
  a.onicecandidate = (e) => e.candidate && b.addIceCandidate(e.candidate);
  b.onicecandidate = (e) => e.candidate && a.addIceCandidate(e.candidate);
  const received = new Promise((resolve) => (b.ontrack = (e) => resolve(e.track)));
  a.addTransceiver(micTrack, { direction: "sendonly" });
  await a.setLocalDescription(); await b.setRemoteDescription(a.localDescription);
  await b.setLocalDescription(); await a.setRemoteDescription(b.localDescription);

  const ctx = new AudioContext();
  await ctx.resume();
  const master = ctx.createGain();
  master.connect(ctx.destination);
  for (const freq of [440, 660]) {
    const osc = ctx.createOscillator();
    osc.frequency.value = freq;
    const gen = ctx.createMediaStreamDestination();
    osc.connect(gen);
    osc.start();
    const src = ctx.createMediaStreamSource(gen.stream);
    const g = ctx.createGain();
    g.gain.value = 0.3;
    src.connect(g);
    g.connect(master);
  }
  // The receiver track of a WebRTC call, played through WebAudio.
  // Chrome renders a remote WebRTC track in WebAudio only while a media element also plays it; apps (Meet
  // included, presumably) attach it to a muted <audio> element for that reason.
  const remote = await received;
  const holder = new Audio();
  holder.srcObject = new MediaStream([remote]);
  holder.muted = true;
  holder.play();
  ctx.createMediaStreamSource(new MediaStream([remote])).connect(master);
  // Meet's microphone clone for its level meter: never recorded.
  const meter = ctx.createAnalyser();
  ctx.createMediaStreamSource(new MediaStream([micTrack.clone()])).connect(meter);

  setTimeout(() => { micTrack.enabled = false; document.title = "muted"; }, ${Math.round((SECONDS * 1000) / 2)});
})();
</script>`;

function certificate(dir: string): { cert: string; key: string } {
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=meet.google.com",
    "-addext", "subjectAltName=DNS:meet.google.com",
    "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
  ], { stdio: "ignore" });
  return { cert: readFileSync(join(dir, "cert.pem"), "utf8"), key: readFileSync(join(dir, "key.pem"), "utf8") };
}

const pageServer = Bun.serve({
  hostname: "127.0.0.1",
  port: PAGE_PORT,
  tls: certificate(work),
  fetch: () => new Response(PAGE, { headers: { "content-type": "text/html" } }),
});

await Bun.sleep(800); // service start
const chrome = spawn(CHROME, [
  `--user-data-dir=${join(work, "profile")}`,
  "--headless=new",
  "--mute-audio",
  `--load-extension=${env.MEET_ASSISTANT_EXTENSION_DIR}`,
  `--disable-extensions-except=${env.MEET_ASSISTANT_EXTENSION_DIR}`,
  `--host-resolver-rules=MAP meet.google.com 127.0.0.1:${PAGE_PORT}`,
  "--ignore-certificate-errors",
  "--use-fake-ui-for-media-stream",
  "--use-fake-device-for-media-stream",
  "--autoplay-policy=no-user-gesture-required",
  "--remote-debugging-port=9334",
  "--no-first-run",
  "https://meet.google.com/abc-defg-hij",
], { stdio: "ignore" });

await Bun.sleep(SECONDS * 1000 + 6000);
const spyCount = await evaluate("window.__spy");
chrome.kill();
pageServer.stop(true);
service.kill();

let failures = 0;
const expect = (ok: boolean, what: string) => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
};

const callsDir = join(env.MEET_ASSISTANT_HOME, "recordings");
const pages = existsSync(callsDir) ? readdirSync(callsDir) : [];
expect(pages.length === 1, `exactly one page recorded (got ${pages.length})`);
for (const page of pages) {
  const dir = join(callsDir, page);
  const events = readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { name: string; data: Record<string, unknown> });
  const sources = events.filter((e) => e.name === "source.created");
  console.log(`page ${page}: ${events.length} events; sources: ${sources.map((s) => `${s.data.label}${s.data.capture ? "(capture)" : ""}`).join(", ")}`);
  const streams = readdirSync(dir).filter((f) => f.endsWith(".jsonl") && f !== "events.jsonl").map((file) => {
    const batches = readFileSync(join(dir, file), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { kind: string; samples: number; rms: number[]; offset: number; zero?: boolean });
    const rms = batches.flatMap((b) => b.rms);
    const pcm = streamPcm(join(dir, file.replace(".jsonl", ".pcm")), batches);
    return {
      file, kind: batches[0]!.kind,
      voiced: rms.filter((r) => r > 0.01).length / Math.max(1, rms.length),
      zeroTail: rms.slice(-20).length > 0 && rms.slice(-20).every((r) => r === 0),
      zeroStored: batches.at(-1)!.zero === true,
      pitch: dominantFrequency(pcm.subarray(0, Math.min(pcm.length, 48000))),
    };
  });
  for (const s of streams) console.log(`  ${s.file}: kind=${s.kind} voiced=${(s.voiced * 100).toFixed(0)}% pitch=${s.pitch.toFixed(0)}Hz zeroTail=${s.zeroTail} zeroStored=${s.zeroStored}`);
  const tones = streams.filter((s) => s.kind === "source" && s.voiced > 0.9 && s.pitch > 300).map((s) => s.pitch).sort((x, y) => x - y);
  expect(tones.length === 2 && Math.abs(tones[0]! - 440) < 5 && Math.abs(tones[1]! - 660) < 5, "each decoded remote voice is its own stream (440 and 660 Hz)");
  const receiverReader = events.find((e) => e.name === "reader.started" && e.data.kind === "source" && e.data.label !== "MediaStreamAudioDestinationNode");
  const receiverStream = streams.find((s) => s.file === `${String(receiverReader?.data.key)}.jsonl`);
  expect(receiverStream !== undefined && receiverStream.voiced > 0.03, `the WebRTC receiver track's audio is recorded (label "${String(receiverReader?.data.label)}", voiced ${((receiverStream?.voiced ?? 0) * 100).toFixed(0)}%)`);
  expect(sources.filter((s) => s.data.capture).length === 1, "the microphone clone fed to WebAudio is recognised as capture and not read");
  expect(streams.filter((s) => s.kind === "mix").length === 1 && streams.find((s) => s.kind === "mix")!.voiced > 0.9, "the speaker mix is tapped");
  const self = streams.filter((s) => s.kind === "self");
  expect(self.length === 1 && self[0]!.voiced > 0.04, "own voice captured from the sent track");
  expect(self.length === 1 && self[0]!.zeroTail, "muted own voice is exact silence");
  expect(self.length === 1 && self[0]!.zeroStored, "exact silence is stored without its bytes");
}
expect(spyCount === 0, `a page script offering its own port receives nothing (got ${String(spyCount)} messages)`);
process.exit(failures === 0 ? 0 : 1);

// A stream's samples in batch order. Digital silence is stored as an index line alone (`zero`, no bytes), so it is
// laid in as zeros; a stream that was silent throughout may have an empty PCM file.
function streamPcm(path: string, batches: { samples: number; offset: number; zero?: boolean }[]): Int16Array {
  const bytes = existsSync(path) ? readFileSync(path) : Buffer.alloc(0);
  const out = new Int16Array(batches.reduce((n, b) => n + b.samples, 0));
  let at = 0;
  for (const b of batches) {
    if (b.zero !== true) {
      const start = bytes.byteOffset + b.offset;
      out.set(new Int16Array(bytes.buffer.slice(start, start + b.samples * 2)), at);
    }
    at += b.samples;
  }
  return out;
}

function dominantFrequency(all: Int16Array): number {
  let start = 0;
  while (start < all.length && Math.abs(all[start]!) < 100) start++; // skip the silent lead-in of a fresh tap
  const pcm = all.subarray(start);
  let crossings = 0;
  for (let i = 1; i < pcm.length; i++) if ((pcm[i - 1]! < 0) !== (pcm[i]! < 0)) crossings++;
  return crossings / 2 / (pcm.length / 16000);
}

async function evaluate(expression: string): Promise<unknown> {
  try {
    const targets = (await (await fetch("http://127.0.0.1:9334/json")).json()) as { type: string; url: string; webSocketDebuggerUrl: string }[];
    const target = targets.find((t) => t.type === "page" && t.url.includes("meet.google.com"));
    if (!target) return "no page";
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve) => (ws.onopen = resolve));
    return await new Promise((resolve) => {
      ws.onmessage = (e) => {
        const m = JSON.parse(String(e.data)) as { id: number; result?: { result?: { value?: unknown } } };
        if (m.id === 1) resolve(m.result?.result?.value);
      };
      ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
    });
  } catch (error) {
    return String(error);
  }
}
