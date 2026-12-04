// Chat messages in a transcript. A message typed into the call's chat panel is a turn like any other, with
// `via: "chat"` (or "chat_private" for a direct message) in transcript.json and `kind` in the sentences table. This
// is the one place that recognises those values and writes the label every reader shows: the meetings page, the
// markdown export, the CLI, the MCP tools, search passages and the notes prompt all go through it, so a chat line
// reads the same everywhere. Dependency-free: the extension bundles it too.

export type ChatKind = "chat" | "chat_private";

/** The chat kind a transcript turn's `via` (or a sentence's `kind`) names; null for speech and for anything else. */
export function chatKind(via: unknown): ChatKind | null {
  return via === "chat" || via === "chat_private" ? via : null;
}

/** What a reader shows beside the sender of a chat turn; null for speech. */
export function chatLabel(kind: ChatKind | null | undefined): string | null {
  return kind === "chat" ? "chat" : kind === "chat_private" ? "private chat" : null;
}

/** The speaker as a line names it: "Anna Test", "Anna Test (chat)", "Anna Test (private chat)"; a missing name is "?". */
export function speakerLabel(speaker: string | null | undefined, kind: ChatKind | null | undefined): string {
  const name = speaker ?? "?";
  const label = chatLabel(kind);
  return label === null ? name : `${name} (${label})`;
}

/**
 * A turn's text on one line: a multi-line chat message's lines joined with " / " (as `search` prints a passage). A
 * reader that prints one turn per line must never show a message's next line bare, where "Boris Test: owns it" pasted
 * into the chat would read as Boris speaking.
 */
export function oneLine(text: string): string {
  if (!text.includes("\n")) return text;
  // Split, not a /\s*\n\s*/ replace: that backtracks over every run of spaces, quadratic in a long one.
  const lines = text.split("\n");
  const last = lines.length - 1;
  return lines
    .map((line, i) => (i === 0 ? line.trimEnd() : i === last ? line.trimStart() : line.trim()))
    .filter((line, i) => i === 0 || i === last || line !== "")
    .join(" / ");
}

/** One transcript line as the CLI, MCP, passages and the notes prompt print it. */
export function turnLine(speaker: string | null | undefined, kind: ChatKind | null | undefined, text: string): string {
  return `${speakerLabel(speaker, kind)}: ${oneLine(text)}`;
}
