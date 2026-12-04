// Runs in Meet's own page realm at document_start, before any Meet script.
//
// Remote voices: Meet plays the other participants through WebAudio - either streams it decodes itself or the
// WebRTC receiver tracks ("remote audio") - so the place to hear them is Meet's WebAudio graph, where a zero-click
// recorder already in the user's Chrome taps in too. Two taps run side by side:
//
//   source - the output of every MediaStream source node Meet creates, unless a capture device feeds it (the user's
//            shared audio feeding one is read as shared audio: display-audio.ts);
//   mix    - everything Meet connects to the speakers, fanned out to our own MediaStreamDestination in the same
//            context: exactly what the user hears, with no tabCapture and no click.
//
// Own voice: the track Meet actually sends, taken from RTCRtpSender (addTrack / addTransceiver / replaceTrack).
// Meet mutes with enabled = false on that track, which turns it into exact digital silence. Anything else that comes
// from a capture device is never read: measured live on 2026-09-23, Meet feeds a clone of the microphone into
// WebAudio that stays live while the user is muted. Capture tracks, clones included, carry a groupId; WebAudio and
// remote tracks do not. The user's shared tab or screen audio is sent the same way, but it is not the user's voice:
// it is read as a stream of its own (display-audio.ts).
//
// Names: Meet's own data channels say who is in the call and who says what (meet-channels.ts), CC button or not.
//
// Nothing here may throw into Meet: every hook calls the native first, returns its result unchanged, and swallows
// its own failures. Our own WebAudio calls go through the saved natives so our hooks never see our nodes.

import {
  BATCH_SECONDS, MAIN_HELLO, TARGET_RATE, expandZero, isAllZero, linkProof, type PageMessage, type StreamKind, type ToPage,
  type ToRelay,
} from "./shared";
import { DisplayAudio, type DisplayScope } from "./display-audio";
import { Reoffers } from "./reoffer";
import { Resampler, toInt16 } from "./resample";
import {
  captionsStalled, installMeetChannels, mainConnection, resendChannelState, setCallLanguage, setCaptionsShown, setDefaultLanguage, setRecording,
  watchPeerConnection,
} from "./meet-channels";

declare const __GMC_LINK_SECRET__: string;

const page = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const safe = (fn: () => void): void => {
  try {
    fn();
  } catch {
    // never propagate into the page
  }
};
const digest = crypto.subtle.digest.bind(crypto.subtle); // captured before any page script can replace it
const nativeConnect = AudioNode.prototype.connect as (this: AudioNode, ...args: unknown[]) => unknown;
const nativeDisconnect = AudioNode.prototype.disconnect as (this: AudioNode, ...args: unknown[]) => unknown;
const nativeCreateDestination = AudioContext.prototype.createMediaStreamDestination;

// ---- transport to the isolated-world relay -----------------------------------------------------------------------
//
// The relay creates the channel and keeps the receiving end, so a page script that sees the handshake cannot read
// the audio. Every message stays here until the relay acknowledges it (the worker delivered it to the service), and
// everything unacknowledged is replayed to a new relay after an extension update.

// Measured on a 7-person call (11 streams): about 5 minutes of audio, about 9 once exact silence travels without its
// bytes (half of that call's batches).
const UNACKED_LIMIT_BYTES = 96 * 1024 * 1024;
let port: MessagePort | null = null;
let relayZero = false; // the current relay carries zero batches without bytes
let lastPing = 0;
let nextId = 1;
const unacked = new Map<number, { message: PageMessage; bytes: number; sentAt: number }>();
let unackedBytes = 0;
let evicted = 0;
let evictedResent = 0; // `evicted` when the names were last repeated after an eviction (see send)
let resentAt = -Infinity;
const usedNonces = new Set<string>();
let recordingChoice: boolean | null = null; // the user's record/pause choice for this page, kept for the next relay
let languageChoice: { meeting: string | null; language: string } | null = null; // the call's language, likewise
// The meeting in which the user switched Meet's CC off, likewise, and the call it was in: Meet's main connection then.
let ccOffChoice: { meeting: string; main: RTCPeerConnection | null } | null = null;
// The call the choice was made in is still on: Meet's main connection is the same and not closed (a leave closes it).
const stillInCall = (main: RTCPeerConnection | null): boolean => main !== null && main === mainConnection() && main.connectionState !== "closed";

