# Changelog

All notable changes to this project are documented in this file. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.10.0] - 2026-12-04

### Meetings
- Rejoining the same Meet room within 20 minutes shows one meeting in Recent and on the meetings page. The shared transcript and the Markdown export mark each rejoin. Use **Split here**, **Merge with previous meeting**, or the live `merge_gap_minutes` setting to change the grouping.
- A meeting with rejoins gets notes for the whole meeting, written within the same hourly AI budget as the notes of single recordings. Use **Write notes** for an older meeting and **Try again** after a failure.
- Rename or delete a whole meeting from its page. The page confirms which recordings the meeting holds before it changes anything, and asks again when that changed in the meantime.
- Deleting a meeting is recovered after an interruption, and a deletion that could not be completed safely is reported by `meet-assistant status` and `meet-assistant doctor`.
- Search, the CLI and the MCP tools still address single recordings, each with its own notes.

### Install and updates
- `./install.sh` no longer fails now and then on macOS with a complete release in hand: it unpacked the release through a pipe, and the system `tar` could finish before `git` wrote the archive's last bytes.

## [0.9.11] - 2026-12-04

The first public release, on GitHub.

### Install and updates
- Releases come from `github.com/vadimstroganov/meet-assistant`, which installations read without credentials. `update_token` remains for private forks and mirrors.
- The macOS service is the launchd agent `com.github.vadimstroganov.meet-assistant`.

### Documentation
- The README is in English, and the user documentation lives under `docs/`: getting started, configuration, CLI, MCP server, install lifecycle, search, how it works, troubleshooting.

## [0.9.10] - 2026-10-27

### Archive, MCP and notes
- Paused AI notes can be checked again from the extension: "Check now" after the note in the popup and under "Notes are being prepared" on the meetings page asks the service to check Claude or Codex right away, so notes start as soon as you sign in instead of at the service's next pass (up to 5 minutes). A login that still fails stays on the note, and the link offers to check again. `meet-assistant retry` checks the login at once too and says what it found.

## [0.9.9] - 2026-10-26

### Recording
- Calls Meet opens under `meet.google.com/meet/<code>` (it does since 2026-10-20) are recognised again: they get Meet's name for the meeting instead of the code, and joins, leaves, participants' names, the popup and pausing work there too. Calls already recorded under such a link keep the code as their name; rename them in "My meetings".

## [0.9.8] - 2026-10-15

### Recording
- A message you typed into the chat no longer shows up twice in the transcript: Meet draws your own message under a temporary key before the server names it, and the panel's first render of it was taken for a second message.

## [0.9.7] - 2026-10-15

### Recording
- Messages typed into a call's chat are in the transcript, where they were sent among the speech, marked as chat ("Anna Test (chat): ..."): on the meetings page, in "Copy text" and "Download .md", in `meet-assistant transcript`, in search and in the AI notes, and to AI agents through `get_transcript`. They come from Meet's chat channel, with the chat panel on screen as a fallback; a call where nobody could speak but people wrote is published from the messages inside its recorded stretch (the stretch is still set by joining, leaving, voice and captions).

## [0.9.6] - 2026-10-08

### Archive, MCP and notes
- "Delete meeting" moved from the bin beside a meeting's title into the ⋯ menu at the heading's end, away from Rename; the title's pencil now follows its last word.

## [0.9.5] - 2026-10-08

### Archive, MCP and notes
- A meeting can be deleted from the meetings page (the bin next to its title, after a confirmation): its recording, transcript and AI notes leave this computer, copies of it recorded in another tab go too, and it no longer turns up in search or in answers to AI agents. A call still being recorded or processed, or one whose Meet tab is still in the meeting, can be deleted once it is done.
- A call the service keeps trying to transcribe (an empty balance, the speech service unreachable) offers "Delete meeting" right where it says when it will try again, so a test call nobody needs stops being retried.

### Install and updates
- The popup and the meetings page show the version that runs, so you can tell an update arrived.
- When a newer version is out, the version turns into an "Update" button: the service downloads it, tests it on a copy of your meetings and switches to it as soon as no call is recorded or processed, without waiting the 12 hours automatic updates hold a new release back. A version that rebuilds the search index still needs `meet-assistant update`.
- The installation can be handed to Claude Code or Codex: the README gives the prompt to paste, and `docs/install-with-ai.md` tells the agent what to check, what to ask, which installer flags to pass, how to keep keys out of the chat, and what to do when a step fails. The one step left to you is loading the extension into Chrome, and the agent walks you through it.

