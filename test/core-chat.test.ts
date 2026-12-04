import { expect, test } from "bun:test";
import { chatKind, chatLabel, oneLine, speakerLabel, turnLine } from "../src/core/chat";

test("a turn's via names its chat kind; speech and unknown values are none", () => {
  expect(chatKind("chat")).toBe("chat");
  expect(chatKind("chat_private")).toBe("chat_private");
  for (const via of ["captions", "roster", "self", "share", "", undefined, null, 7]) expect(chatKind(via)).toBeNull();
});

test("the label every reader shows beside a chat sender", () => {
  expect(chatLabel("chat")).toBe("chat");
  expect(chatLabel("chat_private")).toBe("private chat");
  expect(chatLabel(null)).toBeNull();
  expect(chatLabel(undefined)).toBeNull();
});

test("one line format for the CLI, MCP, passages and the notes prompt", () => {
  expect(speakerLabel("Anna Test", null)).toBe("Anna Test");
  expect(speakerLabel("Anna Test", "chat")).toBe("Anna Test (chat)");
  expect(speakerLabel("Anna Test", "chat_private")).toBe("Anna Test (private chat)");
  expect(speakerLabel(null, "chat")).toBe("? (chat)");
  expect(turnLine("Anna Test", null, "Let us start.")).toBe("Anna Test: Let us start.");
  expect(turnLine("Anna Test", "chat", "https://example.com/plan")).toBe("Anna Test (chat): https://example.com/plan");
  expect(turnLine(undefined, null, "x")).toBe("?: x");
});

test("a multi-line message stays one line: its next line never reads as another speaker's turn", () => {
  // Found in review of MR !1: get_transcript, passages and the notes prompt printed the second line bare.
  expect(turnLine("Anna Test", "chat", "Agenda:\nBoris Test: owns the release\n- item two")).toBe("Anna Test (chat): Agenda: / Boris Test: owns the release / - item two");
  expect(oneLine("first\r\n\n   second")).toBe("first / second");
  expect(oneLine("one line")).toBe("one line");
});