// The unacked map keeps a zero batch compact; a relay that never said it can carry that form gets the full buffer.
function post(id: number, message: PageMessage): void {
  if (port === null) return;
  try {
    port.postMessage({ id, message: message.type === "pcm" && !relayZero ? expandZero(message) : message } satisfies ToRelay);
  } catch {
    // the relay is gone; the message stays unacked and is replayed to the next one
  }
}

function send(message: PageMessage): void {
  const id = nextId++;
  const bytes = message.type === "pcm" ? Math.max(256, message.pcm.byteLength) : 256; // a zero batch is not free
  unacked.set(id, { message, bytes, sentAt: performance.now() });
  unackedBytes += bytes;
  while (unackedBytes > UNACKED_LIMIT_BYTES && unacked.size > 1) {
    const [oldest, entry] = unacked.entries().next().value!;
    unacked.delete(oldest);
    unackedBytes -= entry.bytes;
    evicted++;
  }
  post(id, message);
  // The oldest messages went, the devices' names among them (Meet names a device once): repeated after the newest, at
  // most every 30 s while the outage lasts, so the audio kept is not left without them.
  if (evicted > evictedResent && performance.now() - resentAt > 30_000) {
    evictedResent = evicted;
    resentAt = performance.now();
    safe(resendChannelState);
  }
}

// The relay keeps a bounded retry list; whatever it had to let go (a long service outage) is offered again from here,
// oldest first, so the page realm stays the single place that decides what is lost. Each ack lets the next go
// (reoffer.ts); the interval covers the time nothing is acknowledged, and a timeout the time an ack found the re-offer
// budget spent. Only an ack sets that timeout, never a timer's callback: a timer set from a timer is a chain, which a
// hidden tab throttles to once a minute (its callback finds the whole budget free and needs no next one).
const reoffers = new Reoffers();
let reofferLater: ReturnType<typeof setTimeout> | null = null;
function reoffer(fromAck = false): void {
  if (port === null) return;
  const wait = reoffers.fill(unacked, performance.now(), (id, entry) => post(id, entry.message));
  if (wait !== null && fromAck && reofferLater === null) reofferLater = setTimeout(() => { reofferLater = null; safe(reoffer); }, wait);
}
setInterval(() => safe(reoffer), 5_000);

function onRelay(event: MessageEvent<ToPage>): void {
  const data = event.data;
  if (typeof data !== "object" || data === null) return;
  if ("ping" in data) lastPing = performance.now();
  else if ("ack" in data && typeof data.ack === "number") {
    const entry = unacked.get(data.ack);
    if (entry !== undefined) {
      unacked.delete(data.ack);
      unackedBytes -= entry.bytes;
    }
    safe(() => reoffer(true));
  } else if ("resend" in data) safe(resendChannelState);
  else if ("recording" in data && typeof data.recording === "boolean") {
    recordingChoice = data.recording;
    safe(() => setRecording(data.recording));
  }
  else if ("language" in data && (data.language === null || typeof data.language === "string")) {
    const meeting = typeof data.meeting === "string" ? data.meeting : null;
    languageChoice = data.language === null ? null : { meeting, language: data.language };
    safe(() => setCallLanguage(data.language));
  }
  else if ("defaultLanguage" in data && typeof data.defaultLanguage === "string") safe(() => setDefaultLanguage(data.defaultLanguage));
  else if ("cc" in data && typeof data.cc === "boolean") safe(() => setCaptionsShown(data.cc));
  else if ("ccOff" in data && (data.ccOff === null || typeof data.ccOff === "string")) {
    ccOffChoice = data.ccOff === null ? null : { meeting: data.ccOff, main: mainConnection() };
  }
  else if ("stalled" in data) safe(captionsStalled);
  else if ("zero" in data && data.zero === 1) relayZero = true;
}

