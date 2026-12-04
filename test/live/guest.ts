// A scripted second participant for live tests: Chrome for Testing with a WAV file as its microphone joins a Meet
// as a guest, so tests never need a person on a phone. Driven over the DevTools protocol with plain WebSocket.
//
// Usage: bun run test/live/guest.ts <meet-url> [seconds=180] [wav]
//   wav   the guest's microphone (MEET_ASSISTANT_TEST_AUDIO when not given; a WAV file Chrome can play)

import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const url = process.argv[2];
if (url === undefined || !url.startsWith("https://meet.google.com/")) {
  console.error("usage: guest.ts <https://meet.google.com/xxx-xxxx-xxx> [seconds] [wav]");
  process.exit(2);
}
const seconds = Number(process.argv[3] ?? 180);
const wav = process.argv[4] ?? process.env.MEET_ASSISTANT_TEST_AUDIO;
if (wav === undefined) {
  console.error("guest.ts: name the guest's microphone WAV as the third argument or in MEET_ASSISTANT_TEST_AUDIO");
  process.exit(2);
}
const name = process.env.GUEST_NAME ?? "Probe Guest";
const CHROME =
  process.env.MEET_ASSISTANT_TEST_CHROME ??
  `${process.env.HOME}/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
const DEBUG_PORT = Number(process.env.GUEST_DEBUG_PORT ?? 9333);
// A listening guest can carry the extension under test (a fresh profile with nothing else installed).
const EXTENSION = process.env.GUEST_EXTENSION;

const profile = mkdtempSync(join(tmpdir(), "ma-live-guest-"));
const chrome = spawn(CHROME, [
  `--user-data-dir=${profile}`,
  `--remote-debugging-port=${DEBUG_PORT}`,
  "--mute-audio", // the guest never plays anything on this Mac; its fake microphone still sends
  ...(EXTENSION ? [`--load-extension=${EXTENSION}`, `--disable-extensions-except=${EXTENSION}`] : []),
  "--use-fake-ui-for-media-stream",
  "--use-fake-device-for-media-stream",
  `--use-file-for-fake-audio-capture=${wav}`,
  // Without this the sandboxed audio service cannot read the file and the fake microphone sends exact silence
  // (measured 2026-09-23: every earlier live test had a silent guest because of it).
  "--disable-features=AudioServiceSandbox",
  "--autoplay-policy=no-user-gesture-required",
  "--no-first-run",
  "--no-default-browser-check",
  "--lang=en-US",
  "--window-size=900,700",
  url,
], { stdio: "ignore" });

function log(message: string): void {
  console.log(`${new Date().toISOString().slice(11, 19)} guest: ${message}`);
}

async function pageSocket(): Promise<WebSocket> {
  for (let i = 0; i < 50; i++) {
    try {
      const targets = (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json()) as { type: string; url: string; webSocketDebuggerUrl: string }[];
      const target = targets.find((t) => t.type === "page" && t.url.includes("meet.google.com"));
      if (target !== undefined) {
        const socket = new WebSocket(target.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
          socket.onopen = resolve;
          socket.onerror = reject;
        });
        return socket;
      }
    } catch {
      // Chrome still starting
    }
    await Bun.sleep(300);
  }
  throw new Error("no Meet page target");
}

let nextId = 1;
function evaluate(socket: WebSocket, expression: string): Promise<unknown> {
  const id = nextId++;
  return new Promise((resolve) => {
    const onMessage = (event: MessageEvent) => {
      const message = JSON.parse(String(event.data)) as { id?: number; result?: { result?: { value?: unknown } } };
      if (message.id !== id) return;
      socket.removeEventListener("message", onMessage);
      resolve(message.result?.result?.value);
    };
    socket.addEventListener("message", onMessage);
    socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
  });
}

// Language-independent where possible: Meet's controls carry Material icon ligatures as text.
const STEP = `(() => {
  const buttons = [...document.querySelectorAll('button, [role="button"]')];
  const text = (b) => (b.innerText || b.getAttribute('aria-label') || '').trim();
  const body = document.body.innerText;
  if (/asking to join|wait until|let you in|someone in the call/i.test(body)) return 'lobby';
  if (buttons.some((b) => text(b).includes('call_end'))) return 'in-call';
  const input = document.querySelector('input[type="text"]');
  if (input && !input.value) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(name)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return 'named';
  }
  const join = buttons.find((b) => /ask to join|join now|join anyway/i.test(text(b)) && !b.disabled);
  if (join) { join.click(); return 'clicked:' + text(join).slice(0, 30); }
  if (/can.t join|denied|removed|You left/i.test(document.body.innerText)) return 'refused:' + document.body.innerText.slice(0, 120).replace(/\\s+/g, ' ');
  return 'waiting';
})()`;

const LEAVE = `(() => {
  const b = [...document.querySelectorAll('button, [role="button"]')].find((x) => (x.innerText || '').includes('call_end'));
  if (b) { b.click(); return true; }
  return false;
})()`;

const socket = await pageSocket();
log(`page attached, joining ${url} as "${name}" with ${wav}`);
let state = "";
const deadline = Date.now() + 180_000;
while (Date.now() < deadline) {
  const next = String(await evaluate(socket, STEP));
  if (next !== state) log(next);
  state = next;
  if (state === "in-call" || state.startsWith("refused")) break;
  await Bun.sleep(1000);
}
if (state !== "in-call") {
  log("did not get into the call");
  chrome.kill();
  process.exit(1);
}
log(`in the call, speaking for ${seconds}s`);
await Bun.sleep(seconds * 1000);
log(`leaving: ${String(await evaluate(socket, LEAVE))}`);
await Bun.sleep(2000);
chrome.kill();
process.exit(0);
