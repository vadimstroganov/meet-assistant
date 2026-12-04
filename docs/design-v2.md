# Meet Assistant: design v2

The binding design of the product: what every part does and why, with the edge cases. The user-facing pages are
[How it works](architecture.md) and [Install lifecycle](lifecycle.md); the contributor's shortlist of pitfalls is
[`CLAUDE.md`](../CLAUDE.md).

Meet Assistant grew out of two programs: a meeting archive (CLI, MCP server, AI notes, search over one SQLite file)
and a call recorder (Chrome extension and local service). Some identifiers and compatibility paths below still carry
the recorder's former name; installed extensions depend on them. Where the text says MA it means the archive's code,
and REC the recorder's.

Decisions that bind this design: install = `git clone` + `./install.sh`; **auto-update from release tags, never
during a call**; every user brings their own DeepInfra (required) and Voyage (optional) keys; AI via `claude -p` and
`codex exec` subscriptions; English UI, brand "Meet Assistant"; macOS + Linux; **call hiding (`hide`/`unhide`)**.

## 1. Architecture

```
Chrome (Meet tab): main.js (MAIN) → isolated.js (relay) → worker.js (SW) ──HTTP 127.0.0.1:<port>──┐
                                                                                                  ▼
meet-assistant daemon  (launchd LaunchAgent / systemd --user; KeepAlive / Restart=always)
  1. recorder core (starts FIRST, no DB dependency): HTTP /v2/*, ingest, finisher sweep, finish child, retention,
     compression, disk watch  — unchanged REC behaviour, fail-open
  2. store (starts after, guarded, retried with backoff; failures never stop the recorder):
     outbox (transcript.json → SQLite), AI worker (summaries), indexer (embeddings)
  3. updater (every 6 h), log rotation
meet-assistant mcp   (stdio; spawned by Claude Code / Codex; 12 read-only tools)
meet-assistant <cmd> (CLI)
```

All TypeScript on Bun. One bundle per release (`dist/meet-assistant.js`) that serves every entry: CLI, `daemon`,
`mcp`, `__finish-child`, `__flac`, `__selftest`.

Channel choices (answer to "files or better?"): extension → daemon is loopback HTTP from the extension service worker
(binary PCM, HMAC-proven bearer, immediate ack; proven live, LNA-exempt for extensions; WebSocket is LNA-gated,
native messaging breaks on snap/flatpak). Daemon → DB is a direct SQLite write via an outbox; the old inbox-of-JSON-
files hop is removed.

## 2. Runtime layout on a user's machine

The data root is pinned once at install (`install.json`) and derived by `boot.js` from its own location; background
processes never read `XDG_*`/`MEET_ASSISTANT_HOME` from their environment.

