# Contributing

Thanks for looking. This page is a router: it lists the rules a patch is judged by and points at the page that owns
each one. The deep handbook is [`CLAUDE.md`](CLAUDE.md): the layout, the hermetic testing contract, the frozen
contracts and the subsystem gotchas live there, and `AGENTS.md` is a symlink to it, so coding agents read the same
text.

## Setup

You need **Bun 1.3.14 or newer**, `git`, and a user that is not root. There is no build step in development: an edit
in `src/` is live immediately.

```sh
bun install --frozen-lockfile
bun run check                    # the whole suite, then bunx tsc --noEmit
bun src/cli/main.ts help         # the CLI from the checkout
```

Run one file with `bun test test/config.test.ts`, or one case with `-t 'substring'`. Never pipe test output through
`tail` or another pipeline while verifying: the pipeline replaces the exit code and hides a failure.

The suite is hermetic: no network, no real services, no real `claude` or `codex`, never your real config or data. It
runs on a machine that has never been set up.

## What gets a patch rejected

- **A red `bun run check`.** Green tests alone are not enough: Bun strips types without checking them, so the type
  check is part of the gate.
- **Non-English prose** in code, comments, docs, prompts, UI strings or commit messages.
  `test/repo-language.test.ts` fails on a Cyrillic character outside the two documented exceptions: test data, and
  source files that carry another language as data and say so.
- **New IO that skips a seam.** Every boundary (HTTP, subprocess, filesystem, clock) is injected, which is what keeps
  the suite hermetic. See the testing contract in [`CLAUDE.md`](CLAUDE.md).
- **A change to a frozen contract** made in passing: the extension's wire identifiers, the shape of
  `transcript.json`, a dropped or renamed database column. Installed copies depend on them.
- **A missing changelog entry.** A user-visible change adds one under `## [Unreleased]` in
  [`CHANGELOG.md`](CHANGELOG.md); internal work (tests, refactors, CI, agent docs) adds none.
- **A version bump.** Only a release touches the version in `package.json`.
- **Documentation that drifted.** The facts the README and the docs state are pinned to the code by tests
  (`test/readme.test.ts`, `test/install-with-ai.test.ts`, `test/docs-links.test.ts`): change the code and the docs
  together.

## Pull requests

Branch from `master` and open a pull request against it. Keep a patch to one change and say how you verified it: the
exact command and its result, and for a behaviour change how you exercised the path. Write the test first and watch it
fail.

Documentation-only patches are welcome; `test/docs-links.test.ts` catches a dead link or a stale `#anchor` for you.

## Releasing

Installed copies update themselves from annotated release tags `vX.Y.Z`, so the tag is the release, and a tag is
never moved. The flow is in [Cutting a release](docs/lifecycle.md#cutting-a-release).
