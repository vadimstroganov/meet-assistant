# Install lifecycle: update, rollback, uninstall

How an installation moves between releases by itself, how to steer it by hand, how to remove it, and how a release is
cut.

## How an installation is laid out

`./install.sh` never runs the cloned sources. It extracts the built files of a release tag into
`<data>/versions/<version>/`, points `<data>/current` at it, and keeps a bare copy of the release repository in
`<data>/repo.git` for later updates. A small stable launcher, `<data>/boot.js`, starts whatever `current` points to.
The service unit and the `~/.local/bin/meet-assistant` command call the launcher, not a version, so an update
normally leaves them alone; a new version rewrites one only when its expected content changed.

## Updating

```mermaid
flowchart LR
  CK["check<br/>git ls-remote --tags"] --> I1{"idle?"}
  I1 -- "no: wait" --> I1
  I1 -- "yes" --> PR["prepare<br/>extract · pinned Bun · self-test on a DB copy"]
  PR --> ID{"idle?<br/>no call, no processing"}
  ID -- "no: wait" --> ID
  ID -- "yes" --> AC["activate<br/>flip current · restart"]
  AC --> CF{"starts and<br/>confirms?"}
  CF -- "yes" --> OK["new version runs<br/>extension reloads itself"]
  CF -- "no" --> RV["revert<br/>block that version"]
```

The service checks for a new release every six hours. A release is an annotated tag `vX.Y.Z` reachable from `master`;
it is installed automatically once the tag is `auto_update_delay_hours` old (12 by default). The update is prepared
and activated only when the recorder is idle: no call in progress, nothing being finished or summarized. A call never
loses audio to an update.

Before a new version runs, it is tested on a copy of your database. After the switch it has to start, bind its port
and open the real database; only then is the update confirmed. When a version does not get there, the launcher goes
back to the previous one on the next start of the service, after three failed starts or once three minutes have
passed since the switch, blocks the bad version, and `status` says so.

The extension follows the service: once the new version answers, the extension reloads itself into the matching
build, but never within a minute of a recorded call.

By hand:

```sh
meet-assistant update --check   # is there a newer release, and can the service read the repository
meet-assistant update           # prepare and switch as soon as the recorder is idle
meet-assistant update --now     # switch without waiting for idle
```

The extension's popup shows the running version next to the name. When a release is out, an Update button takes its
place and does the same as `meet-assistant update`.

A release that builds another search index is never installed automatically, because it embeds every call again at
the provider's price: `status` asks you to run `meet-assistant update`.

Set `auto_update` to `false` to update only by hand.

### Private mirrors

The public repository needs no credentials. If you install from a private fork or mirror, the background service
cannot ask for a password, so it needs access without a prompt. When it has none, `meet-assistant status` says so and
the popup shows “Meet Assistant can't update itself”. Then:

1. Create an access token that can read the repository. Pick a long expiry: when the token expires, updates stop
   again.
2. Run `meet-assistant config set update_token <token>`. A deploy token works too, as `<username>:<token>`.
3. Check with `meet-assistant update --check`: its `service` line must carry no error.

## Rolling back

```sh
meet-assistant rollback               # back to the previous release
meet-assistant rollback --to 0.9.10   # to any installed release
```

`rollback` lives in the launcher, so it works even when the current version cannot start. The version you left is
blocked: the updater does not take it again, and `./install.sh` skips it unless `--allow-blocked` is given. A version
that runs is never blocked, so going forward again later is a normal update.

A rollback never restores a database snapshot. Migrations only add, so the older version runs on the newer database
as it is. The service does take a snapshot before a release that grows the schema (`<data>/backups/`, the last two are
kept), for the case where you want one.

## Repairing

```sh
meet-assistant install --repair
```

rewrites the service unit, the command and the extension's files from the installed version and keeps your answers;
it captures the environment of the AI CLIs (`ai_env`, their paths and config directories) afresh.
It is the fix for a moved home directory, a deleted extension folder or a changed port. Running `./install.sh` from a
fresh clone does the same and also offers the newest release.

## Uninstalling

```sh
meet-assistant uninstall            # the service, the command, the extension, the installed versions
meet-assistant uninstall --purge --yes   # also the calls, the audio and the settings
```

Without `--purge` your calls, audio and settings stay where they are, and a later install picks them up. `--purge`
deletes nothing unless `--yes` confirms it. Remove the
extension in `chrome://extensions` yourself: Chrome does not let a program do it.

## Cutting a release

For maintainers. The release artifact is `dist/`, committed in the tagged commit: installations extract it with
`git archive` and never build anything.

```sh
bun run release 0.9.12                     # bumps the version, renames [Unreleased], builds dist/, commits
git push origin master                     # wait for CI to go green
git tag -a v0.9.12 -m "Meet Assistant 0.9.12" <commit>
git push origin v0.9.12
```

`bun run release` must run on the exact Bun version `package.json` pins, because that version is recorded in the
release and installed on every machine. It refuses a bundle whose self-test does not run. On the tag, CI rebuilds
`dist/` from the sources and compares it with the committed one, then publishes the GitHub release with the tag's
changelog section as its notes.

Tags are never moved: an installation that already took a tag would not notice. A bad release is followed by a new
one.

## See also

- [Getting started](getting-started.md)
- [Configuration](configuration.md#updates)
- [Troubleshooting](troubleshooting.md)
- [Design](design-v2.md): the update and activation rules in full
