// Whether the STT provider takes the configured key, for /v2/status (`stt.key`: ok | missing | rejected) and for the
// calls a refused key holds back.
//
// A finish the provider refused (401/402/403, or a 429 refusing the quota or billing: the key or the balance) marks its
// attempts.json `account` and waits at the longest retry delay at once (finish.ts), unless the key changed while that
// finish ran: then the refusal was for the old key, and neither the key nor the call is held. While a key is rejected,
// a 0.5 s silent transcription probes the provider every 30 minutes; when it goes through (a top-up), or the STT
// settings change (a new key in config.json, noticed on the next sweep or on POST /v2/config/reload), or the user asks
// (POST /v2/stt/retry), the waiting calls lose their nextAt and the finisher is woken, so they are finished at once
// instead of hours later. A daemon that starts with such calls waiting probes a minute after its start. The calls that
// wait because the service was unreachable for most of their speech (attempts.json `unreachable`, finish.ts) are
// released the same way, but never make the key count as rejected: a probe that goes through, new settings and `stt
// retry` all say the service may answer now.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { CALL_ID } from "../../../extension/src/shared";
import { readJson, writeJsonAtomic, type Log } from "../files";
import type { Attempts } from "../finish";
import { isAccountError } from "./deepinfra";
import { createSttProvider, sttFingerprint, type SttSettings } from "./provider";

export const PROBE_EVERY_MS = 30 * 60_000;
export const FIRST_PROBE_MS = 60_000;
const PROBE_SAMPLES = 8_000; // 0.5 s at 16 kHz

export type ProbeResult = "ok" | "rejected" | "error";
export type SttKeyState = "ok" | "missing" | "rejected";

/** One tiny silent transcription with the given settings and key; WAV, one attempt of a minute. */
export async function probeStt(stt: SttSettings, apiKey: string, fetchImpl?: (url: string, init: RequestInit) => Promise<Response>): Promise<ProbeResult> {
  try {
    await createSttProvider(stt, apiKey).transcribe(new Int16Array(PROBE_SAMPLES), { language: "en", encode: null, timeouts: [60_000], fetch: fetchImpl });
    return "ok";
  } catch (error) {
    return isAccountError(error) ? "rejected" : "error";
  }
}

// attempts.json of a call held back by a refused key; `stt` + an HTTP 401/402/403 text for those written before `account`.
const ACCOUNT_TEXT = /HTTP 40[123]\b/u;
const waitsOnAccount = (a: Attempts | null): boolean =>
  a !== null && typeof a.nextAt === "number" && (a.account === true || (a.stt === true && typeof a.error === "string" && ACCOUNT_TEXT.test(a.error)));

/** The unfinished calls held back by a refused key. */
export function accountWaits(callsDir: string): string[] {
  if (!existsSync(callsDir)) return [];
  return readdirSync(callsDir).sort().filter((name) => {
    if (!CALL_ID.test(name) || existsSync(join(callsDir, name, "done.json"))) return false;
    return waitsOnAccount(readJson<Attempts>(join(callsDir, name, "attempts.json")));
  });
}

/** The unfinished calls that wait because the service was unreachable for most of their speech. */
export function unreachableWaits(callsDir: string): string[] {
  if (!existsSync(callsDir)) return [];
  return readdirSync(callsDir).sort().filter((name) => {
    if (!CALL_ID.test(name) || existsSync(join(callsDir, name, "done.json"))) return false;
    const a = readJson<Attempts>(join(callsDir, name, "attempts.json"));
    return a !== null && typeof a.nextAt === "number" && a.unreachable === true;
  });
}

/** Clears nextAt of every call held back by a refused key (the attempt count stays); returns their names. */
export function releaseAccountWaits(callsDir: string, log: Log, names: readonly string[] = accountWaits(callsDir)): string[] {
  const released: string[] = [];
  for (const name of names) {
    const path = join(callsDir, name, "attempts.json");
    try {
      const { nextAt: _nextAt, ...rest } = readJson<Attempts>(path) ?? {};
      writeJsonAtomic(path, rest);
      released.push(name);
    } catch (error) {
      log(`could not release ${name} for another try: ${String(error)}`);
    }
  }
  return released;
}

