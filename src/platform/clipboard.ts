// Copying a line to the clipboard for the Chrome step: pbcopy on macOS; wl-copy, xclip or xsel on Linux, whichever is
// there. Failing to copy is fine: the path is printed too.

import type { Env, Run } from "./process";

export function clipboardCommands(platform: string, env: Env): string[][] {
  if (platform === "darwin") return [["pbcopy"]];
  const commands: string[][] = [];
  if (env.WAYLAND_DISPLAY) commands.push(["wl-copy"]);
  if (env.DISPLAY || !env.WAYLAND_DISPLAY) commands.push(["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"]);
  if (!env.WAYLAND_DISPLAY) commands.push(["wl-copy"]);
  return commands;
}

/** Copies `text`; returns the tool that did it, or null. */
export async function copyToClipboard(run: Run, platform: string, env: Env, text: string): Promise<string | null> {
  for (const cmd of clipboardCommands(platform, env)) {
    const result = await run(cmd, { env, stdin: text, timeoutMs: 5_000 });
    if (result.code === 0) return cmd[0]!;
  }
  return null;
}
