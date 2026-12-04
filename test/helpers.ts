import { join } from "node:path";
import type { Embedder, InputType } from "../src/embed";
import { normalize } from "../src/core/vectors";
import type { MeetingTranscript, TranscriptTurn } from "../src/core/transcript";
import { loadConfig, type Config } from "../src/config";

/** The repository root, for tests that read tracked files (docs, prompts, package.json). */
export const REPO_ROOT = join(import.meta.dir, "..");

/** The built-in defaults with an in-memory database, as a hermetic test's configuration: no env, no config file. */
export function testConfig(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ env: {}, home: "/home/u", readFile: () => null }), dbPath: ":memory:", ...over };
}

// Bag-of-words hashed into `dim` buckets, normalized → texts sharing words get
// similar vectors (so "billing" query lands near a chunk containing "billing").
export class FakeEmbedder implements Embedder {
  constructor(public readonly model = "fake-1", public readonly dim = 64) {}
  async embed(texts: string[], _t: InputType): Promise<Float32Array[]> {
    return texts.map((text) => {
      const v = new Float32Array(this.dim);
      for (const tok of text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)) {
        let h = 0; for (const ch of tok) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
        v[h % this.dim] += 1;
      }
      return normalize(v);
    });
  }
}

/** Minimal valid transcript for tests. Override only what
 *  a specific test verifies. */
export function transcript(over: Partial<MeetingTranscript> & { id: string }): MeetingTranscript {
  return {
    title: null, meetingDate: null, duration: null, hostEmail: null, organizerEmail: null,
    meetingLink: null, calendarType: null, sourceUrl: null, sourceCreatedAt: null,
    participants: [], speakers: [], turns: [],
    ...over,
  };
}

export function turn(index: number, text: string, over: Partial<TranscriptTurn> = {}): TranscriptTurn {
  return { index, text, speakerId: null, speakerName: null, startTime: null, endTime: null, sentiment: null, ...over };
}