## [0.9.4] - 2026-09-29

### Recording
- A second meeting joined in the same Meet tab (Meet switches meetings without reloading the page) is recorded as a meeting of its own: the meeting before ends at that join with its own title, language and participants, and the next one is no longer "(part 2)" of it or given its participants, also when its first audio reached the service before its join.
- Calls where the laptop's tab has no audio (Meet's companion mode in a meeting room, "use a phone for audio") are published from Meet's captions, named after the captions' devices, instead of being finished as empty; a call with neither audio nor captions stays empty and says why. A short tab with audio hides such a call as its duplicate only where it covers most of it.
- A break of more than ten minutes in a call (a workshop's coffee break) no longer splits it into "X" and "X (part 2)": while the Meet tab is still in the call and still sending audio, the call waits up to thirty minutes of silence, a Leave clicked by accident during the break and taken back within 30 s keeps it one call, and a call that ends during a break still ends a minute after its last words.
- Presenting a tab with its audio no longer puts what the tab plays into your own words: the shared audio is transcribed on its own under the speaker "Presentation" (never a participant or a task owner), also when Meet sends it through its own audio processing.
- A call left before the laptop went to sleep and rejoined in the same tab after waking ends at its Leave, not when the lid closed; a call that goes on as a next part is picked up at the next start if the service was killed at that moment; and splitting a long call into parts copies far less audio.
- Speakers are named right on a computer whose clock is a second or more off Google's (automatic time off, a VM): Meet's caption times are moved onto the computer's clock, stretch by stretch, and calls recorded that way read right when finished again.
- Short real replies ("Thank you", "Bye") are no longer dropped as pause fillers where Meet's captions ran in another language for part of the call, or where a participant nobody could name confirmed them in their own captions.
- A speaker the transcript could not name no longer shows up under a raw device id.
- Reloading the extension during a call no longer switches Meet's captions back on after you switched them off in that call.

### Archive, MCP and notes
- Audio that reached the service after a call's transcript was made is named in "Copy text", "Download .md" and to AI agents (get_call lists it among the call's gaps, get_transcript names it in its first line), and no longer where the transcript has that speech from another stream.

## [0.9.3] - 2026-09-29

