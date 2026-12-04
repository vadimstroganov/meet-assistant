import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activeChildren, CHILD_FILE, exitOnInterrupt, INTERRUPT_EXIT_CODES, killActiveChildren, ownCommandName, reapStaleChild, runChild,
  type InterruptDeps, type ReapDeps,
} from "../src/llm/process";

const root = mkdtempSync(join(tmpdir(), "meet-assistant-process-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ENV = { PATH: "/usr/bin:/bin", HOME: root };

function script(name: string, body: string): string {
  const path = join(root, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function eventually(check: () => boolean, ms = 3000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await Bun.sleep(25);
  }
  return check();
}

test("stdin in, stdout and stderr out, the exit code, the cwd", async () => {
  const cwd = join(root, "cwd-a");
  const cmd = script("echo.sh", 'cat; echo "err" >&2; pwd >&2; exit 3');
  const r = await runChild({ cmd, args: [], stdin: "hello", cwd, env: ENV, timeoutMs: 5000 });
  expect(r).toMatchObject({ code: 3, stdout: "hello", timedOut: false });
  expect(r.stderr).toContain("err");
  expect(r.stderr.trim().endsWith("cwd-a")).toBe(true);
});

test("a missing binary is a spawn error, not a crash", async () => {
  const r = await runChild({ cmd: join(root, "no-such-cli"), args: [], env: ENV, timeoutMs: 1000 });
  expect(r.spawnError?.code).toBe("ENOENT");
  expect(r.code).toBeNull();
});

test("the hard timeout kills the whole process group, grandchildren included", async () => {
  const pidFile = join(root, "grandchild.pid");
  const cmd = script("hang.sh", `sleep 30 &\necho $! > "${pidFile}"\nwait`);
  const started = Date.now();
  const r = await runChild({ cmd, args: [], env: ENV, timeoutMs: 300 });
  expect(r.timedOut).toBe(true);
  expect(Date.now() - started).toBeLessThan(5000);
  const grandchild = Number(readFileSync(pidFile, "utf8").trim());
  expect(await eventually(() => !alive(grandchild))).toBe(true);
});

test("a grandchild holding the pipes cannot block the reads: they are raced against a deadline", async () => {
  const pidFile = join(root, "holder.pid");
  // the child exits at once; the background sleep keeps stdout open
  const cmd = script("holder.sh", `echo partial\n( sleep 30 ) &\necho $! > "${pidFile}"\nexit 0`);
  const started = Date.now();
  const r = await runChild({ cmd, args: [], env: ENV, timeoutMs: 20_000, drainMs: 300 });
  expect(Date.now() - started).toBeLessThan(5000);
  expect(r.code).toBe(0);
  expect(r.stdout).toContain("partial");
  const holder = Number(readFileSync(pidFile, "utf8").trim());
  expect(await eventually(() => !alive(holder))).toBe(true);
});

test("child.json names the running child and its call, and is removed when it ends", async () => {
  const work = join(root, "work-track");
  const seen = join(root, "seen.json");
  // The record is written just after the spawn, so the child waits for it instead of racing the parent.
  const cmd = script("track.sh", `for i in $(seq 1 100); do [ -s "${work}/${CHILD_FILE}" ] && break; sleep 0.05; done\ncat "${work}/${CHILD_FILE}" > "${seen}"`);
  await runChild({ cmd, args: [], env: ENV, timeoutMs: 5000, track: { workDir: work, callId: "meet:abc" } });
  const record = JSON.parse(readFileSync(seen, "utf8"));
  expect(record).toMatchObject({ callId: "meet:abc", cmd });
  expect(record.pgid).toBe(record.pid);
  expect(existsSync(join(work, CHILD_FILE))).toBe(false);
});

test("killActiveChildren ends running groups (the daemon's stop hook)", async () => {
  const cmd = script("long.sh", "sleep 30");
  const running = runChild({ cmd, args: [], env: ENV, timeoutMs: 60_000 });
  expect(await eventually(() => activeChildren().length === 1)).toBe(true);
  const started = Date.now();
  await killActiveChildren(2000);
  const r = await running;
  expect(r.signal).not.toBeNull();
  expect(Date.now() - started).toBeLessThan(5000);
  expect(activeChildren()).toEqual([]);
});

function reapDeps(seen: { pgid: number; command: string } | null, groupAlive: boolean[]): ReapDeps & { killed: [number, string][] } {
  const killed: [number, string][] = [];
  return {
    killed,
    describe: () => seen,
    kill: (pgid, signal) => { killed.push([pgid, signal]); return true; },
    alive: () => groupAlive.shift() ?? false,
    sleep: async () => {},
  };
}

test("reapStaleChild kills a leftover child group, leaves a reused pid alone, forgets a gone one", async () => {
  const work = join(root, "work-reap");
  const record = { pid: 424242, pgid: 424242, callId: "meet:x", startedAt: "2026-09-26T09:00:00.000Z", cmd: "/home/u/.local/bin/claude" };
  const put = () => {
    rmSync(work, { recursive: true, force: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, CHILD_FILE), JSON.stringify(record));
  };

  put();
  const orphan = reapDeps({ pgid: 424242, command: "/home/u/.local/bin/claude -p --output-format json" }, [true, true, false]);
  expect(await reapStaleChild(work, orphan)).toBe("reaped");
  expect(orphan.killed).toEqual([[424242, "SIGTERM"]]);
  expect(existsSync(join(work, CHILD_FILE))).toBe(false);

  put();
  const stubborn = reapDeps({ pgid: 424242, command: "claude -p" }, new Array(100).fill(true));
  expect(await reapStaleChild(work, stubborn)).toBe("reaped");
  expect(stubborn.killed).toEqual([[424242, "SIGTERM"], [424242, "SIGKILL"]]);

  put();
  const reused = reapDeps({ pgid: 1, command: "/usr/bin/vim notes.txt" }, [true]);
  expect(await reapStaleChild(work, reused)).toBe("foreign");
  expect(reused.killed).toEqual([]);

  put();
  expect(await reapStaleChild(work, reapDeps(null, []))).toBe("gone");
  expect(await reapStaleChild(work, reapDeps(null, []))).toBe("none");
});

test("reapStaleChild with the real ps: an orphaned group from a dead daemon is killed", async () => {
  const work = join(root, "work-real");
  const ready = join(work, "orphan.ready");
  mkdirSync(work, { recursive: true });
  const cmd = script("orphan-cli.sh", `printf ready > "${ready}"\nsleep 30`);
  const orphan = Bun.spawn([cmd], { detached: true, stdout: "ignore", stderr: "ignore", stdin: "ignore" });
  writeFileSync(join(work, CHILD_FILE), JSON.stringify({ pid: orphan.pid, pgid: orphan.pid, callId: null, startedAt: "x", cmd }));
  expect(await eventually(() => existsSync(ready))).toBe(true);
  expect(await reapStaleChild(work)).toBe("reaped");
  await orphan.exited;
  expect(alive(orphan.pid)).toBe(false);
});

test("reapStaleChild leaves the child of a live owner (a running CLI summarize) alone; a dead owner's child is reaped", async () => {
  const work = join(root, "work-owner");
  const record = { pid: 424242, pgid: 424242, callId: "meet:x", startedAt: "2026-09-26T09:00:00.000Z", cmd: "/home/u/.local/bin/claude", ownerPid: 515151, ownerCmd: "bun" };
  const put = () => {
    rmSync(work, { recursive: true, force: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, CHILD_FILE), JSON.stringify(record));
  };
  const deps = (owner: { pgid: number; command: string } | null): ReapDeps & { killed: [number, string][] } => {
    const base = reapDeps({ pgid: 424242, command: "/home/u/.local/bin/claude -p" }, [false]);
    return { ...base, describe: (pid) => (pid === 515151 ? owner : { pgid: 424242, command: "/home/u/.local/bin/claude -p" }) };
  };

  put();
  const live = deps({ pgid: 515151, command: "/home/u/.bun/bin/bun /opt/ma/src/cli/main.ts summarize --backlog" });
  expect(await reapStaleChild(work, live)).toBe("owned");
  expect(live.killed).toEqual([]);
  expect(existsSync(join(work, CHILD_FILE))).toBe(true); // the owner removes it when its child ends

  const reused = deps({ pgid: 1, command: "/usr/bin/vim notes.txt" }); // the owner's pid now belongs to something else
  expect(await reapStaleChild(work, reused)).toBe("reaped");
  expect(reused.killed).toEqual([[424242, "SIGTERM"]]);

  put();
  const dead = deps(null);
  expect(await reapStaleChild(work, dead)).toBe("reaped");
  expect(dead.killed).toEqual([[424242, "SIGTERM"]]);
});

test("child.json names its owner (this process)", async () => {
  const work = join(root, "work-owner-record");
  const seen = join(root, "seen-owner.json");
  // The record is written once the child has a pid, so a quick child may start before it: wait for it (up to 5 s).
  const cmd = script("track-owner.sh", `i=0; while [ ! -f "${work}/${CHILD_FILE}" ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i + 1)); done; cat "${work}/${CHILD_FILE}" > "${seen}"`);
  await runChild({ cmd, args: [], env: ENV, timeoutMs: 5000, track: { workDir: work, callId: null } });
  expect(JSON.parse(readFileSync(seen, "utf8"))).toMatchObject({ ownerPid: process.pid, ownerCmd: ownCommandName() });
});

test("exitOnInterrupt: kills the children, runs the cleanup, exits 130/143/129; a second signal kills at once", async () => {
  const handlers = new Map<string, () => void>();
  const events: string[] = [];
  let release: () => void = () => {};
  const deps: InterruptDeps = {
    on: (signal, handler) => { handlers.set(signal, handler); },
    off: (signal) => { handlers.delete(signal); },
    exit: (code) => { events.push(`exit ${code}`); },
    killChildren: async (grace) => {
      events.push(`kill ${grace ?? "default"}`);
      if (grace === undefined) await new Promise<void>((resolve) => { release = resolve; });
    },
  };
  const uninstall = exitOnInterrupt(() => { events.push("cleanup"); }, deps);
  expect([...handlers.keys()].sort()).toEqual(["SIGHUP", "SIGINT", "SIGTERM"]);
  handlers.get("SIGTERM")!();
  handlers.get("SIGINT")!(); // impatient: kill now
  release();
  await Bun.sleep(10);
  expect(events).toEqual(["kill default", "kill 0", "cleanup", `exit ${INTERRUPT_EXIT_CODES.SIGTERM}`]);
  uninstall();
  expect(handlers.size).toBe(0);
});

test("Ctrl-C on a CLI parent running an AI child: the detached child group is killed, the lock released, exit 130", async () => {
  const work = join(root, "work-sigint");
  const marker = join(root, "sigint-cleanup.txt");
  const grandchildFile = join(root, "sigint-grandchild.pid");
  const child = script("sigint-child.sh", `sleep 30 &\necho $! > "${grandchildFile}"\nwait`);
  const parent = join(root, "sigint-parent.ts");
  const processModule = join(import.meta.dir, "..", "src", "llm", "process.ts");
  writeFileSync(parent, `
import { writeFileSync } from "node:fs";
import { activeChildren, exitOnInterrupt, runChild } from ${JSON.stringify(processModule)};
const [cmd, workDir, marker] = process.argv.slice(2);
exitOnInterrupt(() => writeFileSync(marker, "released"));
const running = runChild({ cmd, args: [], env: { PATH: "/usr/bin:/bin" }, timeoutMs: 60_000, track: { workDir, callId: "meet:x" } });
while (activeChildren().length === 0) await Bun.sleep(10);
console.log(activeChildren()[0].pid);
await running;
console.log("child ended on its own");
`);
  const proc = Bun.spawn([process.execPath, parent, child, work, marker], {
    stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { PATH: "/usr/bin:/bin", HOME: root, HTTPS_PROXY: "http://127.0.0.1:9" },
  });
  const reader = proc.stdout.getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) break;
    text += new TextDecoder().decode(value);
  }
  const childPid = Number(text.trim());
  expect(childPid).toBeGreaterThan(1);
  expect(await eventually(() => existsSync(grandchildFile) && readFileSync(grandchildFile, "utf8").trim() !== "")).toBe(true);
  const grandchild = Number(readFileSync(grandchildFile, "utf8").trim());
  expect(existsSync(join(work, CHILD_FILE))).toBe(true);
  proc.kill("SIGINT");
  expect(await proc.exited).toBe(130);
  reader.releaseLock();
  expect(await eventually(() => !alive(childPid) && !alive(grandchild))).toBe(true);
  expect(readFileSync(marker, "utf8")).toBe("released");
  expect(existsSync(join(work, CHILD_FILE))).toBe(false);
});