window.addEventListener("message", (event) => {
  const hello = event.data?.[MAIN_HELLO] as { nonce?: unknown; proof?: unknown } | undefined;
  if (event.source !== window || hello === undefined || event.ports.length !== 1) return;
  const offered = event.ports[0]!;
  const { nonce, proof } = hello;
  if (typeof nonce !== "string" || typeof proof !== "string" || usedNonces.has(nonce)) return;
  usedNonces.add(nonce);
  void linkProof(digest, __GMC_LINK_SECRET__, nonce).then((expected) => {
    // Only a relay that knows the build secret, and only while the current relay is silent (none yet, or orphaned by
    // an extension update), may take the stream.
    if (expected !== proof || (port !== null && performance.now() - lastPing < 3000)) return;
    port?.close();
    port = offered;
    relayZero = false; // until this relay says otherwise: the replay below goes out in full
    port.onmessage = onRelay;
    lastPing = performance.now();
    port.postMessage({
      welcome: page,
      ...(recordingChoice === null ? {} : { recording: recordingChoice }),
      ...(languageChoice === null ? {} : { language: languageChoice }),
      // Only while the call it was made in stands: a rejoin while no relay listened is a new call.
      ...(ccOffChoice === null || !stillInCall(ccOffChoice.main) ? {} : { ccOff: ccOffChoice.meeting }),
    } satisfies ToRelay);
    for (const [id, entry] of unacked) post(id, entry.message);
  }).catch(() => undefined);
});

function event(name: string, data: Record<string, unknown> = {}): void {
  send({ type: "event", page, t: Date.now(), name, data });
}

// ---- stream readers ----------------------------------------------------------------------------------------------

interface AudioFrame {
  numberOfFrames: number;
  numberOfChannels: number;
  sampleRate: number;
  timestamp: number; // microseconds
  copyTo(destination: Float32Array, options: { planeIndex: number; format: "f32-planar" }): void;
  close(): void;
}
interface Processor {
  readable: ReadableStream<AudioFrame>;
}

function processorFor(track: MediaStreamTrack): Processor {
  const Ctor = (globalThis as unknown as { MediaStreamTrackProcessor?: unknown }).MediaStreamTrackProcessor;
  if (typeof Ctor !== "function") throw new Error("MediaStreamTrackProcessor unavailable");
  // A large queue: the default of 10 frames is 100 ms, and Meet's main thread stalls longer than that.
  try {
    return new (Ctor as new (init: { track: MediaStreamTrack; maxBufferSize: number }) => Processor)({ track, maxBufferSize: 500 });
  } catch {
    return new (Ctor as new (t: MediaStreamTrack, n: number) => Processor)(track, 500);
  }
}

interface Reader {
  stop(): void;
}
const readingTracks = new WeakSet<MediaStreamTrack>();
const flushers = new Set<Batcher>();
let streamCounter = 0;

// `share`: the user's shared audio, marked on every batch (PcmBatch.share).
function readTrack(track: MediaStreamTrack, kind: StreamKind, info: Record<string, unknown>, share = false): Reader | null {
  if (readingTracks.has(track) || track.kind !== "audio" || track.readyState === "ended") return null;
  readingTracks.add(track);
  const key = `${kind}-${++streamCounter}`;
  let reader: ReadableStreamDefaultReader<AudioFrame>;
  try {
    reader = processorFor(track).readable.getReader();
  } catch (error) {
    readingTracks.delete(track);
    event("reader.failed", { key, error: String(error) });
    return null;
  }
  event("reader.started", { key, kind, trackId: track.id, label: track.label, enabled: track.enabled, ...info });
  let stopped = false;
  const batcher = new Batcher(key, kind, share);
  flushers.add(batcher);
  void (async () => {
    try {
      for (;;) {
        const { value: frame, done } = await reader.read();
        if (done) break;
        if (stopped) {
          frame.close();
          break;
        }
        try {
          batcher.push(frame);
        } catch (error) {
          event("reader.frame_error", { key, error: String(error) });
        } finally {
          frame.close(); // exactly once: a leaked frame silently stalls the source
        }
      }
    } catch (error) {
      event("reader.error", { key, error: String(error) });
    } finally {
      batcher.flush();
      flushers.delete(batcher);
      readingTracks.delete(track); // the same track may be attached again later and must be read again
      event("reader.ended", { key, readyState: track.readyState, stopped });
    }
  })();
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      readingTracks.delete(track);
      void reader.cancel().catch(() => undefined);
    },
  };
}

window.addEventListener("pagehide", () => safe(() => flushers.forEach((b) => b.flush())));

// One stream into short batches of 16 kHz Int16 plus 100 ms RMS. Time is kept on the page's performance clock and
// converted to wall time only when a batch is sent, so a laptop sleep never skews the stream against the others.
class Batcher {
  private resampler: Resampler | null = null;
  private chunks: Float32Array[] = [];
  private length = 0;
  private t0Perf: number | null = null; // performance-clock ms of the first buffered sample
  private seq = 0;
  private lastEnd: number | null = null; // frame timestamp (us) just past the previous frame
  private offsetMs: number | null = null; // performance.now() - timestamp/1000, fixed per track
  private dropped = 0;

