# How it works

The recorder in Chrome, the service on your machine, the path of one call from the Meet tab to a searchable
transcript with notes, the pluggable providers, and the local storage. The binding detail, section by section, is the
[design document](design-v2.md); this page is the map.

## Components

```mermaid
flowchart TB
  subgraph chrome["Chrome: the Meet tab"]
    PG["page realm<br/>audio streams · Meet's data channels"]
    RL["relay<br/>names · chat panel · health"]
    SW["service worker"]
    PG --> RL --> SW
  end

  subgraph daemon["meet-assistant daemon (launchd / systemd --user)"]
    RC["recorder<br/>HTTP /v2 · ingest · finisher"]
    ST["store<br/>outbox to SQLite"]
    AW["AI worker<br/>notes"]
    IX["indexer<br/>vectors"]
    UP["updater"]
  end

  SW -- "127.0.0.1:port<br/>HMAC-proven bearer" --> RC
  RC --> FS[("recordings/<br/>PCM · FLAC · transcript.json")]
  FS --> ST --> DB[("calls.db")]
  DB <--> AW
  DB <--> IX

  MCP["meet-assistant mcp<br/>12 read-only tools"] --> DB
  CLI["meet-assistant <command>"] --> DB
  UI["popup · meetings page"] --> RC
```

Three programs, one bundle:

- **The extension** runs in three places. A script in the page's own realm reads the audio Meet plays and sends, and
  the data channels that carry captions and chat. A relay script reads names from the page and reports health. The
  service worker is the only part that talks to the service: a content-script request to `127.0.0.1` would trigger
  Chrome's Local Network Access prompt.
- **The daemon** is one long-lived process per data folder. The recorder starts first and depends on nothing else, so a
  broken database, an expired AI login or a failed update never costs a recording. The store, the AI worker, the
  indexer and the updater start after it, each guarded and retried on its own.
- **The CLI and the MCP server** open the same SQLite file. The MCP tools only read; the CLI also curates (`hide`,
  `summarize`, `index`), and the meetings page can rename and delete a meeting through the service.

Everything is TypeScript on Bun. A release is a single bundle that serves every entry: the CLI, `daemon`, `mcp` and the
child processes of the pipeline.

## The path of one call

```mermaid
sequenceDiagram
  participant T as Meet tab
  participant D as daemon
  participant S as speech to text
  participant L as LLM
  participant E as embeddings

  T->>D: audio batches, captions, chat, roster (during the call)
  Note over T,D: acknowledged at once, processed later
  T->>D: leave, or silence long enough
  D->>D: finish: lay out streams, cut parts
  D->>S: audio of every stream
  S-->>D: words with timestamps
  D->>D: name speakers, drop echo, write transcript.json
  D->>D: outbox: transcript into calls.db
  opt notes are on
    D->>L: transcript and prompt
    L-->>D: structured notes
  end
  opt semantic search is on
    D->>E: chunks, bullets, summary, title
    E-->>D: vectors
  end
```

1. **Record.** While you are in the call, the tab sends each participant's audio as its own stream, your microphone
   as another, and your shared tab or screen audio as a third. Batches are acknowledged immediately and written to
   `recordings/<page>/`; nothing is transcribed during the call.
2. **Finish.** A call ends at your leave, or after a silence long enough to mean you are gone: ten minutes, or thirty
   while the tab still reports that it is in the call, so a break in a workshop stays one call. A laptop that slept
   for an hour, and a tab that moved to another meeting, cut the recording into parts.
3. **Transcribe.** A child process sends the audio of every stream to the speech-to-text provider, a few requests at
   a time, and gets words with timestamps back. Whisper's well-known hallucinations on silence are filtered out.
4. **Name.** Speakers are named from what Meet knows: its captions say who is speaking when, and the roster ties
   devices to people. A voice nobody could name becomes `Speaker 1`, `Speaker 2` and so on, numbered per call. Your
   shared audio is labelled `Presentation`. Chat messages become turns of their own, placed where they were sent.
5. **Store.** The finished `transcript.json` goes through an outbox into SQLite. A second tab on the same meeting is
   detected and hidden as a duplicate.
6. **Summarize.** The AI worker writes notes for every call that has a transcript and none: overview, short summary,
   action items with owners and due dates, decisions, open questions, keywords. In JSON these are `overview`,
   `short_summary`, `action_items`, `decisions`, `open_questions`, `keywords`.
7. **Index.** The indexer embeds the call for semantic search.

Each visit to a room is a recording of its own on disk and in the database. The meetings page puts recordings of the
same room together when the next join came within `merge_gap_minutes` (20 by default) of the last leave: one meeting,
one transcript with the rejoins marked, and notes written for the whole meeting next to the notes of each recording.
The grouping is a view, so changing the setting, “Split here” and “Merge with previous meeting” rewrite no recording.
Search, the CLI and the MCP tools keep addressing single recordings.