export interface SttMonitorOptions {
  callsDir: string;
  /** The configured provider and its key (null: none configured), read on every use. */
  settings: () => { stt: SttSettings; apiKey: string | null };
  log: Log;
  /** Wakes the finisher once waiting calls were released (the daemon: finisher.release() + sweep()). */
  wake: () => void;
  probe?: (stt: SttSettings, apiKey: string) => Promise<ProbeResult>;
  probeEveryMs?: number;
  firstProbeMs?: number;
}

export class SttMonitor {
  private rejected: { reason: string; since: number } | null = null;
  private fingerprint: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(private readonly o: SttMonitorOptions) {}

  /** Remembers the current settings and, when calls already wait on a refused key, probes a minute from now. */
  start(): void {
    this.check();
    const waiting = accountWaits(this.o.callsDir);
    if (waiting.length > 0) {
      this.rejected = { reason: `${waiting.length} call(s) wait for the provider to accept the key`, since: Date.now() };
      this.schedule(this.o.firstProbeMs ?? FIRST_PROBE_MS);
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  keyState(): SttKeyState {
    if ((this.o.settings().apiKey ?? "") === "") return "missing";
    return this.rejected !== null ? "rejected" : "ok";
  }

  /** Why the key is rejected, while it is. */
  reason(): string | null {
    return this.rejected?.reason ?? null;
  }

  /** The provider refused the key or the balance while finishing a call. */
  refused(reason: string): void {
    if (this.rejected === null) this.o.log(`stt: the provider refused the key or the balance (${reason}); probing every ${Math.round((this.o.probeEveryMs ?? PROBE_EVERY_MS) / 60_000)} min`);
    this.rejected = { reason, since: Date.now() };
    if (this.timer === null) this.schedule(this.o.probeEveryMs ?? PROBE_EVERY_MS);
  }

  /**
   * Compares the STT settings with the last ones seen: a new key, provider, model or endpoint forgets the rejection and
   * releases the waiting calls. Returns whether they changed. Cheap: called on every sweep.
   */
  check(): boolean {
    const { stt, apiKey } = this.o.settings();
    const next = sttFingerprint(stt, apiKey);
    const previous = this.fingerprint;
    this.fingerprint = next;
    if (previous === null || previous === next) return false;
    this.o.log("stt: the provider settings or the key changed; calls waiting on the old key are tried again");
    this.clear();
    return true;
  }

  /** POST /v2/stt/retry: forget the rejection, release the waiting calls now. Returns how many were released. */
  retry(): number {
    return this.clear();
  }

  /** One probe now (the timer's, or a test's); a success releases the waiting calls. */
  async probeNow(): Promise<ProbeResult> {
    const { stt, apiKey } = this.o.settings();
    if (apiKey === null || apiKey === "") return "rejected";
    let result: ProbeResult;
    try {
      result = await (this.o.probe ?? probeStt)(stt, apiKey);
    } catch {
      result = "error";
    }
    if (result === "ok" && this.rejected !== null) {
      this.o.log("stt: the provider accepts the key again");
      this.clear();
    }
    return result;
  }

  private clear(): number {
    this.rejected = null;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    const waiting = [...new Set([...accountWaits(this.o.callsDir), ...unreachableWaits(this.o.callsDir)])].sort();
    const released = releaseAccountWaits(this.o.callsDir, this.o.log, waiting);
    if (released.length > 0) this.o.log(`stt: ${released.length} waiting call(s) released: ${released.join(", ")}`);
    try {
      this.o.wake();
    } catch (error) {
      this.o.log(`stt: could not wake the finisher: ${String(error)}`);
    }
    return released.length;
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.rejected === null || this.stopped) return;
      void this.probeNow().then(() => {
        if (this.rejected !== null) this.schedule(this.o.probeEveryMs ?? PROBE_EVERY_MS);
      });
    }, ms);
  }
}