  constructor(private readonly key: string, private readonly kind: StreamKind, private readonly share: boolean) {}

  push(frame: AudioFrame): void {
    const frames = frame.numberOfFrames;
    const channels = Math.max(1, frame.numberOfChannels);
    const mono = new Float32Array(frames);
    const plane = new Float32Array(frames);
    for (let c = 0; c < channels; c++) {
      frame.copyTo(plane, { planeIndex: c, format: "f32-planar" });
      for (let i = 0; i < frames; i++) mono[i]! += plane[i]! / channels;
    }

    // Breakout-box timestamps are page-relative for WebAudio and capture tracks, but a generated track carries its
    // producer's clock. The offset is taken once per track and only re-taken if the clock jumps backwards.
    const gapUs = this.lastEnd === null ? 0 : frame.timestamp - this.lastEnd;
    if (this.offsetMs === null || gapUs < -50_000) {
      if (this.offsetMs !== null) event("stream.clock_reset", { key: this.key, jumpMs: Math.round(gapUs / 1000) });
      else event("stream.first_frame", { key: this.key, timestampUs: frame.timestamp, perfMs: performance.now(), rate: frame.sampleRate, channels, frames });
      this.flush();
      this.t0Perf = null;
      this.offsetMs = performance.now() - frame.timestamp / 1000;
    } else if (gapUs > 50_000) {
      event("stream.gap", { key: this.key, gapMs: Math.round(gapUs / 1000) });
      this.flush();
      this.t0Perf = null; // flush() leaves t0 at the continuation point; after a gap the batch starts at this frame
    }
    if (this.resampler === null || this.resampler.inputRate !== frame.sampleRate) {
      this.flush();
      this.resampler = new Resampler(frame.sampleRate, TARGET_RATE);
    }
    if (this.t0Perf === null) this.t0Perf = frame.timestamp / 1000 + this.offsetMs;
    this.lastEnd = frame.timestamp + (frames / frame.sampleRate) * 1e6;

    const out = this.resampler.push(mono);
    this.chunks.push(out);
    this.length += out.length;
    if (this.length >= TARGET_RATE * BATCH_SECONDS) this.flush();
  }

  flush(): void {
    if (this.length === 0 || this.t0Perf === null) {
      this.t0Perf = null;
      this.chunks = [];
      this.length = 0;
      return;
    }
    const all = new Float32Array(this.length);
    let offset = 0;
    for (const chunk of this.chunks) {
      all.set(chunk, offset);
      offset += chunk.length;
    }
    const rms: number[] = [];
    const window = TARGET_RATE / 10;
    for (let start = 0; start < all.length; start += window) {
      let sum = 0;
      const end = Math.min(all.length, start + window);
      for (let i = start; i < end; i++) sum += all[i]! * all[i]!;
      rms.push(Math.round(Math.sqrt(sum / (end - start)) * 1e5) / 1e5);
    }
    const wallT0 = Date.now() - (performance.now() - this.t0Perf);
    // Exact digital silence (a muted self track, an unused remote slot) is kept and sent without its bytes.
    const pcm = toInt16(all).buffer as ArrayBuffer;
    const zero = isAllZero(pcm);
    send({
      type: "pcm", page, key: this.key, kind: this.kind, seq: this.seq++, sampleRate: TARGET_RATE,
      t0: Math.round(wallT0), samples: all.length, rms, ...(zero ? { zero: true as const, pcm: new ArrayBuffer(0) } : { pcm }),
      ...(this.share ? { share: true as const } : {}),
    });
    // A contiguous continuation starts where this batch ended; a gap re-anchors through push().
    this.t0Perf += (all.length / TARGET_RATE) * 1000;
    this.chunks = [];
    this.length = 0;
    if (evicted > this.dropped) {
      event("transport.evicted", { batches: evicted });
      this.dropped = evicted;
    }
  }
}

// ---- own voice: the track Meet sends -----------------------------------------------------------------------------

const senderReaders = new WeakMap<RTCRtpSender, { track: MediaStreamTrack; reader: Reader | null }>();
const selfTracks = new WeakSet<MediaStreamTrack>();
const displayAudio = new DisplayAudio();

function isCaptureTrack(track: MediaStreamTrack): boolean {
  if (selfTracks.has(track)) return true;
  try {
    const { groupId } = track.getSettings();
    return typeof groupId === "string" && groupId !== "";
  } catch {
    return false;
  }
}

