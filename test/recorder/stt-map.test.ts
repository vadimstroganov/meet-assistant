import { expect, test } from "bun:test";
import { mapResponse } from "../../src/recorder/stt/map";
import { buildRequests } from "../../src/recorder/stt/requests";

// Two speech islands packed into one request with a 1 s seam between them, shaped after a real DeepInfra reply.
const SR = 16000;
const req = buildRequests("remote", [{ start: 0, end: 23.5 * SR }, { start: 32.18 * SR, end: 55.88 * SR }])[0]!;

test("a segment whose first word starts inside the seam is kept, not dropped", () => {
  // Measured on 2026-09-23: the first word after the seam started at 24.39 s, the second piece at 24.5 s.
  const out = mapResponse(req, {
    text: "",
    language: "ru",
    requestId: null,
    segments: [
      { start: 0, end: 23, text: " Привет. Это тест." },
      { start: 24.39, end: 47.69, text: " Привет, это второй кусок." },
    ],
    words: [
      { start: 0, end: 0.44, word: " Привет." },
      { start: 0.57, end: 1.2, word: " Это" },
      { start: 1.2, end: 1.8, word: " тест." },
      { start: 24.39, end: 24.9, word: " Привет," },
      { start: 24.9, end: 25.2, word: " это" },
      { start: 25.2, end: 25.8, word: " второй" },
      { start: 25.8, end: 26.4, word: " кусок." },
    ],
  });
  expect(out.map((s) => s.text)).toEqual(["Привет. Это тест.", "Привет, это второй кусок."]);
  // The second segment lands on the call timeline where its island began, not in the seam.
  expect(out[1]!.start).toBeCloseTo(32.18, 1);
  // Its words keep their own times on the call timeline, the first clamped to the piece like the segment.
  expect(out[1]!.words!.map((w) => w.word.trim())).toEqual(["Привет,", "это", "второй", "кусок."]);
  expect(out[1]!.words![0]!.start).toBeCloseTo(32.18, 2);
  expect(out[1]!.words![1]!.start).toBeCloseTo(32.18 + (24.9 - 24.5), 2);
  expect(out[0]!.words!.map((w) => [w.start, w.end])).toEqual([[0, 0.44], [0.57, 1.2], [1.2, 1.8]]);
});
