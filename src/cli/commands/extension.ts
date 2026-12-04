// `meet-assistant extension [path|rebuild]`: where the Chrome extension lives and how to load it (the path goes to the
// clipboard too); `path` prints only the path; `rebuild` fills the current release's template into the extension
// directory again (after a new secret or port: then reload the extension in chrome://extensions).

import { join } from "node:path";
import { CliError } from "../args";
import type { Command } from "../command";
import { commandConfig } from "../deps";
import { buildIdFor, fillExtension, installedBuildId } from "../../install/extension-fill";
import { installRecordOrNull } from "../../install/record";
import { readReleaseInfo } from "../../install/release-info";
import { defaultSeams, type LifecycleSeams } from "../../install/seams";
import { resolvePaths } from "../../paths";
import { copyToClipboard } from "../../platform/clipboard";
import { serviceOrigin } from "../../recorder/paths";
import { linkSecret, loadSecret } from "../../recorder/secret";

export function makeExtensionCommand(seams: LifecycleSeams): Command {
  return {
    name: "extension",
    usage: "extension [path|rebuild]",
    summary: "where the Chrome extension is and how to load it; rebuild it for this machine",
    async run(args, deps) {
      const cfg = commandConfig(deps);
      const paths = resolvePaths(deps.env, deps.home);
      const install = installRecordOrNull(paths.installJson);
      const dir = cfg.extensionDir ?? install?.extensionDir ?? paths.defaultExtensionDir;
      const action = args.positionals[0];
      if (action === "path") {
        deps.io.out(dir);
        return 0;
      }
      const secret = loadSecret(paths.secretFile);
      const release = readReleaseInfo(paths.currentLink);
      if (action === "rebuild") {
        if (release === null) throw new CliError("no installed release to build from: in a checkout, run `bun scripts/build-extension.ts`");
        if (secret === null) throw new CliError(`no secret at ${paths.secretFile}: run meet-assistant install --repair`);
        const result = fillExtension({
          templateDir: join(paths.currentLink, "extension"), outDir: dir, token: secret, linkSecret: linkSecret(secret),
          origin: serviceOrigin(cfg.port), buildId: buildIdFor(release.version, secret, cfg.port), includeKey: cfg.extensionKey, version: release.version,
        });
        deps.io.out(`Rebuilt ${dir} (${result.buildId}). If Chrome shows an error for Meet Assistant, press its reload button in chrome://extensions.`);
        return 0;
      }
      if (action !== undefined) throw new CliError(`unknown action "${action}": use path or rebuild`);
      const copied = await copyToClipboard(seams.run, seams.platform, deps.env, dir);
      const built = installedBuildId(dir);
      const expected = secret !== null && release !== null ? buildIdFor(release.version, secret, cfg.port) : null;
      deps.io.out(`${dir}${copied === null ? "" : "   (copied to the clipboard)"}`);
      deps.io.out(built === null
        ? "Not built yet: meet-assistant extension rebuild (or install --repair)."
        : expected !== null && built !== expected
          ? `Built as ${built}, but this machine expects ${expected}: run meet-assistant extension rebuild.`
          : `Build ${built}.`);
      deps.io.out("To load it (once, in the Chrome profile you use for Meet): chrome://extensions → Developer mode → Load unpacked →");
      deps.io.out(seams.platform === "darwin" ? "Cmd+Shift+G, paste the path, Enter, Select." : "Ctrl+L, paste the path, Enter, Select.");
      return 0;
    },
  };
}

export const extension = makeExtensionCommand(defaultSeams());
