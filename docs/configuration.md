# Configuration

Where the configuration comes from, every key, when a change takes effect, and the two language settings.

## Where the config comes from

One flat JSON file. Its location is the first of:

1. `MEET_ASSISTANT_CONFIG` (an absolute path to the file);
2. `MEET_ASSISTANT_CONFIG_DIR/config.json`;
3. `$XDG_CONFIG_HOME/meet-assistant/config.json`;
4. `~/.config/meet-assistant/config.json`.

Each key is resolved on its own: the environment variable, then the file, then the default. The variable of a key is
`MEET_ASSISTANT_<KEY>` in upper case, for example `MEET_ASSISTANT_DEEPINFRA_API_KEY`. Generic names such as `PORT`,
`LLM_PROVIDER` or `EMBED_DIM` are ignored on purpose: a development shell must never repoint the index or the AI.

Read and change settings with the command, not by editing the file:

```sh
meet-assistant config                  # every key with its value and where it came from; secrets are masked
meet-assistant config get llm_provider
meet-assistant config set output_language en
meet-assistant config unset voyage_api_key
meet-assistant config path
```

`config set` validates the key and the value and writes the file atomically with `0600` permissions in a `0700`
directory. It never overwrites a file that does not parse.

Loading never fails on a key: an unknown or retired key and a value of the wrong type are warnings, and the default
is used. A file that cannot be parsed is an error: the CLI stops and says so, while the running service keeps the last
configuration that loaded cleanly. A relative path in a setting, from the file or from a variable, resolves against the
file's directory; `MEET_ASSISTANT_CONFIG`, `MEET_ASSISTANT_CONFIG_DIR` and `MEET_ASSISTANT_HOME` themselves must be
absolute. Nothing depends on the current directory.

## Keys

The **Applies** column says when a change takes effect: `live` on the next call or the next pass with no restart,
`restart` after `meet-assistant restart`, `extension` after a restart and `meet-assistant extension rebuild` followed
by reloading the extension in `chrome://extensions`.

### Recording and speech to text

| Key | Default | Applies | Meaning |
| --- | --- | --- | --- |
| `language` | `ru` | live | the language calls are spoken in by default: `ru` or `en`; the popup can choose another per meeting |
| `self_name` | none | live | your display name, for calls whose join did not carry one |
| `stt_provider` | `deepinfra` | live | `deepinfra` or `openai` (any OpenAI-compatible transcription endpoint) |
| `stt_model` | `openai/whisper-large-v3` | live | the model id, namespaced as the provider expects |
| `stt_base_url` | the provider's own | live | endpoint override |
| `deepinfra_api_key` | none | live | the DeepInfra key (secret) |
| `stt_api_key` | none | live | the key of an `openai` speech-to-text provider (secret) |
| `audio_retention_days` | `3` | live | how long call audio is kept after the recording started; with `0` it goes at the next hourly sweep once the transcript is in the database |

### Service and extension

| Key | Default | Applies | Meaning |
| --- | --- | --- | --- |
| `port` | `27190` | extension | the loopback port the service listens on; chosen once at install and never moved by itself |
| `extension_dir` | `<data>/extension` | extension | the folder Chrome loads the extension from (absolute) |
| `extension_key` | `true` | extension | include the fixed manifest key, which gives the extension the same id on every machine |
| `db_path` | `<data>/calls.db` | restart | the SQLite file |
| `merge_gap_minutes` | `20` | live | rejoining the same Meet room within this many minutes of leaving it shows one meeting; `0` turns the automatic grouping off |

### AI notes