function onLocalTrack(sender: RTCRtpSender, track: MediaStreamTrack | null): void {
  const current = senderReaders.get(sender);
  if (current?.track === track) return;
  if (current !== undefined) {
    current.reader?.stop(); // replaceTrack(null) leaves the old track's sinks attached: stop reading it now
    senderReaders.delete(sender);
    event("self.replaced", { next: track?.id ?? null });
  }
  if (track === null || track.kind !== "audio" || track.readyState !== "live") return;
  const { kind, share } = displayAudio.sent(track);
  if (!share) selfTracks.add(track);
  const reader = readTrack(track, kind, { enabled: track.enabled, ...(share ? { share } : {}) }, share);
  senderReaders.set(sender, { track, reader });
  track.addEventListener("ended", () => safe(() => {
    const entry = senderReaders.get(sender);
    if (entry?.track === track) {
      entry.reader?.stop();
      senderReaders.delete(sender);
    }
  }));
}

// Replaces a global constructor with a Proxy while keeping instanceof, statics and prototype.constructor intact.
function proxyConstructor<T extends abstract new (...args: never[]) => object>(name: string, after: (instance: InstanceType<T>, args: unknown[]) => void): void {
  const target = window as unknown as Record<string, T>;
  const Native = target[name];
  if (typeof Native !== "function") return;
  const proxy = new Proxy(Native, {
    construct(nativeCtor, args, newTarget) {
      const instance = Reflect.construct(nativeCtor as unknown as new (...a: unknown[]) => object, args, newTarget) as InstanceType<T>;
      safe(() => after(instance, args));
      return instance;
    },
  });
  target[name] = proxy;
  safe(() => Object.defineProperty(Native.prototype, "constructor", { value: proxy, writable: true, configurable: true }));
}

function hookSenders(): void {
  proxyConstructor<typeof RTCPeerConnection>("RTCPeerConnection", (pc) => {
    safe(() => watchPeerConnection(pc));
    for (const name of ["addTrack", "addTransceiver"] as const) {
      const original = pc[name] as (...a: unknown[]) => unknown;
      if (typeof original !== "function") continue;
      Object.defineProperty(pc, name, {
        configurable: true,
        writable: true,
        value: function (this: RTCPeerConnection, ...callArgs: unknown[]) {
          const result = original.apply(this, callArgs);
          safe(() => {
            const sender = name === "addTrack" ? (result as RTCRtpSender) : (result as RTCRtpTransceiver | undefined)?.sender;
            if (sender !== undefined) onLocalTrack(sender, sender.track ?? null);
          });
          return result;
        },
      });
    }
  });

  const proto = window.RTCRtpSender?.prototype;
  const nativeReplace = proto?.replaceTrack;
  if (proto !== undefined && typeof nativeReplace === "function") {
    proto.replaceTrack = function (this: RTCRtpSender, track: MediaStreamTrack | null): Promise<void> {
      safe(() => onLocalTrack(this, track)); // before the native call: the old track must stop being read now
      return nativeReplace.call(this, track);
    };
  }
}

// ---- remote voices: Meet's WebAudio graph ------------------------------------------------------------------------

const contextReaders = new WeakMap<BaseAudioContext, Reader[]>();
const watchedContexts = new WeakSet<BaseAudioContext>();
const nodeIds = new WeakMap<object, string>();
let nodeCounter = 0;
let edgeEvents = 0;

const idOf = (node: object): string => {
  let id = nodeIds.get(node);
  if (id === undefined) {
    id = `${(node as { constructor?: { name?: string } }).constructor?.name ?? "?"}#${++nodeCounter}`;
    nodeIds.set(node, id);
  }
  return id;
};

function watchContext(context: BaseAudioContext): void {
  if (watchedContexts.has(context)) return;
  watchedContexts.add(context);
  event("context.seen", { id: idOf(context), rate: context.sampleRate, state: context.state, top: window === window.top });
  context.addEventListener("statechange", () => safe(() => {
    event("context.state", { id: idOf(context), state: context.state });
    if (context.state !== "closed") return;
    for (const reader of contextReaders.get(context) ?? []) reader.stop();
    contextReaders.delete(context);
    mixTaps.delete(context);
  }));
}

