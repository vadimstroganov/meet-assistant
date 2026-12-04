// The page realm's mark on the user's shared audio (extension/src/display-audio.ts): a track getDisplayMedia returned,
// or a clone of one, is read from its sender as a stream of its own; the microphone stays the user's voice. Fake
// MediaDevices / MediaStream / MediaStreamTrack classes stand in for the browser's; their prototypes are hooked the
// way main.ts hooks the page's.
import { expect, test } from "bun:test";
import { DisplayAudio, type DisplayScope } from "../../extension/src/display-audio";

let ids = 0;
class FakeTrack {
  readonly id = `track-${++ids}`;
  constructor(readonly kind: "audio" | "video") {}
  clone(): FakeTrack {
    return new FakeTrack(this.kind);
  }
}
class FakeStream {
  constructor(private readonly tracks: FakeTrack[]) {}
  getAudioTracks(): FakeTrack[] {
    return this.tracks.filter((t) => t.kind === "audio");
  }
  // As the browser's: the tracks are copied without MediaStreamTrack.prototype.clone.
  clone(): FakeStream {
    return new FakeStream(this.tracks.map((t) => new FakeTrack(t.kind)));
  }
}
// What the browser's getDisplayMedia and getUserMedia answer next; `refuse` is the picker cancelled.
let picked: FakeStream | null = null;
let refuse: Error | null = null;
class FakeDevices {
  getDisplayMedia(_options?: unknown): Promise<FakeStream> {
    if (refuse !== null) return Promise.reject(refuse);
    return Promise.resolve(picked!);
  }
  getUserMedia(_options?: unknown): Promise<FakeStream> {
    return Promise.resolve(new FakeStream([new FakeTrack("audio")]));
  }
}

const scope = { MediaDevices: FakeDevices, MediaStream: FakeStream, MediaStreamTrack: FakeTrack } as unknown as DisplayScope;
const display = new DisplayAudio();
display.install(scope);
const devices = new FakeDevices();
const sent = (track: FakeTrack) => display.sent(track as unknown as MediaStreamTrack);

test("shared tab audio is known by the time Meet has the stream; the microphone and the shared video are not", async () => {
  const audio = new FakeTrack("audio"), video = new FakeTrack("video");
  picked = new FakeStream([video, audio]);
  const promise = devices.getDisplayMedia({ audio: true, video: true });
  // Meet's own continuation already sees the mark: it attaches the track to a sender right there.
  const seen = await promise.then((stream) => stream.getAudioTracks().map((t) => sent(t)));
  expect(seen).toEqual([{ kind: "source", share: true }]);
  expect(sent(video)).toEqual({ kind: "self", share: false });
  const mic = (await devices.getUserMedia({ audio: true })).getAudioTracks()[0]!;
  expect(sent(mic)).toEqual({ kind: "self", share: false });
});

test("a clone of shared audio is shared audio, through the track or through its stream; a clone of the microphone is not", async () => {
  const audio = new FakeTrack("audio");
  picked = new FakeStream([audio]);
  const stream = await devices.getDisplayMedia({ audio: true });
  const copy = audio.clone();
  expect(sent(copy)).toEqual({ kind: "source", share: true });
  expect(sent(copy.clone())).toEqual({ kind: "source", share: true });
  expect(sent(stream.clone().getAudioTracks()[0]!)).toEqual({ kind: "source", share: true });
  const mic = (await devices.getUserMedia({ audio: true })).getAudioTracks()[0]!;
  expect(sent(mic.clone())).toEqual({ kind: "self", share: false });
});

test("Meet gets exactly what the browser answered: the same stream, the same refusal, the same exception", async () => {
  picked = new FakeStream([new FakeTrack("audio")]);
  expect(await devices.getDisplayMedia()).toBe(picked);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => void unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    refuse = new Error("NotAllowedError: Permission denied");
    await expect(devices.getDisplayMedia()).rejects.toBe(refuse);
    await Bun.sleep(10);
    expect(unhandled).toEqual([]); // our own handler on the promise never reports the user's refusal
  } finally {
    refuse = null;
    process.off("unhandledRejection", onUnhandled);
  }
  // A browser that throws right away (no user gesture) throws the same error to Meet.
  class Throwing {
    getDisplayMedia(): Promise<FakeStream> {
      throw new TypeError("getDisplayMedia must be called from a user gesture handler");
    }
  }
  new DisplayAudio().install({ MediaDevices: Throwing } as unknown as DisplayScope);
  expect(() => new Throwing().getDisplayMedia()).toThrow("getDisplayMedia must be called from a user gesture handler");
});

test("a page without screen capture or clone methods installs nothing and throws nothing", () => {
  const bare = new DisplayAudio();
  expect(() => bare.install({})).not.toThrow();
  expect(() => bare.install({ MediaDevices: class {}, MediaStream: class {}, MediaStreamTrack: class {} } as unknown as DisplayScope)).not.toThrow();
  expect(bare.sent(new FakeTrack("audio") as unknown as MediaStreamTrack)).toEqual({ kind: "self", share: false });
});