The call is readable after step 5 and searchable by words at once; notes and semantic search follow, each on its
own: a call whose notes are waiting for the AI is still indexed from its transcript and title. If a provider is down,
the call waits at that step and everything before it is kept.

## Names without captions on screen

Meet only tells a page who is speaking through its captions. The extension therefore subscribes to Meet's captions
itself, on a data channel of its own, with nothing shown on screen. Switching captions on in Meet shows them as usual.
When Meet's data channels do not deliver, the relay falls back to reading names from the page. Captions are also what
names a colleague sitting in the same room as you, whose voice arrives through your own microphone.

## Providers

Every outside service fills a role, and the provider of a role is chosen by configuration. Adding a provider means
adding an option to one of these rows, nothing else changes around it.

| Role | Key | Options | Default |
| --- | --- | --- | --- |
| speech to text | `stt_provider` | `deepinfra`, `openai` (any OpenAI-compatible transcription endpoint) | DeepInfra, `openai/whisper-large-v3` |
| AI notes | `llm_provider` | `claude` (`claude -p`), `codex` (`codex exec`), `openai` (chat completions with strict JSON-schema output), `none` | `auto` |
| embeddings | `embed_provider` | `voyage`, `openai` (any OpenAI-compatible embeddings endpoint), `none` | Voyage, `voyage-4` at 1024 dimensions |

The `claude` and `codex` providers use the login of the CLI itself, normally your subscription: Meet Assistant stores
no API key for them. A Codex CLI that is signed in with an API key bills that key. Claude Code runs with its tools
switched off and no MCP servers; Codex runs in a read-only sandbox, and an answer during which it used a tool is
rejected. Both run without session persistence, in an empty working directory, and the answer is read only from the
structured output. An `openai` LLM endpoint must support `response_format: json_schema` with
`strict: true`.

Failures are classified, not retried blindly. A problem with one call (invalid output, a transcript too long, a
timeout) is retried after one hour and again after six; the third failure marks the call failed, until you retry it. A problem with the provider (login,
quota, rate limit, outage) pauses the whole queue behind a breaker that probes cheaply and resumes by itself; `status`
names the reason and `meet-assistant retry` asks again now. A speech-to-text key that is rejected or out of balance
makes calls wait for the key, never publishes them with holes, and never burns through their retries.

## Storage

| Where | What |
| --- | --- |
| `<data>/calls.db` | one SQLite file in WAL mode: calls, sentences, notes, FTS5 indexes, vectors |
| `<data>/recordings/<page>/` | one directory per call: PCM audio compressed to FLAC, events, `transcript.json`, `done.json` |
| `<data>/state/` | what the service remembers between runs: update state, provider status, the extension it saw |
| `<data>/logs/daemon.log` | the rotating log of the service and its child processes |
| `~/.config/meet-assistant/` | `config.json` and the secret the extension proves itself with, both `0600` |

Audio is compressed to FLAC with a bundled libFLAC, and every file is decoded and compared with its source before the
source is deleted. The audio of a published call is removed `audio_retention_days` after the recording started (three by default), and
only once its transcript is readable and in the database; streams the transcript did not need, and a call in which
nobody spoke, go earlier. A file named `keep-audio` in a call's directory keeps every byte.

Schema migrations are additive: a release never drops or renames a column in the version that stops using it, so an
older version keeps working on a newer database and a rollback never needs a restore.

The extension proves itself to the service with a secret created at install and baked into the extension's files
for that machine. The service answers only on the loopback interface and only to requests whose `Host` is its own.

## Semantic index

For each call the indexer stores four kinds of vectors: transcript chunks (windows of about 500 characters with 100
of overlap, prefixed with the speaker), one vector per overview bullet and the short summary, the whole summary, and
the title. A call is indexed again when its transcript or its notes change.

The index belongs to one embedder identity: provider, model and dimension. After a change of any of them the whole
index is rebuilt, by the service when the change is in `config.json`, by `meet-assistant index --reindex` otherwise.
The rebuild first proves the new identity with a probe, so a typo in a model name never wipes a working index; until
it is done, search answers by words.

Similarity is computed in process over vectors stored in the same SQLite file: no vector extension, no second
database. How queries use the index is in [Search](search.md).

## What is deliberately not here

- **No bot in the meeting.** Recording happens in your own browser tab; other participants see nothing new, which is
  why telling them is your job.
- **No cloud of its own.** There is no account, no server and no telemetry. The only network calls are to the
  providers you configured and to the release repository.
- **Nothing from before you joined or after you left in the transcript.** The lobby is not part of the call: what
  the microphone picked up there is left out of the transcript and pruned when the call is finished.

## See also

- [Design](design-v2.md): every rule above with its edge cases
- [Search](search.md)
- [Configuration](configuration.md)
- [Install lifecycle](lifecycle.md)
- [`CLAUDE.md`](../CLAUDE.md): the gotchas, for contributors
