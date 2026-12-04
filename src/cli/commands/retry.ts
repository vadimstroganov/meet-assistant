// `meet-assistant retry [--json]`: asks the running service to try again, now, what otherwise waits for its own
// schedule once the cause is fixed (a key topped up, a login renewed, a database repaired):
//
//   POST /v2/store/retry   calls the database refused for good are ingested again
//   POST /v2/stt/retry     calls held back by a refused speech-to-text key or balance are released to the finisher
//   POST /v2/ai/resume     paused AI notes and search are resumed (their breakers reset), a pass runs soon
//
// It talks to the daemon like the extension does (the hello proof first, then the bearer from the secret), and says
// plainly when the service is not running: nothing is retried then, and a starting service retries by itself.

import { booleanFlag } from "../args";
import type { Command } from "../command";
import { commandConfig } from "../deps";
import type { AiStatus } from "../../../extension/src/shared";
import { callDaemon, hello, type DaemonAddress } from "../../install/daemon-client";
import { installRecordOrNull, servicePort } from "../../install/record";
import { defaultSeams, type LifecycleSeams } from "../../install/seams";
import { resolvePaths } from "../../paths";
import { loadSecret } from "../../recorder/secret";
import { ROUTES } from "../../recorder/wire-contract";

interface Step {
  name: "store" | "stt" | "ai";
  label: string;
  route: string;
  /** What the daemon's answer means, in words. */
  describe(body: unknown): string;
}

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

const STEPS: readonly Step[] = [
  {
    name: "store",
    label: "database",
    route: ROUTES.storeRetry,
    describe(body) {
      const retried = Array.isArray((body as { retried?: unknown } | null)?.retried) ? (body as { retried: unknown[] }).retried.map(String) : [];
      return retried.length === 0
        ? "no call was refused by the database"
        : `${plural(retried.length, "call")} the database refused ${retried.length === 1 ? "is" : "are"} ingested again: ${retried.join(", ")}`;
    },
  },
  {
    name: "stt",
    label: "speech",
    route: ROUTES.sttRetry,
    describe(body) {
      const released = Number((body as { released?: unknown } | null)?.released ?? 0);
      return !Number.isFinite(released) || released <= 0
        ? "no call was waiting for the speech-to-text key"
        : `${plural(released, "call")} waiting for the speech-to-text key ${released === 1 ? "is" : "are"} transcribed again`;
    },
  },
  {
    name: "ai",
    label: "AI notes",
    route: ROUTES.aiResume,
    describe(body) {
      const ai = (body as { ai?: AiStatus } | null)?.ai;
      if (ai === undefined) return "resumed";
      return `resumed; ${ai.provider}: ${ai.state}${ai.message ? ` (${ai.message})` : ""}`;
    },
  },
];

export interface RetryResult {
  name: Step["name"];
  ok: boolean;
  text: string;
  body?: unknown;
}

/** Runs the three retries against the daemon at `address`, or says why no daemon of ours answers there. */
export async function retryAll(address: DaemonAddress): Promise<{ results: RetryResult[] } | { down: string }> {
  const who = await hello(address);
  if (who === "down") return { down: "The service is not running, so nothing was retried. Start it with `meet-assistant start`: it retries by itself as it starts." };
  if (who === "no-secret") return { down: "The service runs without its secret: run `meet-assistant install --repair`." };
  if (who === "foreign") return { down: `Another program answers on 127.0.0.1:${address.port}, not the service: see \`meet-assistant status\`.` };
  const results: RetryResult[] = [];
  for (const step of STEPS) {
    const reply = await callDaemon(address, "POST", step.route, {});
    if (!reply.ok) results.push({ name: step.name, ok: false, text: reply.error });
    else if (reply.status >= 400) results.push({ name: step.name, ok: false, text: `the service answered HTTP ${reply.status}` });
    else results.push({ name: step.name, ok: true, text: step.describe(reply.body), body: reply.body });
  }
  return { results };
}

export function makeRetryCommand(seams: LifecycleSeams): Command {
  return {
    name: "retry",
    usage: "retry [--json]",
    summary: "ask the running service to retry now: calls the database refused, calls waiting for the speech-to-text key, paused AI notes and search",
    booleanFlags: ["json"],
    async run(args, deps) {
      const cfg = commandConfig(deps);
      const paths = resolvePaths(deps.env, deps.home);
      // The port status and doctor ask: the configuration's (commandConfig refuses an unreadable one).
      const port = servicePort(cfg, installRecordOrNull(paths.installJson));
      const outcome = await retryAll({ port, secret: loadSecret(paths.secretFile), fetch: seams.fetch });
      const json = booleanFlag(args, "json");
      if ("down" in outcome) {
        if (json) deps.io.out(JSON.stringify({ running: false, error: outcome.down }, null, 2));
        else deps.io.err(outcome.down);
        return 1;
      }
      if (json) {
        deps.io.out(JSON.stringify({ running: true, ...Object.fromEntries(outcome.results.map((r) => [r.name, { ok: r.ok, text: r.text, ...(r.body === undefined ? {} : { reply: r.body }) }])) }, null, 2));
      } else {
        const width = Math.max(...STEPS.map((step) => step.label.length));
        for (const result of outcome.results) {
          const label = STEPS.find((step) => step.name === result.name)!.label;
          deps.io.out(`${result.ok ? "  " : "x "}${label.padEnd(width)}  ${result.text}`);
        }
      }
      return outcome.results.every((result) => result.ok) ? 0 : 1;
    },
  };
}

export const retry = makeRetryCommand(defaultSeams());
