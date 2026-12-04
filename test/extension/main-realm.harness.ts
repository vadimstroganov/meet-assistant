// Runs the page realm (extension/src/main.ts) in a bare Bun process with fake browser classes, spawned by
// main-realm.test.ts so that none of these globals reach another test file. Meet attaches the microphone to one
// connection, then the user presents a tab with its audio: Meet feeds that audio into WebAudio (a level meter) and, on
// the presentation's own connection, sends a clone of it (argv "clone") or a track it made of it there (argv
// "derived": the meter's source node into a MediaStreamDestination). Prints what the page realm sent its relay, as one
// JSON line.
import { MAIN_HELLO, linkProof, type PageMessage, type ToRelay } from "../../extension/src/shared";

const g = globalThis as Record<string, unknown>;
const SECRET = "test-link-secret";
g.__GMC_LINK_SECRET__ = SECRET;
g.__GMC_SAMPLE_CODES__ = "";
g.location = { pathname: "/abc-defg-hij" };
g.document = { readyState: "complete", visibilityState: "visible" };
const listeners: ((event: unknown) => void)[] = [];
g.window = g;
g.top = g;
g.addEventListener = (type: string, fn: (event: unknown) => void) => { if (type === "message") listeners.push(fn); };

let ids = 0;
class FakeTrack extends EventTarget {
  readonly id = `track-${++ids}`;
  readyState = "live";
  enabled = true;
  constructor(readonly kind: "audio" | "video", readonly label: string, private readonly groupId = "") { super(); }
  getSettings(): { groupId?: string } { return this.groupId === "" ? {} : { groupId: this.groupId }; }
  clone(): FakeTrack { return new FakeTrack(this.kind, this.label, this.groupId); }
}
class FakeStream {
  constructor(private readonly tracks: FakeTrack[]) {}
  getAudioTracks(): FakeTrack[] { return this.tracks.filter((t) => t.kind === "audio"); }
  clone(): FakeStream { return new FakeStream(this.tracks.map((t) => new FakeTrack(t.kind, t.label))); }
}
class FakeDevices {
  getDisplayMedia(): Promise<FakeStream> { return Promise.resolve(new FakeStream([new FakeTrack("video", "screen:1"), new FakeTrack("audio", "Tab audio")])); }
}
class FakeNode { connect(_target?: unknown): void {} disconnect(): void {} }
class FakeContext extends EventTarget {
  sampleRate = 48_000;
  state = "running";
  createMediaStreamDestination() { return Object.assign(new FakeNode(), { channelCount: 2, channelCountMode: "max", stream: new FakeStream([new FakeTrack("audio", "")]) }); }
  createMediaStreamSource(_stream: FakeStream): FakeNode { return new FakeNode(); }
}
class FakeSender {
  constructor(public track: FakeTrack | null) {}
  replaceTrack(track: FakeTrack | null): Promise<void> { this.track = track; return Promise.resolve(); }
}
class FakePeerConnection extends EventTarget {
  addTrack(track: FakeTrack): FakeSender { return new FakeSender(track); }
  addTransceiver(track: FakeTrack): { sender: FakeSender } { return { sender: new FakeSender(track) }; }
  createDataChannel(): unknown { return new FakeChannel(); }
}
class FakeChannel extends EventTarget { send(): void {} }
Object.assign(g, {
  MediaStreamTrack: FakeTrack, MediaStream: FakeStream, MediaDevices: FakeDevices, AudioNode: FakeNode, AudioDestinationNode: class extends FakeNode {},
  AudioContext: FakeContext, HTMLMediaElement: class { play(): Promise<void> { return Promise.resolve(); } }, RTCRtpSender: FakeSender,
  RTCPeerConnection: FakePeerConnection, RTCDataChannel: FakeChannel,
});
// Every track read delivers 1 s of 48 kHz audio in 10 ms frames and ends: its reader sends what it holds as a batch.
g.MediaStreamTrackProcessor = class {
  readonly readable: ReadableStream<unknown>;
  constructor(_init: { track: FakeTrack }) {
    let n = 0;
    this.readable = new ReadableStream({
      pull(controller) {
        if (n === 100) return controller.close();
        const timestamp = n++ * 10_000;
        controller.enqueue({
          numberOfFrames: 480, numberOfChannels: 1, sampleRate: 48_000, timestamp, close() {},
          copyTo(plane: Float32Array) { for (let i = 0; i < plane.length; i++) plane[i] = 0.1 * Math.sin((n * 480 + i) / 10); },
        });
      },
    });
  }
};

await import("../../extension/src/main");
const received: PageMessage[] = [];
const channel = new MessageChannel();
channel.port1.onmessage = (event: MessageEvent<ToRelay>) => { if ("message" in event.data) received.push(event.data.message); };
const nonce = "0123456789abcdef";
const proof = await linkProof(crypto.subtle.digest.bind(crypto.subtle), SECRET, nonce);
for (const fn of listeners) fn({ data: { [MAIN_HELLO]: { nonce, proof } }, source: g, ports: [channel.port2] });

// Meet, through the page's constructors (the page realm replaced them): the microphone first, in the lobby, before any
// connection is known as the main one; then the user presents a tab with its audio.
const Connection = g.RTCPeerConnection as typeof FakePeerConnection, Context = g.AudioContext as typeof FakeContext;
new Connection().addTrack(new FakeTrack("audio", "MacBook Pro Microphone", "group-1"));
const shared = await new FakeDevices().getDisplayMedia();
const context = new Context();
const meter = context.createMediaStreamSource(shared);
if (process.argv[2] === "derived") {
  const out = context.createMediaStreamDestination();
  meter.connect(out);
  new Connection().addTransceiver(out.stream.getAudioTracks()[0]!);
} else new Connection().addTransceiver(shared.getAudioTracks()[0]!.clone());

// Three readers in either shape: the microphone, the meter's node, the presentation's sender.
const ended = () => received.filter((m) => m.type === "event" && m.name === "reader.ended").length;
for (const until = Date.now() + 3_000; ended() < 3 && Date.now() < until;) await Bun.sleep(10);
await Bun.sleep(50);
const events = (name: string) => received.flatMap((m) => (m.type === "event" && m.name === name ? [m.data] : []));
console.log(JSON.stringify({
  started: events("reader.started").map(({ key, kind, label, share }) => ({ key, kind, label, share })),
  sources: events("source.created").map(({ label, capture, share }) => ({ label, capture, share })),
  batches: received.flatMap((m) => (m.type === "pcm" ? [{ key: m.key, kind: m.kind, share: m.share ?? null, samples: m.samples }] : []))
    .sort((a, b) => a.key.localeCompare(b.key)),
}));
process.exit(0);
