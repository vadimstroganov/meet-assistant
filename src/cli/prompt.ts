import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
/** Asks one question on the terminal. `secret` hides what is typed; an empty answer takes `default`. */
export type Prompt = (question: string, opts?: { default?: string; secret?: boolean }) => Promise<string>;

/** A Prompt over the process's own stdin/stdout, for interactive commands (the install wizard). */
export function createStdinPrompt(): Prompt {
  return async (question, opts = {}) => {
    let muted = false;
    const output = new Writable({
      write(chunk, _encoding, callback) {
        if (!muted) process.stdout.write(chunk);
        callback();
      },
    });
    const readline = createInterface({
      input: process.stdin,
      output,
      terminal: true,
    });
    const suffix = opts.default === undefined ? "" : ` [${opts.default}]`;

    try {
      let answer: string;
      if (opts.secret) {
        process.stdout.write(`${question}${suffix}: `);
        muted = true;
        answer = await readline.question("");
        muted = false;
        process.stdout.write("\n");
      } else {
        answer = await readline.question(`${question}${suffix}: `);
      }
      return answer.trim() === "" && opts.default !== undefined ? opts.default : answer;
    } finally {
      muted = false;
      readline.close();
    }
  };
}