### Recording
- Switching Meet's captions on during a recorded call shows them again, and switching them off keeps the speakers named. In the language of the extension's own caption subscription Meet left its captions empty until CC was toggled again (since 0.9.1); the extension now does that toggle itself, once, so CC blinks off and on two seconds after it is switched on.
- Reloading the extension during a call no longer switches Meet's captions on by itself 20 s later, and a quick CC on-off is no longer missed.
- The extension's caption subscription is tried again when Meet's session channel opens late, and where Meet still opens its old `captions_v2` channel but nothing comes on it.
- Captions switched on quickly after being switched off, or in another language, or by the extension's own CC keeper, no longer end up empty: the extension blinks CC whenever Meet's captions come on over its own subscription, reads Meet's CC button itself instead of trusting a late report, never subscribes while CC shows on (also when Meet restores CC at join), and notices a CC-off it was not told about.
- The extension's caption subscription asks in the call's language (chosen in the popup, else the service's default), never in the language of Meet's own CC, which is often just Meet's interface language.
- The CC keeper never switches captions on in the same moment it sees them go off, and caption coverage that ends while the recording is paused reaches the service when it resumes.
- CC switched off with Meet's `c` shortcut or from a menu is the user's choice too: the keeper no longer switches it back on. It also waits while the extension blinks CC, gives the extension's own subscription 20 s after CC goes off, and never touches CC in a tab it does not record (the extension installed mid-call).
- The popup no longer says "Part of the call was lost" in a later call of the same tab because an earlier one lost data.
- A safety net for captions that stop for a reason not known yet: when someone else has clearly been talking for a while and not one caption came, the extension blinks Meet's CC (or subscribes its own captions again on a fresh channel), at most once every five minutes and three times a call; the call's events record it as `captions.stalled`. Where there is no CC button to blink (Meet moved it into a menu), the extension's own subscription takes the captions back.
- Calls where Meet switched its speaker output mid-call (a new output device, for example) are transcribed in full, not only from the switch on.
- After the recording service was stopped or the disk was full, the Meet tab resends what it kept much faster, the call waits up to an hour for it after you leave instead of 15 minutes, and audio that still arrives after the transcript was made is shown on the call's page instead of being dropped silently. The participants' names are repeated after such an outage, so the audio kept is not left without them.
- A remote participant whose device could not be named no longer gets the name of the one other named speaker: what they said stays "Speaker N" instead of going to the wrong person, and their words right after someone else's no longer take that person's name.
- Someone in the same room is no longer handed back to you for the whole call when one word of a remote participant happens to match their captions: their phrases picked up by your microphone keep their name.
- Calls in Meet's installed app (it opens them under `/_meet/`) are recognised like calls in a Meet tab: joins, leaves, names, the popup and pausing work there too.
- Meet framed inside another site's page (a Google Docs side panel) is not recorded: neither the popup nor the badge could show or pause it.
- After an accidental Leave and a Rejoin in the same tab the whole call is transcribed; it was cut off at the first Leave when the call later ended without one (closed for silence, paused, the laptop shut).
- A laptop's sleep during a call no longer counts as call time: a call left open over a night or a weekend ends where the sleep began instead of spanning it (a weekend failed it with "Out of memory"), a meeting in the same tab after the wake is published as the next part instead of being lost, a call that goes on after a short sleep stays one part, and it is no longer shown as "retrying" while it goes on. A call longer than 12 hours continues as a next part instead of losing its tail, and each part is transcribed from the streams that heard it.
- Speech that only Meet's captions carry (someone in the same room, a broken remote capture) keeps the call open; it was finished after ten minutes and the rest of the talk was lost.
- Waiting alone before a meeting no longer turns the meeting into "(part 2)" next to an empty entry, a call closed after ten minutes of silence ends at its last words instead of ten minutes later, and resuming a paused recording keeps what was said after the resume, even when only you speak.

### Archive, MCP and notes
- "Speaker N" labels (voices the recorder could not name) are no longer treated as people: `list_speakers` leaves them out, a speaker or owner filter on one is refused instead of joining unrelated calls, and tasks they took on show as unassigned (also in notes made earlier). The MCP server says so within the part of its instructions Claude Code reads.

### Install and updates
- The popup says when Meet Assistant can't update itself (for example, the service can't read the release repository without a token), and the README explains `update_token`. The installer says "Extension connected" only when the extension actually talks to the service during the install. The README says what a Voyage key sends to Voyage AI and matches what the installer and the popup show.
- With `update_token` set, updates reach the release repository over HTTPS with the token even where the user's git config sends its HTTPS addresses to ssh (`url.<ssh>.insteadOf`), which the background service usually cannot use.

## [0.9.2] - 2026-09-28

