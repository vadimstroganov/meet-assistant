import { beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import type { CallDetail, CallSummary, UiReply, UiRequest } from "../../extension/src/shared";
import type { Transcript } from "../../extension/ui/shared";

// Exercise the preview's real message boundary without an HTTP listener or a browser.
let code: string;
beforeAll(() => {
  // Bundle as the preview server does, outside the test runner's module resolver.
  const built = Bun.spawnSync([process.execPath, "-e", `
    const result = await Bun.build({ entrypoints: ["extension/ui/dev/mock-chrome.ts"], target: "browser", format: "iife" });
    if (!result.success) throw new AggregateError(result.logs, "preview build failed");
    process.stdout.write(await result.outputs[0].text());
  `], { cwd: join(import.meta.dir, "../.."), env: { ...process.env, HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9" } });
  if (built.exitCode !== 0) throw new Error(new TextDecoder().decode(built.stderr));
  code = new TextDecoder().decode(built.stdout);
});
function preview(search: string) {
  let now = Date.UTC(2026, 10, 20, 12);
  class Clock extends Date { static override now() { return now; } }
  const context = {
    location: { search }, URLSearchParams, Date: Clock, structuredClone,
    setTimeout: (fn: () => void) => fn(), chrome: undefined as unknown,
  };
  runInNewContext(code, context);
  const runtime = (context.chrome as { runtime: { sendMessage: (request: UiRequest) => Promise<UiReply> } }).runtime;
  const ask = <T>(request: UiRequest) => runtime.sendMessage(request) as Promise<UiReply<T>>;
  const data = async <T>(request: UiRequest) => {
    const reply = await ask<T>(request);
    if (!reply.ok) throw new Error(reply.error);
    return reply.data;
  };
  return { ask, data, advance: (ms: number) => { now += ms; } };
}

test("preview groups the rejoin, requests whole-meeting notes, exports them, and supports split and merge", async () => {
  const p = preview("?s=list&notes=unwritten");
  const calls = await p.data<CallSummary[]>({ ui: "calls" });
  expect(calls.filter(c => c.id.startsWith("group-"))).toHaveLength(1);
  const detail = await p.data<CallDetail<Transcript>>({ ui: "call", id: "group-later" });
  expect(detail.summary.parts).toEqual(["group-first", "group-later"]);
  expect(detail.breaks).toEqual([{ at: 720, gap: 120 }]);
  expect(detail.notesState).toBe("unwritten");
  expect(detail.transcript?.turns).toHaveLength(4);
  expect((await p.ask({ ui: "notes", id: detail.summary.id, guard: detail.summary.guard })).ok).toBe(true);
  expect((await p.data<CallDetail>({ ui: "call", id: "group-first" })).notesState).toBe("pending");
  p.advance(1500);
  expect((await p.data<CallDetail>({ ui: "call", id: "group-first" })).notesState).toBe("ready");
  const md = await p.data<string>({ ui: "markdown", id: "group-later" });
  expect(md).toContain("## Summary");
  expect(md).toContain("[12:00] Rejoined after 2 min");
  expect(md).toContain("Boris Test");
  expect(await p.data<{ id: string }>({ ui: "group", id: "group-later", previousId: "group-first", guard: detail.summary.guard, action: "split" })).toEqual({ id: "group-later" });
  const split = await p.data<CallDetail>({ ui: "call", id: "group-later" });
  expect(split.summary.parts).toBeUndefined();
  expect(await p.data<{ id: string }>({ ui: "group", id: "group-later", previousId: "group-first", guard: split.summary.guard, previousGuard: split.summary.mergePreviousGuard, action: "merge" })).toEqual({ id: "group-first" });
});

test("preview refreshes a changed membership before a second delete", async () => {
  const p = preview("?s=list&changed=delete");
  const detail = await p.data<CallDetail>({ ui: "call", id: "group-first" });
  const request: UiRequest = { ui: "delete", id: "group-first", guard: detail.summary.guard };
  expect(await p.ask(request)).toEqual({ ok: false, error: "changed" });
  expect(await p.ask(request)).toEqual({ ok: false, error: "changed" });
  const current = await p.data<CallDetail>({ ui: "call", id: "group-first" });
  expect(current.summary.parts).toBeUndefined();
  expect((await p.ask({ ...request, guard: current.summary.guard })).ok).toBe(true);
  expect((await p.data<CallSummary[]>({ ui: "calls" })).some(c => c.id === "group-later")).toBe(true);
});

test("preview retains per-recording reads when optional group fields are absent", async () => {
  const p = preview("?s=list&legacy=1");
  const calls = await p.data<CallSummary[]>({ ui: "calls" });
  expect(calls.filter(c => c.id.startsWith("group-"))).toHaveLength(2);
  expect(calls.every(c => c.parts === undefined && c.guard === undefined)).toBe(true);
  const service = await p.data<{ status: { meetingGuards?: 1 } }>({ ui: "service" });
  expect(service.status.meetingGuards).toBeUndefined();
});
