// Manual: install.sh on Linux, in a throwaway Docker container (oven/bun:1.3.14, Debian 13). Not part of `bun test`:
// it needs Docker and the network (apt-get for git and curl inside the container).
//
//   bun test/e2e/install-linux.e2e.ts
//
// A release clone is prepared on this machine in a tmp directory (a real dist/ built from this checkout, committed
// and tagged v0.9.1), mounted READ-ONLY into the container and copied there. As the image's non-root user `bun`:
//   1. without --no-service the installer stops with the systemd --user explanation (containers have no user manager);
//   2. with --no-service it installs (Bun from the image via MEET_ASSISTANT_BUN, no downloads);
//   3. the installed command runs through the shim and boot.js: version, status, doctor;
//   4. a second run repairs and keeps the secret.

import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDist } from "../../scripts/release";
import { REPO_ROOT } from "../helpers";
import { runGit, Upstream } from "../lifecycle/fixtures";

const IMAGE = "oven/bun:1.3.14";
const home = mkdtempSync(join(tmpdir(), "ma-install-linux-"));
let failed = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed++;
};

try {
  const upstream = new Upstream(home);
  cpSync(join(REPO_ROOT, "install.sh"), join(upstream.dir, "install.sh"));
  await buildDist({ root: REPO_ROOT, outDir: join(upstream.dir, "dist"), version: "0.9.1", log: () => {} });
  upstream.git("add", "-A");
  upstream.git("commit", "-q", "-m", "Release v0.9.1");
  runGit(upstream.dir, home, ["tag", "-a", "v0.9.1", "-m", "Meet Assistant 0.9.1"]);

  const inner = [
    "set -u",
    "cd ~",
    "export MEET_ASSISTANT_BUN=/usr/local/bin/bun",
    "echo '### no-systemd'",
    "bash ~/clone/install.sh --yes --skip-chrome --no-mcp --no-verify --no-path; echo \"exit=$?\"",
    "echo '### install'",
    "bash ~/clone/install.sh --yes --no-service --skip-chrome --no-mcp --no-verify --no-path; echo \"exit=$?\"",
    "echo '### layout'",
    "readlink ~/.local/share/meet-assistant/current; readlink ~/.local/share/meet-assistant/runtime/bun; stat -c '%a %n' ~/.config/meet-assistant/secret ~/.local/share/meet-assistant",
    "echo '### version'",
    "~/.local/bin/meet-assistant version",
    "echo '### status'",
    "~/.local/bin/meet-assistant status",
    "echo '### doctor'",
    "~/.local/bin/meet-assistant doctor; echo \"exit=$?\"",
    "sha256sum ~/.config/meet-assistant/secret > /tmp/secret.before",
    "echo '### repair'",
    "bash ~/clone/install.sh --yes --no-service --skip-chrome --no-mcp --no-verify --no-path; echo \"exit=$?\"",
    "sha256sum -c /tmp/secret.before && echo secret-kept",
  ].join("\n");
  const outer = [
    "set -e",
    "apt-get update -qq >/dev/null",
    "DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends git curl ca-certificates >/dev/null",
    "cp -a /src /home/bun/clone",
    "chown -R bun:bun /home/bun/clone",
    "su bun -s /bin/bash /home/bun/clone/steps.sh",
  ].join("\n");
  // The steps run as the non-root user from a file next to the clone (untracked: not part of the release).
  writeFileSync(join(upstream.dir, "steps.sh"), `${inner}\n`);
  const proc = Bun.spawnSync(["docker", "run", "--rm", "-v", `${upstream.dir}:/src:ro`, IMAGE, "bash", "-c", outer], { stdout: "pipe", stderr: "pipe" });
  const out = proc.stdout.toString();
  const err = proc.stderr.toString();
  console.log(out);
  if (err.trim() !== "") console.log(`--- stderr\n${err}`);
  const section = (name: string) => out.split(`### ${name}\n`)[1]?.split("\n### ")[0] ?? "";
  check(proc.exitCode === 0, "the container ran");
  check(section("no-systemd").includes("exit=1"), "without --no-service the installer stops (no systemd --user in a container)");
  check(err.includes("systemctl --user") && err.includes("--no-service"), "and says why and what to do");
  check(section("install").includes("exit=0") && section("install").includes("Meet Assistant 0.9.1 is installed"), "install with --no-service succeeds");
  check(section("layout").includes("versions/0.9.1") && section("layout").includes("/usr/local/bin/bun"), "current and runtime/bun point where they should");
  check(section("layout").includes("600 /home/bun/.config/meet-assistant/secret") && section("layout").includes("700 /home/bun/.local/share/meet-assistant"), "secret 0600, data root 0700");
  check(section("version").includes("version  0.9.1") && section("version").includes("channel  stable"), "version runs through the shim and boot.js");
  check(section("status").includes("Meet Assistant 0.9.1") && section("status").includes("no service"), "status explains there is no service");
  check(section("doctor").includes("ok   codec") && section("doctor").includes("ok   release"), "doctor checks the install (codec, release)");
  check(section("repair").includes("exit=0") && section("repair").includes("secret-kept"), "a second run repairs and keeps the secret");
} finally {
  rmSync(home, { recursive: true, force: true });
}
console.log(failed === 0 ? "\nall checks passed" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