### Recording
- A participant in the same room as the user (Meet's adaptive audio) is in the transcript under their own name. Meet sends no audio of a same-room device and often silences the user's own while that person speaks, so their words picked up by the user's microphone are named from Meet's captions, and what exists only in the captions is taken from the captions' text.
- The popup no longer says "Only hearing you" because of a participant in the same room.

### Releases
- A release bumps the extension's version too: 0.9.1 showed 0.9.0 in `chrome://extensions`.

## [0.9.1] - 2026-09-28

### Recording
- Speakers in a group call are named again while Meet's captions are off: Meet no longer serves its `captions_v2` channel, so the extension subscribes Meet's captions itself on a channel of its own, with nothing shown on screen. Switching CC on shows Meet's captions as usual (the names keep coming from them); switching it off subscribes again. Nothing is subscribed while the recording is paused.

## [0.9.0] - 2026-09-26

Meet Assistant is now one product: the meeting archive (formerly meet-assistant: CLI, MCP server, AI notes,
search) and the call recorder (formerly google-meet-catcher v2: Chrome extension and local service) live in one
repository, share one configuration and one database, and run as one background service. The design is
`docs/design-v2.md`.

### Recording
- A call is never finished as "no speech" when transcription was unreachable; it keeps retrying. Attempts refused over the key or balance do not use up retries.
- A late or resent batch no longer opens a spurious "part 2"; a part continued after silence keeps the speakers' names.
- A second daemon on the same data root stands by; one whose lock was taken over stops.
- Proxies captured at install now reach the service's own requests (speech-to-text, embeddings, updates).

- `meet-assistant daemon`: the background service. It starts the recorder first (loopback HTTP for the extension,
  ingest, transcription in a child process, compression, retention), independent of the database.
- Transcripts go from the recorder to the database directly; the inbox directory of JSON files is gone. A call the
  database refuses stays on disk and is tried again; `meet-assistant retry` asks the service to retry it now.
- Recordings live in `~/.local/share/meet-assistant/recordings`, next to the database.
- The recorder picks up a new DeepInfra key, name or default language without a restart.
- Speech to text from DeepInfra or any OpenAI-compatible endpoint (`stt_provider`, `stt_base_url`, `stt_model`,
  `stt_api_key`). A provider that refuses the key, the balance or the quota (OpenAI's 429 `insufficient_quota`
  included) holds calls until it is fixed instead of publishing them with holes; `meet-assistant retry` releases them.
- A second daemon on the same data root (a `meet-assistant daemon` started next to the service) stands by instead of
  finishing calls twice, and takes over when the first one stops; `status` and `doctor` name it.
- Audio that arrives late (a tab catching up after an outage) is waited for, but a late stream can no longer hold a call
  open forever.
- The service writes `logs/daemon.log` (rotated at 5 MB, three kept), the transcription process's lines included;
  `meet-assistant logs` shows it.
- A call the provider refuses (the key or the balance) waits for the key at once instead of being uploaded again after
  1, 5 and 30 minutes; a refusal that comes back for a key replaced meanwhile no longer marks the new key rejected.
- The meetings page leaves out calls hidden with `meet-assistant hide`; opened by its link, a hidden call says so.

### Summaries
- `llm_provider auto` with an expired login shows "paused: log in again" instead of "off".
- A call hidden or re-transcribed while its notes are being written is not charged or overwritten.
- `summarize --force` without a call id needs `--backlog --yes`.

- The service writes AI notes for new calls with `claude -p` or `codex exec` on your subscription (or an
  OpenAI-compatible API), at most `ai_max_summaries_per_hour`. A login, quota or plan problem pauses the notes, and
  `status` and the popup say why and until when; `meet-assistant retry` resumes them.
- A Codex usage limit that names a date pauses AI notes until that date.
- Ctrl-C on `meet-assistant summarize` also stops the claude or codex run it started.
- A call whose transcript changes (finished again, transcribed again) gets new notes, even after three failed attempts
  on the old transcript.
- Defaults: summaries in Russian (`output_language` `ru`), Claude `sonnet` at `medium` effort, `llm_provider` `auto`.
- `language` and `output_language` accept `ru` and `en`; anything else is a configuration warning and `ru` is used.
- With AI notes turned off (`llm_provider none`) no call counts as waiting for notes: `status`, `show`, `stats` and the
  MCP tools (`get_call` `summary_state` `off`, `get_stats`) say the notes are off.

### Search
- A changed embedding model or dimension is rebuilt only by `index --reindex` (never by a call id or `--limit`, never by an environment variable).
- `meet-assistant retry` also retries a rejected embedding key.

- A wrong `embed_model`, `embed_dim` or `embed_max_batch` no longer marks the whole archive as indexed: indexing stops
  and names the settings to check, and calls the provider refused are tried again once the configuration changes.
- `status`, `doctor` and the popup say when search matches exact words only (a refused key, a rejected model) and why.
- Search with `embed_provider none` is keyword search by choice: the MCP tools no longer mark its results `degraded`.
- `install --no-voyage`, or skipping the Voyage question, saves `embed_provider none`, so `doctor` no longer warns
  about a missing key.

### Archive and CLI

- Database schema 9: recorder metadata (`source`, `language`, `meeting_code`, `gaps`), call hiding
  (`hidden`, `hidden_reason`, `duplicate_of`) and summary state (`transcript_hash`, `summary_hash`, attempts,
  backoff, error kind, usage). Existing archives migrate in place; nothing is dropped.
- `hide <id>` and `unhide <id>` keep a call out of lists, search and the MCP tools; `list --all` shows it.
- `meet-assistant retry`: the running service retries now what waits for a fix (calls the database refused, calls
  held back by the speech-to-text key, paused AI notes and search).
- One configuration file for everything (`~/.config/meet-assistant/config.json`); unknown and retired keys are
  reported by `doctor`, never fatal.
- `search --json <query>` searches for the query instead of treating it as the value of `--json`.
- The MCP server reports the product version and no longer assumes transcripts are in Russian.
- Two processes opening a new database at the same time no longer fail with "database is locked".

### Install and updates
- Settings come from environment variables only as `MEET_ASSISTANT_<KEY>`; a broken config.json keeps the last good settings and is shown in `status` and in the popup.
- Calls to the local service bypass HTTP proxies; `import-db --force` refuses while the service runs.
- `start`/`restart` apply changed service files; `status` and `doctor` tell a crash loop, the service's own view of the keys and a rolled-back or blocked update apart.
- The updater and the installer never pick a version you rolled back from; `update_token` takes a personal access token.

- `./install.sh` installs from a clone: the pinned Bun, the service (launchd or systemd user unit), the MCP entries
  for Claude Code and Codex, the extension, and `meet-assistant install --repair`, `uninstall`, `start`, `stop`,
  `restart`, `status`, `doctor`, `logs`, `config` and `extension` to look after it.
- Updates come from release tags automatically, never during a call: a release is prepared and self-tested on a copy
  of the database first and switched to only when nothing is recorded, transcribed, ingested or summarized.
- A new version that does not come up (its database or its port) is reverted by the launcher and blocked; `status`
  and `doctor` show that last automatic revert until a newer version starts.
- `meet-assistant rollback` without `--to` only goes back, to an older version that is not blocked.
- A version taken again on purpose (`update --allow-blocked`, `install --allow-blocked`, `rollback --to`) is no longer
  blocked once it runs, so a later `rollback` can go back to it.
- Running `./install.sh` again never installs a version you rolled back from (or one that did not start): it installs
  the newest tag that is not blocked, or keeps and repairs the installed version, and says how to take the blocked one
  anyway (`./install.sh --allow-blocked`).
- `status` and `doctor` say "rolled back from X to Y by you" and "X did not start and was reverted to Y", once each,
  instead of reporting a failed update check.
- The update gate also waits for a call that was joined and not left while its tab sends nothing (for up to three
  hours since it was last heard from); `status` and the installer ask the running service what it records instead of
  guessing from file times.
- Installed with `--no-service`, the daemon only prepares an update and says how to switch; `meet-assistant update`
  switches while it is stopped, and `./install.sh --no-service` refuses to switch versions under a running
  `meet-assistant daemon` (stop it first).
- The extension directory is private (0700, files 0600: the worker holds the secret), and the installer writes only
  into an empty directory, its own, or an earlier Meet Assistant (Meet Catcher) extension.

### Extension
- An old Meet Catcher build is never made to reload into itself; a new worker with an old manifest reloads once to heal.
- The popup warns when the settings file is broken.

- A fixed key gives the extension the same id on every machine when `extension_key` is on (the default);
  `extension_key=false` keeps the id of an extension loaded before the key existed.
- The service tells the extension the build it was installed with, so the extension reloads only into a service that
  is already up; reloads are at least 30 s apart and stop after three with a note to reload it in chrome://extensions.
- The meetings page shows a call's AI notes above its transcript, also when they arrive while the call is open; copy
  and download include them.
- Popup warnings for the service: no or a refused speech-to-text key, a database error, paused AI notes, word-only
  search, an update that needs `meet-assistant update`, a default language the extension does not support. Long
  messages from the service are cut to fit.
- `status` says when an extension only knocks without the service's secret (it needs a rebuild and a reload).

### Removed

- Fireflies, the files provider, `sync`, the commitment `push` to a webhook, `init`, the cron/launchd scheduler
  (`register`, `unregister`) and `scripts/install.sh`. Their config keys (`transcript_provider`, `files_dir`,
  `fireflies_api_key`, `webhook_*`, `promise_*`) are ignored with a warning.

Versions before 0.9.11 were not published; this repository's history starts with the first public release.
