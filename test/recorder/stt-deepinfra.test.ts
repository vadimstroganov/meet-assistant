// The DeepInfra client's deadlines and retries, with an injected fetch and sleep; two tests use real fetch on a local server.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { accountRefusal, isAccountError, SttError, sttTimeouts, transcribe, type TranscribeOptions } from "../../src/recorder/stt/deepinfra";

const OK_BODY = JSON.stringify({ text: " Привет", language: "ru", segments: [{ start: 0, end: 1, text: " Привет" }], words: [{ start: 0.1, end: 0.6, word: "Привет" }] });
const ok = () => new Response(OK_BODY, { status: 200, headers: { "x-request-id": "r1" } });
const status = (code: number, headers: Record<string, string> = {}) => new Response(`{"error":"${code}"}`, { status: code, headers });
const timeout = () => Promise.reject(new DOMException("The operation timed out.", "TimeoutError"));
const seconds = (s: number) => new Int16Array(Math.round(s * 16_000));

type Step = () => Response | Promise<Response>;

// Plays the steps in order, one per HTTP attempt, and records what transcribe did around them.
function script(steps: Step[], extra: Partial<TranscribeOptions> = {}) {
  const deadlines: number[] = [];
  const sleeps: number[] = [];
  let calls = 0;
  const opts: TranscribeOptions = {
    language: "ru",
    fetch: async () => {
      const step = steps[calls++];
      if (step === undefined) throw new Error("more attempts than scripted");
      return step();
    },
    sleep: async (ms) => { sleeps.push(ms); },
    onAttempt: ({ timeoutMs }) => deadlines.push(timeoutMs),
    ...extra,
  };
  return { opts, deadlines, sleeps, calls: () => calls };
}

describe("sttTimeouts", () => {
  test("a short request gets the 5-minute floor, doubled after a timeout", () => {
    expect(sttTimeouts(23.4)).toEqual([300_000, 600_000]);
  });
  test("a long request gets 3 minutes + 1 s per audio second, capped at 15 minutes", () => {
    expect(sttTimeouts(296)).toEqual([476_000, 900_000]);
    expect(sttTimeouts(600)).toEqual([780_000, 900_000]);
  });
});

