# CLI commands

Every command of `meet-assistant`, grouped by what it is for. `meet-assistant help` prints the same list with every
flag; the usage lines there are the source of truth.

## Reading the archive

| Command | What it does |
| --- | --- |
| `list` | calls, newest first: `✓` has notes, `·` transcript only, `h` hidden. Filters: `--since`, `--until`, `--speaker`, `--participant`, `--title`, `--topic`; `--all` includes hidden calls |
| `show <call-id>` | a call's metadata and AI notes |
| `transcript <call-id>` | the verbatim transcript; `--by-turn` groups it by speaker turn, `--from` and `--to` cut a window in seconds from the start |
| `search <query...>` | hybrid search across calls; `--mode auto\|lexical\|semantic`, `--speaker`, `--since`, `--until` |
| `action-items` | action items across calls; `--owner`, `--since`, `--until` |
| `speakers`, `topics` | distinct speakers and note topics with the number of calls |
| `stats` | database counts and the date range; hidden calls are counted apart |

Most of them take `--json`, `--limit` and `--offset`. Dates are ISO (`2026-05-14` or a full timestamp), and `--until`
includes that day.

## Curating

| Command | What it does |
| --- | --- |
| `hide <call-id> [--reason TEXT]` | hide a call from lists, search, aggregates and the MCP tools; it stays readable by id |
| `unhide <call-id>` | show it again |
| `summarize` | write AI notes for calls of the last 7 days that have none. `<call-id>` retries one call, `--backlog` takes older calls too, `--force` rewrites notes that exist, `--status` shows the queue |
| `index` | build the semantic search vectors. `--reindex` rebuilds the whole index after `embed_provider`, `embed_model` or `embed_dim` changed (it embeds every call again), `--status` shows the queue |
| `import-db <path>` | copy an existing database into `db_path`; the source stays read-only, `--dry-run` only checks |

The background service runs `summarize` and `index` by itself after every call. The commands are for backlogs,
retries and rebuilds, and they share one lock with the service: only one summarizer or indexer runs at a time.

## The service

| Command | What it does |
| --- | --- |
| `status` | what the service, the extension, the recorder, speech to text, AI notes, search and updates are doing, each with its fix when something is wrong |
| `start`, `stop`, `restart` | control the background service (launchd or `systemd --user`); `restart` applies port, extension folder and service-file changes |
| `retry` | ask the running service to retry now: calls waiting for the speech-to-text key, paused AI notes and search, calls the database refused |
| `logs` | the service log; `-f` follows it, `-n N` sets the number of lines |
| `doctor` | read-only checks of the config, service, extension, runtime, database and queues, each with its fix. `--deep` makes two tiny paid requests (speech to text and the AI); `--report` writes a bundle with the keys masked |
| `config` | read or change settings: `list`, `get <key>`, `set <key> <value>`, `unset <key>`, `path`, `edit` |
| `extension` | where the Chrome extension is and how to load it; `extension rebuild` fills it again for this machine |
| `version` | the installed version, commit, data root, Bun and database schema |

`status` reads like this:

```console
$ meet-assistant status
Meet Assistant 0.10.0
  service    running on 127.0.0.1:27190 (running (pid 4242))
  extension  connected (seen 29 s ago)
  recording  idle
  speech     deepinfra, key ok
  AI notes   claude, sonnet: ok
  search     voyage: 41 of 41 calls indexed
  updates    up to date; checked 4 h ago
  calls      41 total, 2 today, 0 waiting for notes, 0 failed
  rejoins    group within 20 min
```

A line that starts with `x` names a problem and the command that fixes it; `!` is a warning and `-` is something
turned off. `status --json` carries the same facts for
scripts.

## Installing and updating

| Command | What it does |
| --- | --- |
| `install` | set up or repair the service, the extension and the MCP entries, keeping earlier answers; `./install.sh` runs it for you. `--repair` repairs without switching versions |
| `update` | check for a new release and switch to it, never during a call unless `--now`; `--check` only checks |
| `rollback` | go back to the previous release; `--to <version>` picks an installed one |
| `uninstall` | remove the service, the command, the extension and the installed versions; calls and settings stay unless `--purge --yes` |

These are described in [Install lifecycle](lifecycle.md).

## Entry points

`meet-assistant mcp` runs the MCP server on stdio and is started by Claude Code or Codex, see [MCP server](mcp.md).
`meet-assistant daemon` runs the background service and is started by launchd or systemd; run it in a terminal only
when you installed with `--no-service`.

## See also

- [Configuration](configuration.md)
- [Search](search.md)
- [Troubleshooting](troubleshooting.md)
