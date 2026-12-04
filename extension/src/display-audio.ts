// The user's own shared audio (main.ts): "Also share tab audio" when presenting a Chrome tab, or a screen's system
// audio. Meet sends it to the others on a sender of its own, on the presentation's own connection, next to the
// microphone's. Read there like the microphone, it was a second "self" stream that the service summed with the user's
// voice: whatever a shared video said became the user's own words.
//
// The track tells it apart, the connection cannot: which connection is Meet's main one is known only once its data
// channels open, and the microphone's sender is often added before that, in the lobby. Only a track getDisplayMedia
// returned, or a clone of one, is shared audio. It is marked as Meet receives it (our handler on the promise comes
// before any of Meet's), so it is known by the time Meet attaches it to a sender, or feeds it into WebAudio: a source
// node it feeds is read as shared audio too (main.ts onSource). A track Meet makes of it there is not marked: sent, it
// is read as the user's own voice, as before, and the service drops from it what the node's copy says as echo.
//
// Nothing here may throw into Meet: every hook calls the native first and returns its result unchanged.

import type { StreamKind } from "./shared";

const safe = (fn: () => void): void => {
  try {
    fn();
  } catch {
    // never propagate into the page
  }
};

/** The page's constructors whose prototypes are hooked (the window; fakes in tests). */
export interface DisplayScope {
  MediaDevices?: { prototype: MediaDevices };
  MediaStream?: { prototype: MediaStream };
  MediaStreamTrack?: { prototype: MediaStreamTrack };
}

/**
 * How a track Meet sends is read: the microphone as the user's own voice ("self"); shared audio as a stream of its own,
 * `source` on the wire (the kind every daemon takes: an older one reads it as someone else's audio, never the user's)
 * with `share` on each of its batches, which a daemon that knows it transcribes as the presentation.
 */
export interface SentStream { kind: StreamKind; share: boolean }

export class DisplayAudio {
  private readonly tracks = new WeakSet<object>();

  /** Whether a track is shared tab or screen audio: one getDisplayMedia returned, or a clone of one. */
  has(track: MediaStreamTrack): boolean {
    return this.tracks.has(track);
  }

  /** What a track attached to a sender is read as. */
  sent(track: MediaStreamTrack): SentStream {
    return this.has(track) ? { kind: "source", share: true } : { kind: "self", share: false };
  }

  /** Hooks getDisplayMedia and the two clone methods on the page's prototypes, before any Meet script runs. */
  install(scope: DisplayScope): void {
    const marks = this.tracks;
    const devices = scope.MediaDevices?.prototype;
    const nativeDisplay = devices?.getDisplayMedia as ((this: MediaDevices, ...args: unknown[]) => Promise<MediaStream>) | undefined;
    if (devices !== undefined && typeof nativeDisplay === "function") {
      const mark = (stream: MediaStream) => safe(() => { for (const track of stream.getAudioTracks()) marks.add(track); });
      devices.getDisplayMedia = function (this: MediaDevices, ...args: unknown[]): Promise<MediaStream> {
        const result = nativeDisplay.apply(this, args);
        // A refusal (the picker cancelled) is Meet's to handle: ours only keeps it from being reported as unhandled.
        safe(() => void result.then(mark, () => undefined));
        return result;
      };
    }

    const trackProto = scope.MediaStreamTrack?.prototype;
    const nativeClone = trackProto?.clone;
    if (trackProto !== undefined && typeof nativeClone === "function") {
      trackProto.clone = function (this: MediaStreamTrack): MediaStreamTrack {
        const copy = nativeClone.call(this);
        safe(() => { if (marks.has(this)) marks.add(copy); });
        return copy;
      };
    }
    // A stream's clone copies its tracks without MediaStreamTrack.clone, in the same order.
    const streamProto = scope.MediaStream?.prototype;
    const nativeStreamClone = streamProto?.clone;
    if (streamProto !== undefined && typeof nativeStreamClone === "function") {
      streamProto.clone = function (this: MediaStream): MediaStream {
        const copy = nativeStreamClone.call(this);
        safe(() => {
          const from = this.getAudioTracks(), to = copy.getAudioTracks();
          if (from.length === to.length) from.forEach((track, i) => { if (marks.has(track)) marks.add(to[i]!); });
        });
        return copy;
      };
    }
  }
}