function remember(context: BaseAudioContext, reader: Reader | null): void {
  if (reader === null) return;
  const list = contextReaders.get(context) ?? [];
  list.push(reader);
  contextReaders.set(context, list);
}

// A source is read at the output of Meet's own source node, not from its track: a WebRTC receiver track delivers
// no frames to a MediaStreamTrackProcessor (measured in a real browser on 2026-09-23), while the node's output is
// the decoded audio WebAudio pulls for Meet, whatever kind of track feeds it.
const sourceTaps = new WeakMap<AudioNode, MediaStreamAudioDestinationNode>();
const tappedSources = new WeakSet<AudioNode>();

function tapSourceNode(node: AudioNode, context: BaseAudioContext, info: Record<string, unknown>, share: boolean): void {
  if (!(context instanceof AudioContext)) return;
  let dest = sourceTaps.get(node);
  if (dest === undefined) {
    dest = nativeCreateDestination.call(context);
    dest.channelCount = 1;
    dest.channelCountMode = "explicit";
    sourceTaps.set(node, dest);
    const track = dest.stream.getAudioTracks()[0];
    if (track !== undefined) remember(context, readTrack(track, "source", info, share));
  }
  if (!tappedSources.has(node)) {
    nativeConnect.call(node, dest);
    tappedSources.add(node);
  }
}

// A node fed by the user's shared audio is read as shared audio, like its sender (display-audio.ts). Meet may send a
// track it made of that audio in WebAudio instead of the audio itself: that one is read from its sender as the user's
// own voice, and only this copy tells the service what in it is the presentation (and so echo in the user's words).
// When Meet sends the shared track itself too, the service keeps one of the two.
function onSource(via: string, node: AudioNode | null, tracks: MediaStreamTrack[], context: BaseAudioContext | null): void {
  let share = false;
  for (const track of tracks) {
    const shared = displayAudio.has(track);
    const capture = !shared && isCaptureTrack(track);
    event("source.created", { via, trackId: track.id, label: track.label, capture, ...(shared ? { share: true } : {}), context: context ? idOf(context) : null });
    if (capture) return; // a node fed by a capture device is never read, whatever else it carries
    share ||= shared;
  }
  if (tracks.length === 0) return;
  const info = { via, label: tracks[0]!.label, rate: context?.sampleRate ?? null, ...(share ? { share } : {}) };
  if (node !== null && context !== null) {
    watchContext(context);
    tapSourceNode(node, context, info, share);
  } else {
    for (const track of tracks) readTrack(track, "source", info, share); // an element has no node to tap
  }
}

function hookSourceNodes(): void {
  const proto = AudioContext.prototype;
  const nativeStreamSource = proto.createMediaStreamSource;
  proto.createMediaStreamSource = function (this: AudioContext, stream: MediaStream): MediaStreamAudioSourceNode {
    const node = nativeStreamSource.call(this, stream);
    safe(() => onSource("createMediaStreamSource", node, stream.getAudioTracks(), this));
    return node;
  };

  const withTrackSource = proto as unknown as { createMediaStreamTrackSource?: (t: MediaStreamTrack) => AudioNode };
  const nativeTrackSource = withTrackSource.createMediaStreamTrackSource;
  if (typeof nativeTrackSource === "function") {
    withTrackSource.createMediaStreamTrackSource = function (this: AudioContext, track: MediaStreamTrack): AudioNode {
      const node = nativeTrackSource.call(this, track);
      safe(() => onSource("createMediaStreamTrackSource", node, [track], this));
      return node;
    };
  }

  proxyConstructor<typeof MediaStreamAudioSourceNode>("MediaStreamAudioSourceNode", (node, args) => {
    const stream = (args[1] as MediaStreamAudioSourceOptions | undefined)?.mediaStream;
    if (stream !== undefined) onSource("MediaStreamAudioSourceNode", node, stream.getAudioTracks(), args[0] as BaseAudioContext);
  });
  proxyConstructor<typeof AudioContext>("AudioContext", (context) => watchContext(context));
  proxyConstructor<typeof AudioWorkletNode>("AudioWorkletNode", (node, args) => {
    event("audio.worklet_node", { processor: String(args[1]).slice(0, 80), inputs: node.numberOfInputs, outputs: node.numberOfOutputs, id: idOf(node) });
  });

  // Meet played no <audio> element in August; if it does now, the element path must not go unnoticed.
  const descriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "srcObject");
  const nativeSet = descriptor?.set;
  if (descriptor !== undefined && nativeSet !== undefined) {
    Object.defineProperty(HTMLMediaElement.prototype, "srcObject", {
      ...descriptor,
      set(this: HTMLMediaElement, value: MediaProvider | null) {
        nativeSet.call(this, value);
        safe(() => {
          if (value instanceof MediaStream && value.getAudioTracks().length > 0) {
            event("element.srcObject", { tag: this.tagName, tracks: value.getAudioTracks().length, muted: this.muted });
            onSource("srcObject", null, value.getAudioTracks(), null);
          }
        });
      },
    });
  }
  const nativePlay = HTMLMediaElement.prototype.play;
  let plays = 0;
  HTMLMediaElement.prototype.play = function (this: HTMLMediaElement): Promise<void> {
    safe(() => {
      if (plays++ < 50) {
        const stream = this.srcObject instanceof MediaStream ? this.srcObject : null;
        event("element.play", { tag: this.tagName, srcObjectAudio: stream?.getAudioTracks().length ?? 0, src: this.currentSrc.slice(0, 40), muted: this.muted });
      }
    });
    return nativePlay.call(this);
  };
}

