import { afterEach, expect, test } from "bun:test";
import { readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { createLogger, daemonLogger, rotateLog, stdoutEcho } from "../../src/daemon/logger";
import { scratchDir } from "./fixtures";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("lines are appended with an ISO timestamp, into a created 0700 directory", () => {
  const logs = join(scratchDir("ma-logger-", dirs), "logs");
  const log = createLogger({ file: join(logs, "daemon.log"), now: () => new Date("2026-09-26T10:00:00.000Z") });
  log("listening on 127.0.0.1:27190");
  log("second");
  expect(readFileSync(join(logs, "daemon.log"), "utf8")).toBe("2026-09-26T10:00:00.000Z listening on 127.0.0.1:27190\n2026-09-26T10:00:00.000Z second\n");
  expect(statSync(logs).mode & 0o777).toBe(0o700);
});

test("past the size limit the log rotates into .1 … .3 and the oldest is dropped", () => {
  const dir = scratchDir("ma-logger-", dirs);
  const file = join(dir, "daemon.log");
  const log = createLogger({ file, maxBytes: 100, keep: 3, now: () => new Date(0) });
  for (let i = 0; i < 40; i++) log(`line ${String(i).padStart(2, "0")} ${"x".repeat(20)}`);
  expect(readdirSync(dir).sort()).toEqual(["daemon.log", "daemon.log.1", "daemon.log.2", "daemon.log.3"]);
  for (const name of readdirSync(dir)) expect(statSync(join(dir, name)).size).toBeLessThanOrEqual(100);
  expect(readFileSync(file, "utf8")).toContain("line 39");
  expect(readFileSync(`${file}.1`, "utf8")).not.toContain("line 39");
  const all = readdirSync(dir).map((name) => readFileSync(join(dir, name), "utf8")).join("");
  expect(all).not.toContain("line 00");
});

test("rotating a missing log is harmless; a logger never throws", () => {
  const dir = scratchDir("ma-logger-", dirs);
  rotateLog(join(dir, "none.log"));
  expect(readdirSync(dir)).toEqual([]);
  const log = createLogger({ file: "/dev/null/impossible/daemon.log" });
  expect(() => log("still fine")).not.toThrow();
  const echoed: string[] = [];
  daemonLogger(dir, (line) => echoed.push(line))("hello");
  expect(echoed[0]).toEndWith(" hello");
  expect(readFileSync(join(dir, "daemon.log"), "utf8")).toEndWith(" hello\n");
});

test("the daemon echoes to stdout (a terminal, a pipe), but not when stdout is the service manager's file", () => {
  expect(typeof stdoutEcho(() => false)).toBe("function");
  // launchd/systemd append stdout to logs/service.out: never rotated, it would repeat daemon.log forever.
  expect(stdoutEcho(() => true)).toBeUndefined();
  expect(stdoutEcho(() => { throw new Error("EBADF"); })).toBeUndefined();
});
