# Meet Assistant

[![CI](https://github.com/vadimstroganov/meet-assistant/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/vadimstroganov/meet-assistant/actions/workflows/ci.yml)

A local recorder and archive for your Google Meet calls. A Chrome extension captures the calls you join, with no bot
in the meeting and nothing to click; a background service on your machine turns each one into a transcript with
speaker names and AI notes (summary, decisions, action items with owners and due dates), keeps everything in one
SQLite file, and hands an assistant 12 read-only MCP tools to answer questions about what was said and decided.

Recordings, transcripts, notes and the search index stay on your computer. What leaves your machine is the audio, sent
to the speech-to-text provider (DeepInfra by default), and the transcript, sent to the AI you chose for notes (your own
Claude or ChatGPT subscription). With a Voyage key for search by meaning, transcripts, notes and search queries also go
to Voyage AI; without one, search is by words only and nothing is sent to Voyage.

> Before 1.0. macOS is the daily driver; Linux works and is still marked beta.

## What you get

- **Recording that starts by itself.** Join a call in Chrome and the extension's icon shows a red `REC`. No bot joins
  the meeting, and Meet's captions do not have to be on.
- **A transcript with names.** Every remote voice is transcribed on its own and named from what Meet itself knows
  about who is speaking. Messages typed into the call's chat appear in the transcript where they were sent.
- **AI notes per call**: overview, short summary, action items with owners and due dates, decisions, open questions,
  keywords, written by `claude -p`, `codex exec` or any OpenAI-compatible endpoint.
- **Search by meaning, not only by wording.** Lexical (FTS5 and trigram) and semantic hits are fused with RRF, so "who
  owns the billing migration" finds the call where nobody used those words.
- **12 MCP tools** for Claude Code, Codex or any MCP client: locate a call, read its notes, pull the verbatim
  transcript, collect action items and decisions across calls.
- **A meetings page in the extension**: every call with its notes and transcript, text search, copy and Markdown
  export, rename, delete.
- **One meeting for rejoins.** Dropping out and rejoining the same room within 20 minutes stays one meeting, with one
  transcript, the rejoins marked in it, and notes for the whole meeting.
- **Updates that install themselves** from release tags, never during a call, with an automatic revert when a new
  version does not start.

```console
$ meet-assistant search "who owns the billing migration"
2026-05-14T09:00:00.000Z  meet:mu0ready-aaaaaa  Platform weekly  (0.317)
    [transcript @412s] Alice Kim: the billing migration stays with me until the cutover, I will …
    [summary] … cutover moved to the next sprint; Alice owns the migration and reports on Friday …
2026-05-07T09:00:00.000Z  meet:mtz4k1pd-bbbbbb  Payments sync  (0.244)
    [transcript @95s] Bob Nolan: do we still need two billing sync calls every week? …
```

## Requirements

- **macOS or Linux** (arm64 or x86_64) and **Google Chrome**. On Linux, Chrome from the .deb or .rpm package is the
  tested setup; a Chromium from snap or flatpak cannot read hidden folders, so the installer gives it a visible one.
- `git`, `curl` and `tar` (plus `unzip` on Linux). The installer downloads its own pinned Bun; you do not need one.
- An account with a provider for each role you want, below.

### Providers

Every outside service fills a role, and the provider of each role is a setting. The installer sets up the first
provider of each row; the list grows as more are supported.

| Role | Needed | Providers | What you bring |
| --- | --- | --- | --- |
| Speech to text | yes | **DeepInfra** (Whisper large v3) | an API key with a balance; an hour of calls costs about three cents |
| AI notes | optional | **Claude Code**, **Codex CLI** | a Claude subscription with `claude` signed in, or a ChatGPT subscription with `codex login` |
| Search by meaning | optional | **Voyage AI** | an API key; with it, the text of your calls goes to Voyage AI |

Without a provider for notes you still get transcripts and word search; without one for search by meaning, search is
by words only. Each role also takes any OpenAI-compatible endpoint in place of the providers listed, and switching is
one setting (`stt_provider`, `llm_provider`, `embed_provider`): see [Providers](docs/architecture.md#providers) and
[Configuration](docs/configuration.md).

## Install and first run

```sh
git clone https://github.com/vadimstroganov/meet-assistant.git
cd meet-assistant
./install.sh
```

The installer asks for the keys, which AI writes the notes and which language your calls are usually in, starts the
background service, and prints the folder of the Chrome extension to load once under `chrome://extensions`
(Developer mode, Load unpacked). When it says **Extension connected**, the clone can be deleted. Then:

```sh
meet-assistant status                       # is everything working: service, extension, speech to text, notes
meet-assistant list                         # recent calls
meet-assistant search "what did we decide about the release"
```

Join a Meet call in Chrome: the recording starts by itself, and the transcript and notes appear a few minutes after
the call ends. Tell the other participants that the call is recorded.

You can also hand the whole installation to Claude Code or Codex. Paste this to the agent:

```text
Install Meet Assistant for me: clone https://github.com/vadimstroganov/meet-assistant.git and follow docs/install-with-ai.md from that repository.
```

Every step, the manual extension walkthrough and the per-platform notes are in
[Getting started](docs/getting-started.md).

## Where to go next

| I want to… | Read |
| --- | --- |
| install it, by hand or with an AI agent | [Getting started](docs/getting-started.md), [Installing with an AI agent](docs/install-with-ai.md) |
| know which keys and env variables exist | [Configuration](docs/configuration.md) |
| see every command and flag | [CLI commands](docs/cli.md) |
| use it from Claude Code, Codex or another MCP client | [MCP server](docs/mcp.md) |
| update, roll back or remove the installation | [Install lifecycle](docs/lifecycle.md) |
| understand how search ranks results | [Search](docs/search.md) |
| understand the recorder, the pipeline and the storage | [How it works](docs/architecture.md) |
| fix something that is not working | [Troubleshooting](docs/troubleshooting.md) |
| read the binding design in full | [Design](docs/design-v2.md) |

## How it works

```mermaid
flowchart LR
  subgraph chrome["Chrome"]
    MT["Meet tab<br/>audio · captions · chat"] --> SW["extension<br/>service worker"]
  end

  SW -- "loopback HTTP" --> REC

  subgraph daemon["meet-assistant daemon"]
    REC["1. record"] --> TR["2. transcribe<br/>speech to text · names"]
    TR --> ST["3. store"]
  end

  ST --> DB[("SQLite<br/>transcripts · notes<br/>FTS · vectors")]
  DB --> SM["4. summarize<br/>LLM provider"] --> DB
  DB --> IX["5. index<br/>embedding provider"] --> DB
  DB --> RD["CLI · 12 MCP tools<br/>meetings page"]
```

The extension reads the call's audio streams, Meet's captions and the chat inside the Meet tab and sends them to the
service on `127.0.0.1`. When the call ends, the service transcribes every stream, names the speakers and publishes the
transcript into the database; the AI worker then writes the notes and the indexer embeds transcript windows, summary
bullets, the whole summary and the title. The MCP tools only read; the CLI and the meetings page also rename, hide
and delete. One daemon does all of it, started by launchd or `systemd --user`. Details in [How it works](docs/architecture.md).

## Your data

One SQLite file (`~/.local/share/meet-assistant/calls.db` by default) holds transcripts, notes, full-text indexes and
vectors. Call audio is kept next to it for three days (`audio_retention_days`), so a bad transcript can be redone, and
is then deleted. The config file is created with `0600` permissions because it carries API keys. Nothing is sent
anywhere except to the speech-to-text, AI and embedding providers you configured, and to this repository when the
service checks for a new release. There is no telemetry.

The language of the notes is a setting (`output_language`), and so is the language calls are spoken in (`language`);
both take `ru` or `en`. See [Languages](docs/configuration.md#languages).

## Documentation

- [Getting started](docs/getting-started.md): requirements, keys, installation, loading the extension, first call
- [Installing with an AI agent](docs/install-with-ai.md): the guide an agent follows to install it for you
- [Configuration](docs/configuration.md): config resolution, every key, languages
- [CLI commands](docs/cli.md): commands, flags, status output
- [MCP server](docs/mcp.md): client setup and the 12 tools
- [Install lifecycle](docs/lifecycle.md): updates, rollback, uninstall, cutting a release
- [Search](docs/search.md): signals, fusion, thresholds, modes, filters
- [How it works](docs/architecture.md): recorder, pipeline, providers, storage, semantic index
- [Troubleshooting](docs/troubleshooting.md): symptoms, causes, where to look
- [Design](docs/design-v2.md): the binding design document, section by section
- [`CLAUDE.md`](CLAUDE.md): the contributor and agent handbook, with the testing contract and subsystem gotchas
- [`CONTRIBUTING.md`](CONTRIBUTING.md): setup, the rules a patch is judged by, release flow
- [`CHANGELOG.md`](CHANGELOG.md): changes by version

## License

The project is distributed under the [MIT](LICENSE) license.