const mixTaps = new WeakMap<BaseAudioContext, MediaStreamAudioDestinationNode>();
const tappedOutputs = new WeakMap<AudioNode, Set<number>>();

function hookSpeakers(): void {
  const proto = AudioNode.prototype;

  (proto as unknown as { connect: unknown }).connect = function (this: AudioNode, ...args: unknown[]): unknown {
    const result = nativeConnect.apply(this, args);
    safe(() => {
      const target = args[0];
      if (edgeEvents < 300 && typeof target === "object" && target !== null) {
        edgeEvents++;
        event("graph.connect", { from: idOf(this), to: idOf(target), output: args[1] ?? 0, context: idOf(this.context) });
      }
      // A source node whose outputs Meet cut with a bare disconnect() is reconnected to its tap on its next use.
      const sourceTap = sourceTaps.get(this);
      if (sourceTap !== undefined && !tappedSources.has(this)) {
        nativeConnect.call(this, sourceTap);
        tappedSources.add(this);
      }
      if (!(target instanceof AudioDestinationNode) || !(this.context instanceof AudioContext)) return;
      watchContext(this.context);
      let tap = mixTaps.get(this.context);
      if (tap === undefined) {
        tap = nativeCreateDestination.call(this.context);
        mixTaps.set(this.context, tap);
        const track = tap.stream.getAudioTracks()[0];
        if (track !== undefined) remember(this.context, readTrack(track, "mix", { rate: this.context.sampleRate, context: idOf(this.context) }));
      }
      const output = typeof args[1] === "number" ? args[1] : 0;
      const outputs = tappedOutputs.get(this) ?? new Set<number>();
      if (!outputs.has(output)) {
        nativeConnect.call(this, tap, output);
        outputs.add(output);
        tappedOutputs.set(this, outputs);
        event("mix.connected", { node: idOf(this), output });
      }
    });
    return result;
  };

  // Keep the tap a mirror of the speakers. A bare disconnect() or disconnect(output) already removes our connection
  // too, so the node must be tapped again on its next connect; disconnect(destination) must detach the tap as well.
  (proto as unknown as { disconnect: unknown }).disconnect = function (this: AudioNode, ...args: unknown[]): unknown {
    const result = nativeDisconnect.apply(this, args);
    safe(() => {
      if (args.length === 0 || typeof args[0] === "number") tappedSources.delete(this);
      const outputs = tappedOutputs.get(this);
      if (outputs === undefined) return;
      if (args.length === 0) tappedOutputs.delete(this);
      else if (typeof args[0] === "number") outputs.delete(args[0]);
      else if (args[0] instanceof AudioDestinationNode) {
        const tap = mixTaps.get(this.context);
        tappedOutputs.delete(this);
        if (tap !== undefined) nativeDisconnect.call(this, tap);
      }
    });
    return result;
  };
}

const hookDisplayAudio = () => displayAudio.install(window as unknown as DisplayScope);
for (const install of [hookDisplayAudio, hookSenders, hookSourceNodes, hookSpeakers, () => installMeetChannels(event)]) {
  try {
    install();
  } catch (error) {
    event("hook.install_failed", { hook: install.name, error: String(error) });
  }
}
event("page.loaded", { url: location.pathname, top: window === window.top, readyState: document.readyState, ua: navigator.userAgent });
