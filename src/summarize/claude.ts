// The Claude runner moved to src/llm/claude-cli.ts (one module per provider). This file keeps the process-result type
// other modules (src/install) import from here.

export interface ProcResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type RunProcess = (cmd: string, args: string[], stdin: string) => Promise<ProcResult>;

export { ClaudeCliProvider, parseClaudeEnvelope } from "../llm/claude-cli";
