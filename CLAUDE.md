# CLAUDE.md

Meet Assistant records the Google Meet calls a user joins (Chrome extension → local daemon), transcribes them
(DeepInfra Whisper), writes AI notes (`claude -p` / `codex exec` / an OpenAI-compatible API) and serves the archive
through a CLI and a stdio MCP server, all over one local SQLite database. macOS and Linux, Bun + TypeScript, no build
step in development. The binding design is [docs/design-v2.md](docs/design-v2.md); read it before changing behaviour.
`AGENTS.md` is a symlink to this file.

## Layout

| Path | What |
|---|---|
| `src/cli/main.ts` | the only process entry: `daemon`, `mcp`, `__finish-child`, `__selftest`, else a CLI command |
| `src/cli/registry.ts`, `src/cli/commands/<name>.ts` | one file per command; `deps.ts` is the seam (config, DB, LLM, output) |
| `src/daemon/main.ts` | the service: instance lock, recorder first, then the guarded hooks `startStore`, `startAiWorker`, `startUpdaterHook` |
| `src/daemon/ai-worker.ts`, `updater.ts`, `logger.ts` | AI notes + search index passes; reconcile, activation confirm, update timer; `logs/daemon.log` |
| `src/recorder/` | the recorder core: `service.ts` (starts it, `activity()`), `app.ts` (HTTP `/v2/*`), `ingest.ts`, `finish.ts`, `job.ts` (pipeline child), `pipeline.ts`, `chat.ts` (chat events → turns), `stt/`, `compress.ts`, `retention.ts`, `calls.ts`, `meeting-groups.ts` (rejoins as one meeting, a view), `group-notes.ts`, `remove.ts` (deleting a meeting, with recovery), `recording-id.ts`, `instance.ts` (one daemon per data root), `extension-tracker.ts` |
| `src/recorder/wire-contract.ts` | frozen extension↔daemon identifiers (see Contracts) |
| `src/store/` | the outbox (`transcript.json` → `calls`, `db.json` markers), dedupe, titles, the notes a call detail shows |
| `src/config.ts`, `src/paths.ts` | the flat config key set; every on-disk location |
| `src/db/` | `schema.sql`, `migrate()`, `upsertTranscript`, `import-db` |
| `src/core/`, `src/indexer.ts`, `src/embed/` | queries, search, vectors, chat (the chat turn's kind and line), the embedding index and its breaker |
| `src/summarize/`, `src/llm/`, `prompts/` | AI notes: runners, classification, breaker, the `ai` lock |
| `src/mcp/` | MCP tools (`buildTools` is the test seam), `serve.ts` |
| `src/install/` | installer, updates (`update.ts`, `reconcile.ts`, `selftest.ts`), `extension-fill.ts`, locks, doctor's `checks.ts` |
| `src/platform/` | launchd/systemd units and control, clipboard, login-shell environment, the process runner |
| `src/status.ts`, `src/doctor.ts` | `status` and `doctor` (read-only; doctor never creates or migrates the database) |
| `boot/boot.js` | source of `<data>/boot.js`: runs `current/`, counts activation attempts, reverts, `rollback` |
| `extension/src/` | MAIN realm (`main.ts`, `meet-channels.ts` captions and chat, `reoffer.ts` replay), relay (`isolated.ts`, `health.ts`), service worker (`worker.ts`), `shared.ts` (types) |
| `extension/ui/` | popup and meetings page; `dev/preview.ts` serves them with a fake `chrome` |
| `extension/build-manifest.ts` | manifest.json from the keyless template + `manifest-key.json` (the key only when asked) |
| `scripts/build-extension.ts` | dev build into extension_dir for the configured port; `--template` for a release |
| `scripts/release.ts` | `dist/`: one bundle, prompts, the extension template, boot.js, release.json |
| `scripts/release-notes.ts` | a tag's CHANGELOG section; fails on a missing/empty section or a tag that disagrees with package.json |
| `bench/` | offline replay benchmark on recorded fixtures (not in the repo) |
| `test/` | unit tests by area; `test/recorder`, `test/extension`, `test/lifecycle`, `test/integration` (one call end to end through an in-process daemon), `test/e2e` (real Chrome, Docker), `test/live` (real DeepInfra) |

## Commands

```sh
bun install --frozen-lockfile
bun run check                                   # all tests, then bunx tsc --noEmit: both must be green
MEET_ASSISTANT_FIXTURES_DIR=/nonexistent bun test --parallel=4   # skip the benchmark fixtures
bun test test/config.test.ts -t 'precedence'    # one file, one test
bun src/cli/main.ts <command>                   # the CLI from the checkout (`help` lists commands)
bun src/cli/main.ts daemon                      # the recorder on the configured port
bun scripts/build-extension.ts                  # extension into extension_dir (creates the secret if missing)
bun extension/ui/dev/preview.ts                 # UI preview on 127.0.0.1:47399
bun run release --no-commit                     # build dist/ and run its __selftest (the pinned Bun only for a release)
```

Never pipe `bun test` through `tail` while verifying: the pipeline hides the exit code. Green tests are not a clean
typecheck: Bun strips types, so run `bun run check`. `*.e2e.ts` and `test/live/*` are manual scripts run with
`bun run <file>` (usage in each file's header; they need Chrome for Testing, `MEET_ASSISTANT_TEST_CHROME`, or a real
key) and are not part of `bun test`.

Bun >= 1.3.14: `engines.bun` names the exact version a release pins and CI's `oven/bun` image runs. The suite needs
`git` (tests build throwaway repositories) and a non-root user: as root, file-mode tests cannot fail and `install.sh`
refuses to run.

## Testing contract (hermetic)

- No network, no real services, no real `claude`/`codex`, no real DeepInfra or Voyage. Every IO boundary is an
  injected seam (`fetch`, `RunProcess`, `CliDeps`, `DoctorDeps`, `readFile`, `statfs`, a Pipeline's `transcribe`).
- Never the user's real `~/.config`, `~/.local/share` or `~/Library` paths: tmp dirs (`mkdtemp`) and an explicit env
  (`MEET_ASSISTANT_HOME`, `MEET_ASSISTANT_CONFIG_DIR`, `MEET_ASSISTANT_CONFIG`, `MEET_ASSISTANT_PORT`) for every child
  process; `loadConfig({ env, home, readFile })` in unit tests (`test/helpers.ts` `testConfig()`).
- Each test opens its own `openDb(":memory:")` + `migrate(db)`. Time comes from injected `now`; no `setSystemTime`,
  no `mock.module`. `FakeEmbedder` (hashed bag of words, `fake-1`/64) stands in for embeddings.
- Child-process tests pass a dead proxy (`HTTPS_PROXY=http://127.0.0.1:9`) so nothing can leak to a provider.
- A daemon started with the default hooks runs the AI worker and the updater: its config sets `llm_provider` and
  `embed_provider` to `none` and `auto_update` to false (or the test passes `hooks`).
- Real-browser and live tests run with `--mute-audio`, and never while the user is in a call. Payload sampling
  (`MEET_ASSISTANT_SAMPLE_CODES`) is for test meeting codes only.

## Repo language

English everywhere: code, comments, docs, prompts, UI strings, commit messages. Exceptions (`test/repo-language.test.ts`):
`test/**` (Russian speech as data), and source files that carry Russian as DATA (Whisper hallucination phrases, Meet's
Russian UI labels, language names) and say so with `repo-language: cyrillic-data`.

The docs are tested too: `AGENTS.md` must read the same as `CLAUDE.md` (`test/agent-docs.test.ts`); every relative
link and `#anchor` in tracked markdown must resolve and every `docs/*.md` must be linked from the README
(`test/docs-links.test.ts`); the facts the README and the user pages under `docs/` state (default providers, quoted
UI strings, commands and flags, configuration keys, the MCP tools) are pinned to the code (`test/readme.test.ts`), so
changing one of them fails the suite until the docs follow. The same holds for the
commands, flags, keys and messages of `docs/install-with-ai.md`, the guide a user's AI agent installs from
(`test/install-with-ai.test.ts`).

## Configuration and paths

- One flat JSON file: `MEET_ASSISTANT_CONFIG`, else `<config dir>/config.json` (`MEET_ASSISTANT_CONFIG_DIR`, else
  `$XDG_CONFIG_HOME/meet-assistant`, else `~/.config/meet-assistant`). Per key: env, then file, then default. The env name
  of every key is `MEET_ASSISTANT_<KEY>` (e.g. `MEET_ASSISTANT_DEEPINFRA_API_KEY`); generic names (`EMBED_DIM`,
  `LLM_PROVIDER`, `PORT`) are ignored on purpose, a dev shell must never repoint the index or the AI. Keys and defaults
  live in `CONFIG_KEYS`/`DEFAULTS`; `config.example.json` is pinned.
- Loading never fails on keys: unknown/retired keys and bad values are `warnings` (default used); an unparseable file
  is `error`: the CLI stops via `commandConfig`; the daemon's reader keeps the LAST GOOD config, and a daemon that starts
  on a broken file records on install.json's port, finishes no call and holds store/AI/retention/updates until the file
  parses (`config` part in /v2/status). Each feature checks what it needs.
- Nothing depends on the cwd or the checkout: relative paths in the file resolve against the file's directory;
  relative `MEET_ASSISTANT_*` paths are refused. Only `appRoot()`/`bundledPrompt()` look at where the code lives.
- Data root: `MEET_ASSISTANT_HOME`, else `$XDG_DATA_HOME/meet-assistant`, else `~/.local/share/meet-assistant`;
  `resolvePaths()` names everything under it (recordings, state, logs, versions, runtime, boot.js, install.json).
- The daemon reads config through `createConfigReader` (re-read on change): the STT key, self name and language apply
  to the next call without a restart. Port and extension dir need a restart and an extension rebuild.
- `saveConfig` is the only writer: merge, validate known keys, 0600 temp + rename in a 0700 dir; never overwrites a
  file that does not parse.
- The recorded Bun path is never `realpath`ed: a profile symlink survives Bun updates, a `/nix/store/...` path rots.

## Contracts (change only deliberately)

- `src/recorder/wire-contract.ts`: `gmc2-hello`, the `gmc2:` HMAC salt, link-secret derivation, `x-gmc-meta`,
  `x-ma-build`, `/v2/*` routes, build defines. Installed extensions depend on them; the test pins every value.
- `extension/src/shared.ts`: `ServiceStatus` (+ optional `ServiceStatusExtras`, `recording` included), `CallSummary`,
  `CallDetail` (`dbId`, `notesState`, `notes`, `hidden`, `lateAudio`). Pages must treat optional fields as absent on older daemons.
- `transcript.json` (`schema: google-meet-catcher/transcript@1`) and `done.json` keep their shape; `done.json.published`
  is always null now (it named the removed inbox copy).
- `SummaryResult` failures carry `kind`, `scope` (`call` | `provider`) and `retryAt`; `SttProvider` has `capabilities`.
- `CURRENT_SCHEMA_VERSION = N` stays a one-line literal in `src/db/index.ts` (read from source by release tooling).

## Gotchas worth knowing

Meeting groups are a directory-based view requested with `groups=1`; the archive, search, CLI and MCP keep
individual recordings and their notes. Mutations confirm recording identities with a membership guard.
Whole-meeting notes live in the first recording's `group-notes-<digest>.json`; only a live finish authorizes
automatic notes for that exact input within seven days. Historical meetings need a guarded request. All notes
share the AI lock, attempt budget and provider breaker, including model fallbacks.

Recorder and extension:
- Nothing may throw into Meet: MAIN-realm hooks call the native first and wrap their work. Content scripts are classic
  IIFE bundles; a module bundle silently fails at `document_start`.
- Only the service worker talks to `127.0.0.1` (a content-script fetch triggers Chrome's Local Network Access prompt).
  The worker sends the bearer only after the daemon proves the secret; the token is baked into `worker.js` only.
- The daemon only loads the secret; install/repair (and `scripts/build-extension.ts`) create it. A new secret, port
  or extension dir locks out an already-loaded extension until it is rebuilt and reloaded.
- The worker self-reloads when `/v2/build` differs, but never within 60 s of a recorded call; `chrome.runtime.reload()`
  orphans the relay and does not re-inject it (the worker re-injects `isolated.js` on install/update). A release
  daemon answers `buildIdFor(version, secret, port)`, fixed at start (the id every fill bakes in); a checkout reads the
  dev build's `build.json` once. Only bearer requests mark an extension connected/current; a build heard only on the
  unauthenticated `/v2/hello` is `extension.unverified`.
- The manifest template has no `key`; `extension/manifest-key.json` ships beside it and a build or fill adds the key
  only when `extension_key` (default true) asks. Adding a key to an extension loaded without one changes its id (new
  storage, calls recorded twice): an in-place migration of such an extension runs with `extension_key=false`.
- Meet's data channels change per account without notice (`captions_v2` vanished on 2026-09-25): keep both decoders and
  the DOM fallback. Tile-name label stoplists are Russian/English only.
- Captions without Fireflies (measured 2026-09-28/29): the page realm subscribes Meet's v1 `captions` on a channel of its
  own with a `caption_config` on `media-session`, sent as a pair (the server ignores the same language again). Meet's CC
  switched on over a subscription of ours stays empty until CC is switched off and on, so the page realm blinks CC then
  (`meet.cc_cycle`). Meet sends nothing and closes no channel on CC off: the CC button is the only sign, and the page realm
  reads it itself (the relay's report arrives after Meet's request). `captions.stalled` is the relay's safety net.
- Chat (measured 2026-10-15): other people's messages arrive on Meet's `collections` channel in frames that are gzip as
  a whole (the page realm inflates them and reads `decodeCollectionsChat`); the user's own messages come back on
  `meet_messages` as the server's answer to the send (`decodeMessagesChat`, plain `{1: body}` or `{2: gzip(body)}`).
  Both become `meet.chat` items that carry the sender's display name (`n`), so naming needs no roster; outgoing frames
  are never read. The relay reads the chat panel into `chat` events as a fallback (`chatMessages` in meet-dom.ts: tier 1
  anchors on `[data-message-id]` inside `.Ss4fHf` groups, the user's own group has no name leaf; the panel's DOM
  persists hidden once it was opened). Meet draws the user's own message at once under a temporary key (a plain number)
  and re-renders it under the server's id when the answer comes (700 ms measured): a keyless line with a line under an
  id of the same sender and text within `DOM_RENDER_MS` (30 s) is that first render, never a second message. `src/recorder/chat.ts` makes one turn per message (`stream: "chat"`, `via: "chat"`
  / `"chat_private"`), dedupes the panel against the channel by message id first, then by sender, text and ±30 s (a
  baseline panel line at any time), and keeps only messages inside the part's stretch; chat never extends a call. The
  next part of the same meeting starts with the ids (never the text) of its chat so far (`chat.seen`, `continuation`),
  so a message delivered again is no new turn. Meet has no direct messages or per-message reactions today
  (`chat_private` is unused; a meeting-level reaction is `dcrpc` traffic the decoders never see). `sentences.kind` (v10)
  and `src/core/chat.ts` are what every reader shares.
- Ack PCM immediately and process later: a service-worker fetch longer than 30 s kills the worker. The pipeline runs in
  a child (`main.ts __finish-child`); the parent acks large IPC replies before the child exits (Bun loses them otherwise).
- Bun's `fetch` has its own 300 s idle timeout: the STT client passes `timeout: false`. The model id must be the
  namespaced `openai/whisper-large-v3`. 401/402/403 (key or balance), and a 4xx whose error code/type is
  `insufficient_quota`, `billing_hard_limit_reached`, `billing_not_active`, `access_terminated` or `account_deactivated`
  (OpenAI answers an empty balance with 429), wait for the key at once (12 h; the STT monitor's probe, a new key or
  `retry` releases them), never on the 1/5/30 min schedule and never published with holes. A refusal that returns for
  a key changed since its attempt started (the fingerprint differs) marks nothing: the call runs again at once.
- One daemon per data root: `<data>/locks/daemon.lock` (`owner.json`, heartbeat 30 s; stale after 10 min, a dead pid
  or a reboot). A second daemon stands by (nothing started, port not bound, `standby` in `state/daemon.json`) and takes
  over when the holder stops (a live pid's lock only after two unchanged heartbeats 2×30 s apart on its own clock); a
  holder whose token was replaced stops and exits. Hooks start only after the lock; the port is retried forever.
- `/v2/build` answers the build pinned at start (`buildIdFor(version, secret, port)`) once extension_dir holds it; before
  reconcile filled it, and to an old worker without `x-ma-build`, it answers the directory's build.json, so no worker
  reloads into files that are not there (an old Meet Catcher worker has no reload guard and would storm).
- ai_env's proxies are applied to the daemon itself (STT, embeddings, updates) with loopback always in NO_PROXY; the CLI
  adds loopback to NO_PROXY at start. Clear a proxy variable with "", never delete: Bun keeps using a deleted one.
- boot.js exports the running bundle as `MEET_ASSISTANT_ENTRY`; the pipeline child runs that, never `argv[1]` (boot.js
  would start whatever `current` points to by then). The child logs over its IPC channel into `logs/daemon.log`.
- The daemon logs to `logs/daemon.log` (rotating), echoed to stdout unless stdout is a regular file: launchd/systemd
  append stdout to `logs/service.out`, which is never rotated.
- `compress.ts` commits (link FLAC, unlink PCM) with no `await` between the checks and the unlink, so ingest cannot
  rename the directory in between. FLAC is libFLAC via `libflacjs` (asm.js build, bundles into the release; no afconvert,
  flac or ffmpeg needed); compression yields to the event loop every ~10 ms, and every FLAC is decoded and compared with
  its PCM before the PCM is deleted.
- A `keep-audio` file in a call directory keeps every byte (prune, compression, retention all skip it).
- A call is published part by part across a long hole (a laptop asleep, an hour or more) and past `MAX_PART_MS`:
  the finisher builds the next part in `<page>/.next-part` and moves it in with done.json (`Ingest.recover` finishes
  the move after a crash). A next part may take a stream's `.pcm` as a hard link, its lines' offsets past bytes that
  belong to the part before. Audio that arrives for a finished part is noted in `late-audio.jsonl` (the call's
  `lateAudio`, the markdown and get_transcript's first line) unless another stream the transcript read carried it
  (`debug.coveredStreams`).
- The relay's `dom.health` (every 60 s, `leave: true` while in the call) is a wire the daemon depends on: while it is
  fresh and the page's audio still comes, a silent call is held up to 30 min instead of 10 (a break is not a leave).
- The user's shared tab or screen audio travels as kind `source` with `share: true` on every batch (a new kind would be
  a 400 on an older daemon) and is transcribed as its own channel under `Presentation`, a label that is nobody.
- Meet moves a tab to another meeting without a page load, so one page directory can hold two meetings: the first
  join with another code (`parts.ts meetingChange`) ends the call before it. The directory is split there only when
  that call is finished (never moved aside unfinished); until then the list, a rename and the pipeline read the first
  meeting only. A part's id counts the page's parts (`part`), its title its meeting's (`meetingPart` in part.json).

Database:
- New `calls` columns go in `ADDED_CALL_COLUMNS` (appended, idempotent ALTER); anything else is an
  `if (version < N)` step. Migrations are additive: never drop or rename a column in the release that stops using it.
- `migrate()` runs in `BEGIN IMMEDIATE`; any opener may migrate; a newer `user_version` is left alone with a warning.
  `openDb` sets `busy_timeout` before switching to WAL (and retries the switch within it): two new openers must not
  race. The store passes a short `busyTimeoutMs` (the daemon's event loop must not stall) and retries with backoff.
- `import-db` and `doctor` compare tables and columns by name and ignore extras. `doctor` opens read-only and never
  migrates or creates the database.
- `upsertTranscript` is the only transcript writer: an empty payload never deletes a stored transcript; it writes
  `transcript_hash`, never the summary or hiding columns, and a changed hash resets `summary_attempts`, `_next_at`,
  `_error_kind` and `_error` (the failures were about the old transcript). Archived rows with both hashes NULL are
  summarized, not pending.
- `user_version` (schema) and `embed_meta.vec_version` (vector cache) are different counters. Every vector write bumps
  `vec_version`, or long-lived readers (MCP) search a stale matrix.

Search, index, AI:
- `metaMatchesEmbedder` is the single compatibility rule for search and for the destructive re-index wipe. Bumping
  `INDEX_SCHEME` or the embedder identity re-embeds the whole corpus (paid). Voyage retries network errors, 429, 5xx
  and HTML (edge) 403s; a JSON 4xx is a real error.
- Relevance thresholds are code constants in `src/core/queries.ts`, not config.
- Indexer probation: a fresh index or a changed identity embeds a probe first (never wipe before it succeeds); a 400
  before the current identity has indexed any call stops the run (`bad_request`: embed_model/dim/batch). Only after
  that does a 400 skip one call, marked `indexed_hash = skipped:<config>` and pending again once the config changes.
- `<data>/locks/ai.lock` (kind `ai`): one summarizer/indexer across the daemon's AI worker and the CLI's `summarize`
  and `index`; the holder touches `heartbeat` per call, so a live, beating holder is never taken over.
- `claude -p` runs with no tools and no MCP servers; output is read only from `structured_output`. The output language
  is a prompt placeholder; the owner sentinel `unassigned` is never translated. `language` and `output_language` are
  `ru` or `en` (the extension's LANGUAGES); anything else is a config warning and `ru`.
- MCP: stdout is JSON-RPC only (log to stderr); tools are read-only and report errors in-band as JSON. What the config
  turns off (`llm_provider none`, `embed_provider none`) reads as off, never as pending notes or a degraded search.

Releases and updates:
- A release commits `dist/` in the tagged commit (`bun run release X.Y.Z`, on the pinned Bun only); tags are never
  moved. `verifyBundle` refuses a bundle whose `__selftest` does not run.
- The updater prepares (extract, pinned Bun, `__selftest` on a DB copy) and activates only when idle: no call stored a
  batch in 2 min, no call joined and not left (no done.json, no attempts.json, heard from in the last 3 h), nothing
  being finished, no ingest, no AI pass. `/v2/status.recording` is that list; `status` and the installer read file
  times only when the daemon is down. Without a service (`--no-service`) it only prepares, and `install` refuses to
  switch versions while a `meet-assistant daemon` answers the hello proof.
- A new version confirms its activation once its recorder listens and a real store says `ok` (the placeholder store
  never counts); only the confirm writes install.json's version. Otherwise it exits and boot.js reverts after 3
  attempts or 3 min, blocks that version and records `lastRevert`; a rollback records `lastRollback`. Neither touches
  the check's state/error (`updateView` also maps an older boot.js's error notes): status/doctor show them apart until a
  version at least as new as the one left confirms. A version that runs is never blocked: the confirm and a daemon
  start take it (and its confirmed update's `from`) off the list.
- `rollback` without `--to` only goes back (older, not blocked, or the confirmed update's `from`); `--to` picks any
  installed version and unblocks it. Rollback never restores a snapshot: migrations are additive.
- `./install.sh` installs the newest tag not in `update.json.blocked`; when the newest is blocked it keeps and repairs
  the installed version. `--allow-blocked` (passed on to `install`, which refuses a blocked switch without it) takes it.

## Process

GitHub (`vadimstroganov/meet-assistant`), branch `master`. A user-visible change adds a line under `## [Unreleased]` in
`CHANGELOG.md` (internal work: tests, refactors, CI, agent docs, adds none); only a release bumps `package.json` (tag
`vX.Y.Z`, never moved). CI (`.github/workflows/ci.yml`) runs `bun run check` on every push to `master` and on every
pull request; on a release tag, `release.yml` runs it again, rebuilds `dist/` and compares it with the committed one,
and publishes the GitHub release with the tag's changelog section. See [CONTRIBUTING.md](CONTRIBUTING.md).
