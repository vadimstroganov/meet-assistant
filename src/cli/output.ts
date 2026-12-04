// Where commands print. Commands never call console.* directly, so tests capture output without patching globals.

export interface Output {
  /** A line of the command's result (stdout). */
  out(line: string): void;
  /** A diagnostic, warning or error line (stderr). */
  err(line: string): void;
}

export const consoleOutput: Output = {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
};

/** An Output that records lines, for tests and for commands composed from other commands. */
export function bufferedOutput(): Output & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, out: (line) => lines.push(line), err: (line) => errors.push(line) };
}
