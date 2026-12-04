// `meet-assistant retry`: the three retry routes of the running daemon, asked with the bearer after its proof.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "../../src/cli/args";
import { makeRetryCommand } from "../../src/cli/commands/retry";
import type { LifecycleSeams } from "../../src/install/seams";
import { cliDeps, fakeDaemon, noDaemon, seams } from "./cli-helpers";
import { scratchDir } from "./fixtures";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SECRET = "ef".repeat(32);

function machine(port = 27190) {
  const home = scratchDir("ma-retry-", dirs);
  const env = { HOME: home, MEET_ASSISTANT_HOME: join(home, "data"), MEET_ASSISTANT_CONFIG_DIR: join(home, "config"), MEET_ASSISTANT_PORT: String(port) };
  mkdirSync(env.MEET_ASSISTANT_CONFIG_DIR, { recursive: true });
  writeFileSync(join(env.MEET_ASSISTANT_CONFIG_DIR, "secret"), `${SECRET}\n`);
  return { home, env };
}

async function retry(fetchFn: typeof fetch, argv: string[] = [], port?: number) {
  const { home, env } = machine(port);
  const c = cliDeps(env, home);
  const command = makeRetryCommand(seams({ fetch: fetchFn } satisfies Partial<LifecycleSeams>));
  const code = await command.run(parseArgs(["retry", ...argv], command.booleanFlags ?? []), c.deps);
  return { code, out: c.out.join("\n"), err: c.err.join("\n") };
}

test("retry asks the running service to retry refused calls, release calls waiting for the key and resume AI notes", async () => {
  const daemon = fakeDaemon(27190, SECRET, {
    "POST /v2/store/retry": () => Response.json({ retried: ["abc-defg-hij", "xyz-uvwx-rst~1"] }),
    "POST /v2/stt/retry": () => Response.json({ released: 3 }),
    "POST /v2/ai/resume": () => Response.json({ ok: true, ai: { provider: "claude", state: "ok" } }),
  });
  const result = await retry(daemon);
  expect(result.code).toBe(0);
  expect(result.out.split("\n")).toEqual([
    "  database  2 calls the database refused are ingested again: abc-defg-hij, xyz-uvwx-rst~1",
    "  speech    3 calls waiting for the speech-to-text key are transcribed again",
    "  AI notes  resumed; claude: ok",
  ]);
  // The proof first, the bearer only after it; each retry is a POST.
  expect(daemon.calls.filter((call) => call.startsWith("POST"))).toEqual(["POST /v2/store/retry", "POST /v2/stt/retry", "POST /v2/ai/resume"]);
  expect(daemon.calls[0]).toBe("GET /v2/hello");

  const json = await retry(daemon, ["--json"]);
  expect(JSON.parse(json.out)).toMatchObject({
    running: true, store: { ok: true, reply: { retried: ["abc-defg-hij", "xyz-uvwx-rst~1"] } }, stt: { ok: true, reply: { released: 3 } }, ai: { ok: true },
  });
});

test("nothing to retry, a paused provider, and a route an older service does not know", async () => {
  const daemon = fakeDaemon(27190, SECRET, {
    "POST /v2/store/retry": () => Response.json({ retried: [] }),
    "POST /v2/stt/retry": () => Response.json({ released: 0 }),
  });
  const result = await retry(daemon);
  expect(result.code).toBe(1);
  expect(result.out).toContain("  database  no call was refused by the database");
  expect(result.out).toContain("  speech    no call was waiting for the speech-to-text key");
  expect(result.out).toContain("x AI notes  the running service does not know POST /v2/ai/resume (an older version?)");

  const paused = fakeDaemon(27190, SECRET, {
    "POST /v2/store/retry": () => Response.json({ retried: [] }),
    "POST /v2/stt/retry": () => Response.json({ released: 1 }),
    "POST /v2/ai/resume": () => Response.json({ ok: true, ai: { provider: "codex", state: "paused", message: "sign in to codex" } }),
  });
  const resumed = await retry(paused);
  expect(resumed.code).toBe(0);
  expect(resumed.out).toContain("1 call waiting for the speech-to-text key is transcribed again");
  expect(resumed.out).toContain("AI notes  resumed; codex: paused (sign in to codex)");
});

test("with the service down, or another program on the port, retry says so and exits 1", async () => {
  const down = await retry(noDaemon);
  expect(down.code).toBe(1);
  expect(down.out).toBe("");
  expect(down.err).toBe("The service is not running, so nothing was retried. Start it with `meet-assistant start`: it retries by itself as it starts.");
  expect(JSON.parse((await retry(noDaemon, ["--json"])).out)).toMatchObject({ running: false });
  const stranger = (async () => Response.json({ proof: "not ours" })) as unknown as typeof fetch;
  expect((await retry(stranger)).err).toContain("Another program answers on 127.0.0.1:27190");
  // The configured port is the one asked.
  const elsewhere = fakeDaemon(28123, SECRET, { "POST /v2/store/retry": () => Response.json({ retried: [] }), "POST /v2/stt/retry": () => Response.json({ released: 0 }), "POST /v2/ai/resume": () => Response.json({ ok: true }) });
  expect((await retry(elsewhere, [], 28123)).code).toBe(0);
});