| Key | Default | Applies | Meaning |
| --- | --- | --- | --- |
| `output_language` | `ru` | live | the language of the notes: `ru` or `en` |
| `llm_provider` | `auto` | live | `auto` (Claude Code; Codex only when Claude Code is absent or signed out), `claude`, `codex`, `openai`, or `none` for no notes |
| `claude_path`, `claude_model`, `claude_effort`, `claude_config_dir` | `claude`, `sonnet`, `medium`, none | live | the Claude Code CLI, its model alias, reasoning effort and an optional separate config directory |
| `codex_path`, `codex_model`, `codex_effort`, `codex_home` | `codex`, the CLI's default, `medium`, none | live | the Codex CLI, its model, reasoning effort and an optional isolated `CODEX_HOME` |
| `llm_base_url`, `llm_api_key`, `llm_model` | OpenAI's chat completions URL, none, none | live | the `openai` provider: any chat-completions endpoint with strict JSON-schema output |
| `llm_timeout_ms` | adaptive | live | a fixed timeout for one notes run, for every provider; unset, it grows with the transcript's length |
| `ai_env` | `{}` | live | environment for the AI CLIs, captured from your login shell at install: `PATH`, proxies, certificate paths |
| `allow_paid_models` | `false` | live | allow the Claude model aliases that bill beyond a subscription |
| `ai_max_summaries_per_hour` | `6` | live | how many model runs the background worker starts in an hour |
| `summary_prompt_path` | the bundled prompt | live | a notes prompt of your own |

With `llm_provider none` no new notes are written, and a call that would be waiting for them reads as notes off,
not as pending. Notes that exist stay.

### Search

| Key | Default | Applies | Meaning |
| --- | --- | --- | --- |
| `embed_provider` | `voyage` | live | `voyage`, `openai` (any OpenAI-compatible embeddings endpoint), or `none` for word search only |
| `embed_model`, `embed_dim` | `voyage-4`, `1024` | live | the embedding model and its dimension |
| `embed_base_url`, `embed_max_batch` | the provider's own, `128` | live | endpoint override and the largest batch sent at once |
| `voyage_api_key` | none | live | the Voyage key (secret) |
| `embed_api_key` | none | live | the key of an `openai` embedding provider (secret) |

Changing `embed_provider`, `embed_model` or `embed_dim` makes the stored vectors incompatible, and every call has to
be embedded again, paid for at the provider. When the change is in `config.json`, the service rebuilds the index by
itself, after a probe proved the new settings work. When it comes from an environment variable, the rebuild waits for
`meet-assistant index --reindex`. Until the index is rebuilt, search answers by words.

### Updates

| Key | Default | Applies | Meaning |
| --- | --- | --- | --- |
| `auto_update` | `true` | live | install new releases automatically, never during a call |
| `auto_update_delay_hours` | `12` | live | how old a release tag has to be before it is installed automatically |
| `update_token` | none | live | an access token for a release repository that cannot be read anonymously (secret); see [Install lifecycle](lifecycle.md#private-mirrors) |

## Paths

| What | Where |
| --- | --- |
| config and the extension's secret | the config directory above: `config.json`, `secret`, both `0600` |
| data root | `MEET_ASSISTANT_HOME`, else `$XDG_DATA_HOME/meet-assistant`, else `~/.local/share/meet-assistant` |
| database | `<data>/calls.db` |
| call audio and working files | `<data>/recordings/` |
| logs | `<data>/logs/daemon.log` (rotating), `<data>/logs/service.out` |
| installed releases | `<data>/versions/`, `<data>/current` |
| the command | `~/.local/bin/meet-assistant` |

The data root is pinned once at install; background processes never read `XDG_*` or `MEET_ASSISTANT_HOME` from their
environment afterwards. `meet-assistant version` prints the paths in use.

## Languages

Two independent settings, each `ru` or `en`:

- `language` is the language calls are spoken in. It goes to the speech-to-text model and to Meet's captions, and the
  extension's popup can override it for one meeting.
- `output_language` is the language of the AI notes. Transcripts stay in whatever language was spoken.

Any other value is a configuration warning and falls back to `ru`. The extension's interface is English.

## When semantics is unavailable

Search never fails because of the embedding provider. With `embed_provider none` it is lexical by choice, and the MCP
tools add a note saying so. With a provider configured but unusable (a rejected key, an outage), `search_calls`
returns real lexical results marked `degraded: true`. See [Search](search.md#modes) for what each mode reports.

## See also

- [Getting started](getting-started.md)
- [CLI commands](cli.md): `config`, `index`, `summarize`
- [How it works](architecture.md#providers)