describe("transcribe", () => {
  test("timeouts climb the ladder, are retried at once and fail after the second", async () => {
    const s = script([timeout, timeout]);
    const error = await transcribe("k", seconds(23.4), s.opts).catch((e) => e);
    expect(error).toBeInstanceOf(SttError);
    expect(error.timeout).toBe(true);
    expect(error.message).toBe("timeout after 600 s");
    expect(s.deadlines).toEqual([300_000, 600_000]);
    expect(s.sleeps).toEqual([]);
  });

  test("a body cut off by the deadline is a timeout, not a bad 200", async () => {
    const cut = () => new Response(new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"text":'));
        c.error(new DOMException("The operation timed out.", "TimeoutError"));
      },
    }));
    const s = script([cut, ok]);
    const r = await transcribe("k", seconds(296), s.opts);
    expect(r.text).toBe(" Привет");
    expect(r.requestId).toBe("r1");
    expect(s.deadlines).toEqual([476_000, 900_000]);
    expect(s.sleeps).toEqual([]);
  });

  test("the deadline also covers a body that stops arriving (real fetch, local server)", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"text":')); } })),
    });
    try {
      const local = `http://127.0.0.1:${server.port}/`;
      const s = script([], { fetch: (_url, init) => fetch(local, init), timeouts: [150, 300] });
      const started = Date.now();
      const error = await transcribe("k", seconds(1), s.opts).catch((e) => e);
      expect(error).toBeInstanceOf(SttError);
      expect(error.timeout).toBe(true);
      expect(s.deadlines).toEqual([150, 300]);
      expect(Date.now() - started).toBeGreaterThanOrEqual(400);
    } finally {
      server.stop(true);
    }
  });

  test("Bun's own fetch timer is turned off: the deadline is ours alone", async () => {
    let init: RequestInit | undefined;
    await transcribe("k", seconds(1), { fetch: async (_url, i) => { init = i; return ok(); } });
    expect((init as { timeout?: unknown }).timeout).toBe(false);
    expect(init!.signal).toBeInstanceOf(AbortSignal);
  });

  test("an answer slower than Bun's own fetch timer still arrives (real fetch in a child process)", async () => {
    // Bun cuts a fetch whose answer takes 300 s. BUN_CONFIG_HTTP_IDLE_TIMEOUT=1 brings that timer down to its 4 s tick in
    // a child process; the provider stand-in answers after 4.5 s, well inside our own 8 s deadline.
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        requests++;
        await req.arrayBuffer();
        await Bun.sleep(4_500);
        return ok();
      },
    });
    try {
      const client = JSON.stringify(join(import.meta.dir, "../../src/recorder/stt/deepinfra.ts"));
      const code = `import { transcribe } from ${client};
        const deadlines = [];
        const out = await transcribe("k", new Int16Array(16000), { fetch: (_u, init) => fetch(process.env.LOCAL, init), timeouts: [8000], onAttempt: (a) => deadlines.push(a.timeoutMs) })
          .then((r) => ({ text: r.text }), (e) => ({ error: String(e) }));
        console.log(JSON.stringify({ ...out, deadlines }));`;
      const child = Bun.spawn([process.execPath, "-e", code], {
        env: { ...process.env, BUN_CONFIG_HTTP_IDLE_TIMEOUT: "1", LOCAL: `http://127.0.0.1:${server.port}/` },
        stdout: "pipe",
        stderr: "inherit",
      });
      const out = await new Response(child.stdout).text();
      expect(await child.exited).toBe(0);
      expect(JSON.parse(out)).toEqual({ text: " Привет", deadlines: [8000] });
      expect(requests).toBe(1);
    } finally {
      server.stop(true);
    }
  }, 20_000);

  test("4xx throws at once", async () => {
    for (const code of [400, 401, 402, 403, 413]) {
      const s = script([() => status(code)]);
      const error = await transcribe("k", seconds(10), s.opts).catch((e) => e);
      expect(error).toBeInstanceOf(SttError);
      expect(error.status).toBe(code);
      expect(error.retryable).toBe(false);
      expect(isAccountError(error)).toBe(code >= 401 && code <= 403);
      expect(s.calls()).toBe(1);
      expect(s.sleeps).toEqual([]);
    }
  });

  test("a quota or billing refusal (OpenAI answers 429 insufficient_quota) is an account error, never retried", async () => {
    const quota = JSON.stringify({ error: { message: "You exceeded your current quota, please check your plan and billing details.", type: "insufficient_quota", param: null, code: "insufficient_quota" } });
    const billing = JSON.stringify({ error: { message: "Billing hard limit has been reached", type: "invalid_request_error", code: "billing_hard_limit_reached" } });
    for (const [code, body] of [[429, quota], [429, billing], [400, billing]] as const) {
      const s = script([() => new Response(body, { status: code, headers: { "retry-after": "1" } })]);
      const error = await transcribe("k", seconds(10), s.opts).catch((e) => e);
      expect(error).toBeInstanceOf(SttError);
      expect([code, error.retryable, error.account, isAccountError(error)]).toEqual([code, false, true, true]);
      expect(s.calls()).toBe(1);
      expect(s.sleeps).toEqual([]);
    }
    // A plain rate limit stays a retry.
    const limited = JSON.stringify({ error: { message: "Rate limit reached", type: "requests", code: "rate_limit_exceeded" } });
    const s = script([() => new Response(limited, { status: 429 }), ok]);
    expect((await transcribe("k", seconds(10), s.opts)).text).toBe(" Привет");
    expect(s.calls()).toBe(2);
    expect(accountRefusal(limited)).toBe(false);
    expect(accountRefusal("<html>busy</html>")).toBe(false);
    expect(accountRefusal(JSON.stringify({ error: "insufficient_quota" }))).toBe(true);
  });

  test("429 honours Retry-After", async () => {
    const s = script([() => status(429, { "retry-after": "3" }), ok]);
    await transcribe("k", seconds(10), s.opts);
    expect(s.sleeps.length).toBe(1);
    expect(s.sleeps[0]).toBeGreaterThanOrEqual(2_400);
    expect(s.sleeps[0]).toBeLessThanOrEqual(3_600);
  });

  test("5xx backs off 1, 2, 4, 8, 16 s and gives up after six attempts", async () => {
    const s = script(Array.from({ length: 6 }, () => () => status(503)));
    const error = await transcribe("k", seconds(10), s.opts).catch((e) => e);
    expect(error.status).toBe(503);
    expect(s.calls()).toBe(6);
    const base = [1, 2, 4, 8, 16];
    expect(s.sleeps.length).toBe(5);
    s.sleeps.forEach((ms, i) => {
      expect(ms).toBeGreaterThanOrEqual(base[i]! * 800);
      expect(ms).toBeLessThanOrEqual(base[i]! * 1200);
    });
    expect(s.deadlines).toEqual(Array(6).fill(300_000)); // a failure that is not a timeout keeps the deadline
  });

  test("timeouts and other failures are counted apart", async () => {
    const s = script([timeout, () => status(500), () => status(502), ok]);
    const r = await transcribe("k", seconds(23.4), s.opts);
    expect(r.segments.length).toBe(1);
    expect(s.deadlines).toEqual([300_000, 600_000, 600_000, 600_000]); // errors neither raise nor use up the deadline
    expect(s.sleeps.length).toBe(2);
  });

  test("a network error and a bad 200 are retried", async () => {
    const s = script([() => { throw new TypeError("socket closed"); }, () => new Response("<html>", { status: 200 }), ok]);
    const r = await transcribe("k", seconds(5), s.opts);
    expect(r.words[0]!.word).toBe("Привет");
    expect(s.sleeps.length).toBe(2);
  });
});