| Path | What |
|---|---|
| `~/.config/meet-assistant/config.json` (0600, dir 0700) | settings + keys (location pinned at install; `$XDG_CONFIG_HOME` honoured at install time only) |
| `~/.config/meet-assistant/secret` (0600) | extension↔daemon secret. Created ONLY by install/repair, never by the daemon |
| `<data>` = `~/.local/share/meet-assistant` (0700) | data root |
| `<data>/calls.db` | SQLite (WAL) |
| `<data>/recordings/<page>[~n]/` | REC call dirs |
| `<data>/boot.js` | stable launcher (plain JS, tiny, rarely changes; written by install/repair) |
| `<data>/runtime/bun` | symlink → pinned Bun (private `runtime/bun-<ver>/bin/bun`, or `MEET_ASSISTANT_BUN` for dev/nix, not realpath'd) |
| `<data>/versions/<version>/` | extracted `dist/` of a release (bundle, prompts, extension template, release.json) |
| `<data>/current` | symlink → `versions/<version>` (flipped with symlink+rename) |
| `<data>/repo.git` | bare mirror of the release repository (updates fetch tags here; no working tree) |
| `<data>/state/` | `activation.json`, `update.json`, `llm-status.json`, `stt-status.json`, `extension.json`, `llm-work/` |
| `<data>/backups/` | `VACUUM INTO` snapshots before schema migrations (keep 2) |
| `<data>/logs/` | `daemon.log` (rotating, shared by parent and children), `service.out` (launchd/systemd raw) |
| `<data>/locks/` | mkdir locks (MA `lock.ts`) |
| `<data>/install.json` | pinned paths, version, port, extension_dir, service kind, previous version |
| extension dir | default `<data>/extension`; on Linux with a snap/flatpak Chromium default `~/meet-assistant-extension`; configurable `extension_dir` (absolute) |
| `~/.local/bin/meet-assistant` | shim: `exec "<data>/runtime/bun" "<data>/boot.js" "$@"` |
| unit | macOS `~/Library/LaunchAgents/com.github.vadimstroganov.meet-assistant.plist` → `[<data>/runtime/bun, <data>/boot.js, daemon]`, RunAtLoad, KeepAlive=true, ThrottleInterval=10; Linux `~/.config/systemd/user/meet-assistant.service`: ExecStart same, Restart=always, RestartSec=5, StartLimitIntervalSec=0, KillMode=mixed, WantedBy=default.target |

Units and shim are version-independent → updates never rewrite them. Only install/repair (from a terminal) write them.

Default port **27190** (below Linux's ephemeral range), chosen once at install and persisted; an explicit port never
auto-moves. A port holder that answers our HMAC hello is ours (repair/re-run).

## 3. Releases and updates

**Release artifact = `dist/` committed in the tagged commit** (built by `bun run release <version>`; CI rebuilds and
fails if it differs from the committed one, allowing for non-determinism only if proven): `dist/meet-assistant.js`
(Bun.build target bun, all deps bundled incl. `libflacjs`, MCP SDK, zod), `dist/prompts/*`, `dist/extension/`
(template: worker/main/isolated contain placeholders for token, link secret, origin, build id; manifest has
`__SERVICE_ORIGIN__`), `dist/release.json` `{version, schemaVersion, indexScheme, bun}`. User machines never run
`bun install` or a build.

Tags: annotated `vX.Y.Z`, never moved; fetch with `--force`. The updater accepts only tags
reachable from `origin/master`, older than `auto_update_delay_hours` (default 12) by tagger date, and not in
`state/update.json.blocked`. Releases whose `release.json.indexScheme` differs from the installed one (paid full
re-embed) are NOT auto-applied: status says "update X needs `meet-assistant update`".

`POST /v2/update/install` (the extension's Update button) starts a background check and install: 202 with
`{state:"started", step, version?}`, or the current step if an install is already under way. It skips the release
delay and works with `auto_update` off; blocked versions remain excluded, and it selects the newest release without
an index change (if only index-changing releases are newer, it asks to run `meet-assistant update`). A checkout or an
install without a service answers 200 with `{state:"refused", error}`; `update.selfUpdate` is true only for a release
with a service. The check waits for the running activation to confirm; preparation and activation also wait for idle.

`meet-assistant update [--check] [--now]`, the button and the daemon's 6-hourly timer share one code path:
1. Background git hardening: `GIT_TERMINAL_PROMPT=0`, `GIT_ASKPASS=` (empty), `SSH_ASKPASS_REQUIRE=never`,
   `GCM_INTERACTIVE=never`, ssh `-o BatchMode=yes -o ConnectTimeout=15` appended to the user's `core.sshCommand`
   (never replacing it); optional `update_token` (an access token that can read the repository, or a deploy token as `username:token`) used over HTTPS via
   `http.extraHeader`; 90 s timeout; `git ls-remote --tags --refs` first, fetch only when a newer tag exists.
   Network/DNS failures = "offline", surfaced only after 3 days without a successful check.
2. Extract `git -C repo.git archive <tag> dist` into `versions/<v>.partial`, validate `release.json`, install the
   pinned Bun if it differs (download zip + SHASUMS256 verify, target detection incl. Rosetta/baseline/musl), then
   `runtime-bun versions/<v>.partial/meet-assistant.js __selftest --db <VACUUM INTO copy of calls.db> --data <data>`
   (loads, migrates the COPY, checks prompts/extension template/manifest). Rename `.partial` → final.
3. Activation happens only in the daemon (CLI `update` asks the daemon via `POST /v2/update/activate`; `--now`
   overrides the idle wait): wait for idle (no dir without done.json that stored a non-ignored batch in the last 2 min,
   no `call.joined` without `endedAt` in a dir without done.json that the finisher has not taken up yet (no
   attempts.json), heard from in the last 3 h (the cap keeps a stale dir from blocking forever), finisher/outbox/AI
   worker idle; waiting capped at 24 h then retried next tick). The recorder's view of what it records is also
   `/v2/status.recording`, which `status` and the installer use; they read file times only when the daemon is down.
   Snapshot DB if schemaVersion grows (only if free space > DB size + 5 GB), write
   `state/activation.json {from, to, startedAt, attempts:0}`, flip `current`, exit 0 → service manager restarts.
4. `boot.js` for `daemon`: if activation is pending and unconfirmed → `attempts++`; if attempts > 3 or > 3 min since
   startedAt → flip `current` back to `from`, add `to` to blocked, record `update.json.lastRevert` (never the check's
   state or error: a revert is not a failed check), log, continue with `from`.
5. The NEW daemon at startup runs `reconcileInstall()` (idempotent; same code as `install --repair` minus unit
   bootstrap): fill the extension template into `extension_dir` (each file temp+rename, `build.json` last), refresh
   shim content if needed, then confirms `state/activation.json.confirmedAt` after migrate + HTTP bind + recorder start.
   If the unit file content must change, it writes it and logs "restart required" (never bootout from inside).
6. `/v2/build` returns the build id of the RUNNING daemon's own version (pinned at start), never the file in the dir,
   so the extension reloads only after the new daemon is up. Build id = `<version>-<sha256(secret|port)[:8]>`. (A
   daemon run from a checkout has no release: it reads the dev build's `build.json` once at start.)
7. `meet-assistant rollback` lives in `boot.js` too (works when `current` is broken): without `--to` it goes back only
   to an older, unblocked version, or to the `from` of the confirmed update that brought `current` (it ran right
   before); `--to` picks any installed one and unblocks it; the version left is blocked and noted as
   `update.json.lastRollback`; restart. Only the confirm (store `ok` and the port bound) writes install.json's version;
   a revert records `lastRevert`. Status and doctor show both ("X did not start and was reverted to Y", "rolled back
   from X to Y by you", never as a failed check) until a version at least as new as the one left confirms. A version
   that runs is never blocked: the confirm (and a daemon start outside an activation) takes the running version and
   the one its confirmed update came from off the list, so a version taken again with `--allow-blocked` stays a
   rollback target.
   Migrations are additive (expand/contract: never drop/rename in the same release that stops using), so older code
   runs on a newer schema; rollback never restores snapshots automatically.
8. Old versions pruned after confirmation (keep current + previous).

## 4. Install (`./install.sh` → `meet-assistant install`)

`install.sh` (bash 3.2 compatible): refuse root; Darwin/Linux, arm64/x64; require git + curl (+ unzip on Linux, with
the exact package command if missing); resolve the data root; ensure the private pinned Bun (or `MEET_ASSISTANT_BUN`);
`git -C "$REPO" fetch --force --tags origin` (in the user's TTY, with their credentials; offline tolerated); target =
highest `vX.Y.Z` tag in the clone that `state/update.json.blocked` does not list (hard error if none, unless
`--channel main`, which builds `dist/` from source with `bun install --frozen-lockfile && bun run release --no-commit`
— dev only). When the newest tag is blocked (rolled back from, or it did not start) and the installed version is at
least as new as the newest unblocked tag, the installed version is kept and repaired; either way the script says
which version is blocked and that `--allow-blocked` takes it (then the newest tag, which the installer unblocks).
Extract that tag's `dist/` into `versions/<v>`; then `exec runtime/bun versions/<v>/meet-assistant.js install
--source "$REPO" …flags`. `meet-assistant install` itself refuses to switch to a blocked version without
`--allow-blocked`, and without a service it refuses to switch versions while a `meet-assistant daemon` answers the
hello proof (nothing would restart it: stop it first).

`meet-assistant install` (TS, idempotent; re-run = repair + offer update; keeps previous answers; never regenerates
secret/port/extension_dir):
1. Preflight: Linux `systemctl --user` reachable (else explain; `--no-service` possible); macOS refuses data dirs under
   Documents/Desktop/iCloud.
2. `repo.git`: `git clone --bare <source clone> <data>/repo.git`, set `origin` to the source clone's origin URL.
3. Config wizard (TTY; every answer also a flag/env for non-interactive use):
   - DeepInfra key (required): verified with a 0.5 s silent transcription (401 = bad key, 402 = no balance).
   - AI: detect `claude` (`claude auth status` → email/plan) and `codex` (`codex login status`) using the captured
     login-shell environment; choose claude/codex/none; model defaults from plan (max → opus/medium,
     pro/unknown → sonnet/medium; codex → CLI default, effort medium); paid-only aliases rejected unless
     `allow_paid_models`.
   - Voyage key (optional; Enter or `--no-voyage` = skip → lexical search only, saved as `embed_provider none`):
     verified with one tiny embed (429 → hint about adding a payment method).
   - Default call language (ru/en) and summary language (ru/en; default ru).
   - Captured environment allowlist from a login shell (`$SHELL -lic` with sentinels): PATH, CLAUDE_CONFIG_DIR,
     CODEX_HOME, HTTP(S)_PROXY, NO_PROXY, NODE_EXTRA_CA_CERTS, SSL_CERT_FILE → config `ai_env`; absolute
     `claude_path`/`codex_path`.
4. Secret (create if absent, or `--secret-file <path>` to adopt an existing one), port, extension_dir.
5. `boot.js`, `runtime/bun` symlink, `current` → version, shim, DB create/migrate, fill extension.
6. Unit write + load (launchd bootstrap with EIO retry; systemd daemon-reload + enable --now); wait for `/v2/hello`.
7. MCP: `claude mcp add --scope user meet-assistant -- <shim> mcp` / `codex mcp add meet-assistant -- <shim> mcp`
   (replace only an entry not already pointing to the shim; `--no-mcp` opt-out); remind to restart Claude/Codex.
8. Chrome: print the extension path, copy it to the clipboard (pbcopy / wl-copy / xclip / xsel), explain Developer
   mode → Load unpacked → Cmd+Shift+G (macOS) / Ctrl+L (Linux) → paste; note "use the Chrome profile you use for Meet";
   wait up to 10 min (Enter to skip) until the daemon reports the extension (`x-ma-build`), heard from since the wait
   began (give or take the worker's 30 s beat: a service a repair kept still remembers an extension since removed)
   → "Extension connected".
   `--skip-chrome` for migrations/automation.
9. Update auth check via the daemon (`POST /v2/update/check`), result shown; PATH: offer (y/N) to append the export
   line to the user's shell rc; messages use the absolute shim path until PATH works.
10. Summary + `meet-assistant status`. Tell the user the clone can be deleted.

`meet-assistant uninstall [--purge]`: stop/remove unit, MCP entries (ask), shim, versions, current, runtime,
boot.js; remove extension_dir only if it carries our marker file; print the Chrome removal step first; keep
config/DB/recordings unless `--purge --yes` (warn if audio without transcript exists).

## 5. Configuration (flat keys, env → file → default; `meet-assistant config get|set|path|edit`)

Kept: `db_path`, `output_language` (default ru), `summary_prompt_path`, `llm_provider` (`auto|claude|codex|openai|none`,
default auto), `claude_path`, `claude_model`, `claude_effort`, `llm_base_url`, `llm_api_key`, `llm_model`,
`llm_timeout_ms` (default adaptive), `embed_provider` (voyage|openai|none), `embed_base_url`, `embed_model`,
`embed_dim`, `voyage_api_key`, `embed_api_key`.
New: `stt_provider` (deepinfra|openai), `deepinfra_api_key`, `stt_api_key`, `stt_base_url`, `stt_model`
(`openai/whisper-large-v3`), `language` (default call language, ru), `self_name`, `port` (27190), `extension_dir`,
`extension_key` (bool, default true: include the fixed manifest key from `extension/manifest-key.json`, which ships
beside the keyless template; false keeps a path-derived id, for an extension that was loaded without a key), `codex_path`,
`codex_model`, `codex_effort` (medium), `codex_home` (optional isolated CODEX_HOME), `claude_config_dir`, `ai_env`
(object), `allow_paid_models` (false), `ai_max_summaries_per_hour` (6), `auto_update` (true),
`auto_update_delay_hours` (12), `update_token`, `audio_retention_days` (3), `embed_max_batch` (128).
Removed: `transcript_provider`, `files_dir`, `fireflies_api_key`, `webhook_*`, `promise_*`. Unknown keys → doctor
warning, never fatal. Keys are documented as live / restart / needs-extension-reload. `language` and `output_language`
take the extension's LANGUAGES (`ru`, `en`; a region suffix is dropped); anything else → warning, default `ru`.

## 6. Database (schema v9; additive only)

`ALTER TABLE calls ADD COLUMN` (append order): `source TEXT` (backfill 'fireflies' for existing), `language TEXT`,
`meeting_code TEXT` (backfill from meeting_link), `hidden INTEGER NOT NULL DEFAULT 0`, `hidden_reason TEXT`,
`duplicate_of TEXT`, `transcript_hash TEXT`, `summary_hash TEXT` (backfill = transcript_hash where summarized),
`summary_attempts INTEGER NOT NULL DEFAULT 0`, `summary_next_at TEXT`, `summary_error_kind TEXT`, `summary_usage TEXT`
(JSON), `gaps TEXT` (JSON). Index `idx_calls_hidden (hidden, meeting_date DESC)`.
- Keep `promises_*` and `fireflies_created_at` columns inert (old code keeps working; no drops).
- `calls_fts`: same table shape and trigger names; replace trigger bodies (index title, overview, short_summary,
  action_items and the VALUES of decisions/open_questions/keywords instead of raw JSON) + one rebuild, in one
  transaction. Optional; only if cheap and safe.
- `migrate()` runs inside `BEGIN IMMEDIATE`, idempotent; any opener (daemon, CLI, MCP, selftest) may migrate; code
  never fails on a newer `user_version` (warn only). Schema checks (import-db, doctor) compare columns by name and
  ignore unknown extra columns.
- `upsertTranscript` never touches `hidden*`, `duplicate_of`, summary columns; computes `transcript_hash` over
  (speaker, text, start) of turns.
- Hidden calls: excluded by default from every list/search/aggregate query and MCP tool (list_calls, search_calls,
  list_topics, list_speakers, list_owners, get_action_items, list_decisions, find_related_calls, get_stats, vectors'
  eligible set) and from summarize/index pending; `get_call`/`get_transcript`/`search_within_call` on a hidden id
  still work and report `hidden`, `hidden_reason`, `duplicate_of`. CLI: `hide <id> [--reason]`, `unhide <id>`,
  `list --all`. A test enumerates every MCP tool against a hidden fixture.
- Unidentified voices: the pipeline labels a remote voice nobody could name `Speaker N` (one label per audio stream,
  numbered per call) and stores it as the turn's `speaker_name`, so the transcript reads; it names nobody.
  `isPlaceholderSpeaker` (`src/core/speakers.ts`, `^Speaker \d+$`) is the one test every reader shares, applied at read
  time (no migration; old rows behave the same): list_speakers leaves placeholders out and `participants` never has
  them; a speaker or owner filter on one matches nothing (MCP `{error: unidentified_speaker}`, CLI error); a placeholder
  owner is `unassigned` (validateSummary maps it; list_owners, get_action_items, get_call and the meetings page map
  notes made before). The notes prompt lists them apart as UNIDENTIFIED VOICES.
- The presentation: the user's shared tab or screen audio is stored under the label `Presentation`
  (`PRESENTATION_SPEAKER`, `isPresentationSpeaker` in `src/core/speakers.ts`, which the pipeline uses too). It names
  nobody, but it is the same thing in every call: it is never in `participants`, list_speakers leaves it out, it owns
  no task (validateSummary and every owner reader map it to `unassigned`), and the notes prompt describes it apart as
  PRESENTATION; a speaker filter on it finds what was presented.
- Chat (schema v10): a message typed into the call's chat is a turn like any other, with `kind` (`chat`, `chat_private`;
  `NULL` for speech) in `sentences`. `src/core/chat.ts` names the kind and writes the one line every reader shows
  ("Name (chat): text", a multi-line message on that one line with its lines joined by " / ", so no next line reads as
  another speaker's turn); `groupIntoTurns` and `speakerBlocks` never merge a message with its neighbours; a chat author
  is a participant and a speaker.

Recorder call ids in the DB: `meet:<page>` for part 1, `meet:<page>-part<N>` for later parts (N from part.json; a
missing part.json is inferred from siblings). `meeting_link`, `meeting_code`, `language`, `gaps` stored; `duration` in
minutes (same unit as legacy rows).

## 7. Daemon details

Startup order: logger → config (parse error → defaults + status error) → instance lock `<data>/locks/daemon.lock`
(one daemon per data root: a second one stands by, records nothing, notes `standby` in `state/daemon.json`, takes
over when the holder stops) → secret (missing → recorder refuses bearer routes and status says "run meet-assistant
install --repair") → HTTP bind (retry with backoff; name the port owner in status; never exit) → recorder core →
store init (open DB, migrate; failure → retry with backoff, status shows it; recorder keeps running) → outbox → AI
worker → indexer → updater (reconcileInstall, activation confirm, timer). Log: `logs/daemon.log` (5 MB × 3), echoed to
stdout unless stdout is a file; the pipeline child sends its lines over IPC.
Global `uncaughtException`/`unhandledRejection` handlers log and keep the recorder alive. SIGTERM: stop timers, kill AI
child process groups (TERM, KILL after 5 s), close DB, exit.

HTTP (compat ids kept for installed extensions: `/v2/*`, `gmc2:` salt, `gmc2-hello`, `x-gmc-meta`, link-secret
derivation, message shapes — frozen in `src/recorder/wire-contract.ts` with a test). Host header must be
`127.0.0.1:<port>`/`localhost:<port>`. New worker sends `x-ma-build`; daemon keeps extension {build, origin, lastSeen}
in memory (flushed to `state/extension.json` at most once a minute) and warns when >1 extension origin sends audio.
Only bearer-authenticated requests count as connected/current; a build heard only on `/v2/hello` is reported as
`extension.unverified` (any local process can send that header).
Routes: REC's routes unchanged, plus: `/v2/status` extended (version, language default, ai {provider, identity, state,
message, retryAt}, stt {provider, key: ok|missing|rejected}, update {current, available, state, error, installing?}, extension
{build, current, lastSeen}, store {state, error}, backlog), `/v2/calls/:id` detail adds `dbId`, `notesState`
(`ready|pending|updating|off|failed`), `notes {overview, short_summary, action_items[], decisions[], open_questions[],
keywords[]}`; `/v2/calls/:id/markdown` includes notes; `DELETE /v2/calls/:id` removes a meeting and its copies;
`POST /v2/update/check`, `POST /v2/update/install`, `POST /v2/update/activate`,
`POST /v2/ai/resume`, `POST /v2/stt/retry`, `POST /v2/store/retry`, `POST /v2/config/reload` (`meet-assistant retry`
posts the three retry routes); `/v2/status` also has `search {provider, state, message, retryAt}`, `store.pending`
/ `store.failed` and `recording` (the pages the recorder itself counts as recorded, the idle gate's list). The meetings
list stays directory-based (REC's `/v2/calls`), but consults the database best effort (by `db.json`'s id): a hidden
call is left out of the list and its detail carries `hidden {reason, duplicateOf}`; a database that cannot answer
hides nothing. A DB-backed list of imported history and `/v2/search` are deferred to v1.1.

`update.installing` reports progress for both the button and automatic installs: `{step, version?, reason?, error?}`.
The steps are `checking`, `preparing`, `waiting` (for confirmation or idle, with the reason), `activating`, and `failed` (the error).
An install failure stays in memory until another install request, a successful check finding nothing newer, or a
confirmed version. With no work or failure to report, `installing` is absent; the other update fields keep describing
the last check.

Recorder changes (from REC):
- Deletion refuses a mismatching optional `startedAt` with 412, and returns 409 while the call or a copy is processing,
  recording without a leave, or a base page is still joined and heard from within 2 minutes (finished parts included).
  With no yield between steps, rename their directories outside CALL_ID to `.deleted-*`, then delete their database rows and all derived rows in
  one transaction (restore the names on failure), then remove the directories in the background; startup clears
  leftovers. An in-memory tombstone acknowledges old batches and events without recreating the deleted base page;
  voice, a join or captions at or after deletion can start a new call in the same tab; silence alone creates nothing.
- `record()` stays synchronous and DB-free: debug.json, transcript.json/.md, done.json — all written atomically
  (tmp+fsync+rename). The inbox publish is removed.
- Outbox: every CALL_ID dir (incl. `~n`) whose `done.json.status == published` and `sha256(transcript.json) !=
  db.json.hash` (or whose late stretches, below, differ from `db.json.late`) is ingested; after commit write
  `db.json {id, hash, late?, at}`; transient DB errors back off 15 s→1 h; permanent errors → `db.json {error}` +
  status. Legacy dirs without the new marker are never auto-ingested unless `db.json` is explicitly written
  `{pending:true}`.
- One `setTitle(dir, title)` used by the API route, late `call.title` events and record(); rewrites transcript files
  atomically (which re-triggers the outbox) and updates the DB title.
- `due()` closes a call with no leave after 10 min without voice or captions (`SILENT_MS`), and only after 30 min
  (`IN_CALL_SILENT_MS`) while the tab still says it is in the call and its page still sends audio: a `dom.health`
  with `leave: true` (names-watch.ts sends one a minute in a call, the relay forwards it whole) or a join, made in the
  last 2.5 min and not followed by a leave or a pause, and a batch (silence included) in the last 10 min
  (`PAGE_GAP_MS`: callEnd reads a longer hole as the laptop asleep, and what only the user said after it would be
  dropped). Both are rebuilt from the files after a restart and moved on by a laptop's sleep like the silence. A
  leave's 30 s grace is waited out however long the silence before it, so a Leave clicked by accident during a break
  and taken back by a Rejoin (or a pause and a resume) within it keeps one call. A break in a workshop stays one call,
  and one that a silence or a leave during it closes still ends a minute after its last words: callEnd ends a call at
  its leave or pause only when that came within `PAGE_GAP_MS` of its last sign. A join to another meeting in the same
  tab (`parts.ts meetingChange`) ends the call before it as a leave does: `due()` waits out the same grace, and never
  holds it for that meeting's reports; callEnd ends it at that join, or a minute after its last sign when the join came
  more than `PAGE_GAP_MS` after it.
- `due()` also requires no batch received for the page in the last 30 s (tab backlog after an outage), for at most
  15 min, or 60 min once the leave is known (then only the call's own audio from before it counts, a finite amount).
  The call's own audio from before a standing leave that arrives while it is finished makes it finish again; a voiced
  batch that arrives after the finish, from before the part's end, is acknowledged, not stored, and noted in the
  part's `late-audio.jsonl` (once per batch; not for its lobby, nor for a stream whose voice the transcript read from
  another one: debug.json `coveredStreams`, a duplicate or the kind of remote stream not chosen), whose stretches the
  call's detail carries (`lateAudio`) and the meetings page shows in the transcript where they belong; the markdown
  export lists them, and the outbox adds them to the call's gaps (reason `arrived_late`), which get_call returns and
  get_transcript names in its first line with the stretches that could not be transcribed. The tab re-offers what
  the relay let go a few at a time, each ack letting the next go, at most 100 in any second (each costs Meet's own
  thread a copy and an encoding).
- The user's shared tab or screen audio: the page realm marks the audio tracks `getDisplayMedia` returns (and their
  clones), so a sender carrying one, and a WebAudio source node Meet feeds one into, is read as a stream of its own,
  never as the microphone (the service keeps one of two copies). A track Meet makes of it in WebAudio and sends is not
  marked and is read as the user's, as before; the node's copy is what lets the service drop it from the user's words.
  It travels as kind `source` with `share: true` on every batch (a new kind would be a 400 on an older daemon, which
  takes it for someone else's audio instead). The pipeline transcribes it as a channel of its own under the label
  `Presentation` (a speaker, never a participant or an owner). Echo is judged per segment against the other channel's
  segments over the same span (`dropSpanEcho`), never against merged turns: what the remote channels say is dropped
  from it (a screen's system audio carrying the call), and what it says from the user's words (the microphone hearing
  it, or Meet's WebAudio track of it). The relay's health counts it as neither side's voice, except that a caption
  from a device nobody named right after it is taken for the user's own presentation. An older extension sends it as
  a second `self` stream, summed with the microphone.
- A call no stream carried audio in (no batch with bytes between its join and its end, a part cut before a sleep or at
  another meeting's join judged by its own stretch, the user's shared audio aside: Meet's companion mode, a phone for
  audio) is Meet's captions only: it ends at its leave or pause, or at another meeting's join (not when that comes
  more than 10 min after its last caption, the laptop woken the next day), else a minute after its last caption; a
  hole in it is 10 min with no batch, caption or join (it may have no stream at all), so a meeting whose tab was
  rejoined days after the lid closed on it is a part of its own, ending a minute after its last caption (unless that
  takes in audio after it, a phone swapped for the laptop's audio: then its streams' hole ends it). Nothing of the
  people is laid out or sent to STT, and it is published from the caption-only turns of every device, a word on its
  own included (the user's own under the user's name, one nobody could name as "Speaker N"), or `empty` without them;
  the user's shared audio (a companion tab presenting a video) is still transcribed as `Presentation`, and never hides
  a caption said while it played. debug.json says `noAudio`; the finish prunes what else the directory holds (the
  lobby's preview) as unused, and retention does not keep an empty one for its lobby's voice.
- Chat (measured 2026-10-15): the page realm reads other people's messages off Meet's `collections` channel (frames that
  are gzip as a whole) and the user's own off `meet_messages` (the server's answer to the send) into `meet.chat` events
  (message id, sender's display name, text, private flag; the user's own as `self`), the relay reads the chat panel into
  `chat` events as a fallback, and `chat.ts` turns them into one turn per message on the stream `chat` (`via: chat` /
  `chat_private`), timed at the event's arrival on the page's clock, named as the captions are, the panel's line used
  only where the channel did not deliver the message: a tier-1 panel line whose key is the channel message's id is that
  message, panel lines with the same key are one, and otherwise (only after every id has taken its message) the same
  sender and text within 30 s, at any time for a baseline line (one already on screen when the relay started, which
  carries no timing of its own). The user's own message is drawn first under a temporary key (a plain number) and
  re-rendered under the server's id when the answer comes (700 ms measured): a line under no message id with a line
  under an id of the same sender and text within 30 s is that first render, not a message. The next part of the same meeting starts with a `chat.seen` event: the ids of its chat
  so far, never the text, which stays in the part it was written in (parts.ts `continuation`, chat.ts `chatIds`). A
  message Meet delivers again (a pinned message after a rejoin, a panel line read after a cut), by either source, is
  that earlier part's, never a turn twice. Only messages inside the part's stretch are published; chat never holds a
  call open, and a message for a finished call lands in `late-events.jsonl` untranscribed. A call where nobody could
  speak but people wrote is published from the messages inside its recorded stretch; the stretch is still set by join,
  leave, voice and captions, never by the chat. `debug.chat` counts what was read.
- Overlap dedupe at ingest: a recorder call with the same meeting_code overlapping in time with an existing visible
  recorder call (two tabs) → the one with fewer turns is hidden `duplicate`; one published from captions alone
  (debug.json `noAudio`: a second tab in companion mode) is hidden behind one with audio that covers most of it,
  whatever their turns (a shorter one with audio is compared by turns, so it never hides the rest of the meeting).
- Retention requires a parseable transcript.json (and matching db.json when a DB is configured) before deleting audio;
  deleteAudio also removes `.work/`. `not_joined` dirs are GC'd after 24 h only if never voiced, no keep-audio, no
  captions from others, page not seen in memory.
- STT: provider interface with capabilities `{maxRequestSeconds, maxUploadBytes, wordTimestamps}`; cache key includes
  provider|model|base_url (legacy DeepInfra keys still read); key read per request; account errors → `stt.key=rejected`
  and the call waits for the key at once (the longest retry delay, never the 1/5/30 min schedule of outages: each of
  those would upload the whole call again), probe every 30 min with a 0.5 s silent transcription, key change or `stt
  retry` clears nextAt of refused calls. A refusal that returns for a key (or provider) changed since its attempt
  started marks nothing: the call runs again with the new one, the attempt not counted.
- FLAC via `libflacjs` (libFLAC 1.3.4 compiled to JS, asm.js variant `libflacjs/dist/libflac.js`, bundles fine, 10 min
  encode 0.28 s / decode 0.1 s, exact; decodes afconvert files). In-process in the finish child (upload, decode);
  compression's FileCodec spawns `runtime-bun <bundle> __flac encode|decode <in> <out>` exactly like afconvert was
  spawned (keeps compress.ts's no-await commit invariant). No temp files in os.tmpdir().

AI worker:
- Summarizer seam stays `run(input) → {ok, summary, model, usage} | {ok:false, kind, message, retryAt?, scope}`.
- claude argv: `<claude_path> -p --output-format json --model <m> [--fallback-model sonnet] --effort <e> --safe-mode
  --no-session-persistence --system-prompt-file <prompts/llm-system.md> --tools "" --strict-mcp-config --mcp-config
  '{"mcpServers":{}}' --disable-slash-commands --json-schema <json>`; stdin prompt; cwd `state/llm-work`; env =
  buildChildEnv(ai_env, CLAUDE_CONFIG_DIR) minus ANTHROPIC_API_KEY/ANTHROPIC_AUTH_TOKEN, plus
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1. Feature detection cached per (path, --version); missing isolation flags →
  provider status "update Claude Code", never silently degrade. Pre-check `claude auth status` before each call.
- codex argv: `<codex_path> exec --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check --sandbox
  read-only --color never --json --output-schema <tmp>/schema.json -o <tmp>/last.json [-m <m>] -c
  model_reasoning_effort="<e>" -c model_instructions_file="<prompts/llm-system.md>" -c web_search="disabled" -c
  skills.include_instructions=false -c include_environment_context=false -c include_permissions_instructions=false -c
  include_apps_instructions=false -c include_collaboration_mode_instructions=false -c project_doc_max_bytes=0 -`
  (+ `CODEX_HOME=codex_home` when configured). Pre-check `codex login status`. Only `turn.failed`/non-zero exit is
  fatal; non-message items logged and make the result `output_invalid`.
- Prompt: MEETING DATE with weekday and local time zone; language line repeated after the transcript; gaps noted.
- Local validation: schema decode + semantic checks (summary script matches output_language for ru/en; owners are
  participants or `unassigned`, a `Speaker N` placeholder or `Presentation` is never an owner; due is ISO date or null). Language failure → one retry with stronger instruction.
- Classification: structured fields first (claude `api_error_status`/`subtype`, codex error code, HTTP status), regexes
  only on error text (`mid-response`, `connection (lost|closed)`, timezone-aware `resets …`).
  Scope: per-call = output_invalid, structured-output retries exhausted, prompt_too_long, timeout (adaptive: 180 s +
  4 s per 1k chars, cap 30 min; after 2 timeouts retry once at effort low); provider-level = everything else
  (auth, quota, plan_unsupported, rate_limited, overloaded, cli_error, schema_rejected, model_unavailable,
  not_installed, unknown). Per-call backoff 1 h/6 h/24 h, 3 attempts then failed (UI/CLI retry resets). Provider
  breaker: auth → paused, tiny probe every 30 min, `ai resume`; quota → until parsed reset or 1 h; transient/unknown →
  5 min/15 min/1 h/3 h. Config or CLI-version change resets the breaker. `POST /v2/ai/resume` (`meet-assistant retry`,
  the pages' "Check now" after a paused AI note) resets the breaker and runs the provider's check (no model call) before
  it answers, up to 4 s: a login still missing is in its answer instead of reading as fixed until the next pass.
- Pending = not hidden, has sentences, (summary_hash IS NOT transcript_hash) and (summary_next_at IS NULL OR <= now);
  newest first; `ai_max_summaries_per_hour`; backlog older than 7 days needs `summarize --backlog`; transcripts under
  ~60 words get a local stub summary without an LLM call. Save with `UPDATE … WHERE transcript_hash IS <read hash>`.
- Record `summary_model` and `summary_usage` (tokens, duration).
- One summarizer/indexer at a time across the daemon and the CLI: `<data>/locks/ai.lock` (kind `ai`), whose holder
  touches a heartbeat per call. Unrecognised exits are `unknown` (transient, provider-level); the CLI stops after two
  call-level failures in a row. A changed `transcript_hash` resets the call's attempts, backoff and error.
- Model allowlist (reject best/fable/*[1m]/opusplan unless allow_paid_models).

Indexer: per-call commit; embed breaker (key rejected → until key changes; 429/5xx → 5 min…1 h, honour Retry-After);
never wipe before a successful probe embed with the new identity (a fresh index probes too); probation: a 400 before
the current identity has indexed any call stops the run (`bad_request`, naming embed_model/dim/batch), only later does
a 400 skip one call (`indexed_hash = skipped:<config>`, pending again when the config changes); voyage identity stays
`voyage` (host added only for openai-compatible); `query_cache` keyed by full identity; query path: 1 attempt, 5 s
timeout, then lexical + degraded; no embedder → clean no-op (never an error). `degraded` means semantic search was
expected and failed: with `embed_provider none` search is lexical by choice, not degraded (a note says so).

### Rejoins in the meetings view

The daemon groups visible joined recordings in chronological order before applying the list limit. Adjacent
recordings of the same nonempty Meet code can group if they do not overlap. The next join must be within
`merge_gap_minutes` of the last nonempty recording's end, inclusive. The setting is a live nonnegative integer,
defaulting to 20 minutes; 0 disables automatic grouping. Empty visits keep their place. An initial empty visit
anchors the window until the first nonempty recording. Earlier empty parts appear only inside a meeting or
when a saved boundary makes them visible. When database visibility is unknown, recordings with archive IDs
stay separate. Hidden recordings are excluded from groups and retain their individual detail.

The first recording supplies the meeting ID, title, code, language and start. Optional `parts` contains the
ordered recorder directory IDs for navigation. Duration and turns are sums, participants are combined, and
status follows the least finished member. A member URL opens the whole meeting. When the join is missing,
the recording starts at the pipeline's established start. Turns and transcript gaps use each published
transcript's clock. Optional `breaks` lists `{at, gap}` in seconds at each rejoin. Markdown marks those breaks,
including empty rejoins. Local placeholder speaker numbers are distinct across recordings. Late audio and
failed recordings remain visible as missing stretches in the combined detail.

The daemon advertises `meetingGuards: 1` and `mergeGapMinutes` in status. Add `groups=1` to calls list, detail
or Markdown reads for the grouped view. Without this opt-in the read is per recording. A supported list or
detail returns `guard {count, digest}`, a count and SHA-256 of its ordered recording identities, when all
members can be identified. Ingest writes a random UUID in `recording-id.json` before publishing a new directory.
That file follows the recording through a rejoin rename. For an older recording, the daemon hashes its first
event and first join, when present, or its original transcript ID, date and turns when there are no events.
Reading the archive leaves its files untouched.

Existing `group-boundary.json` files are read using predecessor and linked recording identities. A matching
split takes precedence over a previously linked edge; a saved merge also applies when automatic grouping is
disabled. Older directory-based keys do not establish an identity match. `mergePrevious` and
`mergePreviousGuard` describe the preceding meeting when the two meetings are adjacent and can be combined.
The archive, search, CLI and MCP continue to return individual recordings and their isolated notes.

Mutations use dedicated `/v2/guarded/` routes. Guarded DELETE sends `count` and `digest` in the query;
guarded POST sends `guard` in JSON. A changed membership or missing target returns HTTP 412, requiring a
fresh membership read and confirmation. Legacy mutations on grouped recordings return HTTP 409 with
`meeting_guard_required`. Legacy per-recording mutations continue to work for standalone recordings.

Guarded `POST /v2/guarded/group` accepts `{id, action, previousId, guard, previousGuard?}`. A split confirms
the containing meeting. A merge confirms both meetings and keeps their existing members together, including
when automatic grouping is disabled. `group-boundary.json` stores the predecessor identity and the linked
recording identities. A matching split takes precedence over a previously linked edge. Manual boundaries
saved with older directory-based keys require a fresh confirmation.

A group rename updates its first recording, the source of the meeting's title. A published rename leaves
`rename-pending.json {title}` until both transcript files are updated. Startup completes any such rename
before accepting ingest or running the database outbox.

Delete preflights every member and resolves ownership of its archive row and duplicates before moving
anything. A guarded delete that removes nothing returns HTTP 412. The operation directory holds the moved
recordings and `delete.json` version 3. Its `members` record names and recording identities; its optional
`database` records the archive identity and each row's identity. The recording identity survives an interrupted
delete and rollback. Startup and live recovery roll back `.deleting-<nonce>`, reserving the original names
until rollback succeeds. A failed database delete marks the stage for rollback before restoring directories.
Replay of `.delete-commit-<nonce>` verifies the archive, rows and staged directories. A mismatch or a legacy
commit without recording identities preserves the staged files, reports `deletionProblems` in status and a
warning in doctor, and leaves unrelated outbox work available. Completed `.deleted-<nonce>` directories
are removed.

The first recording directory holds `group-notes-<digest>.json` for each membership that has requested
or generated notes. It records `membership`, `hash`, `revision` (empty here), state, notes and retry data.
A save checks the current membership, transcript hash and reserved revision. A live recording finish can authorize
automatic whole-meeting notes for that exact input, within the seven-day backlog. Viewing history,
restarting, changing the merge gap and moving file timestamps cannot authorize a run. Skipped recordings
stay visible and their contents are excluded from the model input. The first startup writes
`state/group-notes-activation.json`. An invalid activation marker is repaired and reported in doctor.
Per-recording notes use the regular backlog and retry policy.

**Write notes** and **Try again** use guarded `POST /v2/guarded/notes` with `{id, guard}` to persist a request
for the confirmed membership. Historical groups awaiting an explicit request return `notesState: "unwritten"`.
Earlier requests that only named directories require a fresh confirmation. Provider availability uses
the effective provider and the response carries the off reason. The AI lock, hourly attempt budget, provider
breaker and retry policy apply to all notes, including fallback model attempts. A group whose state cannot
be written gets a retry deadline in `state/group-notes-retry.json`, with the rest of the pass continuing.
The archive, search, CLI and MCP continue to return individual recordings and their isolated notes.

## 8. Extension (v1.0)

English UI, brand "Meet Assistant", with a mascot whose pose is the state of the call. Manifest: fixed `key` (unless
`extension_key=false`), numeric `version` = package version, `version_name` for labels; permissions unchanged
(`alarms, notifications, scripting, storage`; host perms loopback origin + meet). Worker sends `x-ma-build`; reload
loop guard (persist {target, attempts}; after 3 misses stop and ask the user to reload in chrome://extensions);
`seenCalls2` key for notifications; default call language from `/v2/status.language`; popup warnings for AI paused
(with the fix), STT key rejected, store error, updates that stopped (`offline`, or `error` unless it is a failed check
within a day of a good one: `update.checkedAt`/`lastSuccessAt`), and "service not running" with `launchctl print`-based
hint about Login Items on macOS; meetings page detail shows notes (summary, action items, decisions, open questions)
above the transcript, with states pending/updating/off/failed, and copy/download include them; a hidden call (left out
of the list) opened by its link says it is hidden and how to unhide it. A meeting's heading keeps the rename pencil
after the title's last word and a ⋯ menu at its end with "Delete meeting" (confirmed in a dialog; absent while the call
is recorded or processed).

## 9. Status / doctor

`status` (fast, human + `--json`): version, service (running / not loaded / disabled in Login Items), extension
(connected / build current / never seen / >1 extension), recording (idle / recording / processing N / waiting in tab;
the daemon's `/v2/status.recording` when it answers, file times only when it is down), STT (provider, key state), AI
(provider, identity email+plan the DAEMON sees, model, state + fix; `off` without a model when llm_provider is none),
search (provider, indexed/total or off), updates (up to date / available / needs manual / error, then "rolled back
from X to Y by you" or "X did not start and was reverted to Y", never as a check error), calls (total, today, failed,
pending; "AI notes off" instead of pending when llm_provider is none, and `show`, `stats`, MCP `get_call`
`summary_state: off` and `get_stats` agree).
`doctor [--deep] [--report]`: checks incl. unit, shim, boot.js, runtime bun, port owner, secret↔extension build match
(HMAC over a nonce with the baked token, origin/host_permissions == config port), codec self-test, AI identity shell vs
daemon, git auth; `--deep` one tiny LLM call + one STT probe; `--report` bundles status/doctor/versions/last 300 log
lines with keys masked.

## 10. Repo, tests, CI, docs

Layout: `src/cli/` (registry, one file per command), `src/daemon/`, `src/recorder/`, `src/store/`
(outbox), `src/llm/`, `src/summarize/`, `src/embed/`, `src/indexer.ts`, `src/mcp/`, `src/db/`, `src/core/`,
`src/install/`, `src/platform/`, `src/config.ts`, `src/paths.ts`, `boot/boot.js` (source of `<data>/boot.js`),
`extension/`, `scripts/{build-extension,release}.ts`, `bench/`, `test/{unit dirs}`, `test/extension`,
`test/integration/daemon-flow.test.ts`, `test/e2e`, `test/live`, `dist/` (release artifact, committed at release).
Repo-language: English except test/** and files marked `repo-language: cyrillic-data`.
Tests: hermetic; `bun run check` = tests + tsc; integration daemon-flow test (in-process daemon on port 0, fake STT
server returning verbose_json with words, fake claude/codex scripts, synthetic PCM → done.json → db.json → calls row →
summary → MCP search hit; restart idempotency; DB-failure re-ingest); update/boot tests with a fixture bare repo and a
crashing release that auto-reverts; install tests in a Linux container (`--no-service`).
CI (GitHub Actions, Bun 1.3.14): `bun install --frozen-lockfile && bun run check`, and on tags a job that rebuilds
`dist/` and diffs it.
Docs: README.md, the user pages under `docs/`, CLAUDE.md (+AGENTS.md symlink), CHANGELOG.md.
