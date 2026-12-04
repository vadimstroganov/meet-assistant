# MCP server

Connecting an MCP client, choosing the right tool for each intent, and the response behaviour a client should expect.

## Client setup

The installer registers the server for you when it finds the CLIs:

```sh
claude mcp add --scope user meet-assistant -- ~/.local/bin/meet-assistant mcp
codex mcp add meet-assistant -- ~/.local/bin/meet-assistant mcp
```

Restart open Claude Code and Codex sessions afterwards. `./install.sh --no-mcp` skips this step. For any other MCP
client, the server is a stdio command:

<details>
<summary>Generic client snippet</summary>

```json
{
  "mcpServers": {
    "meet-assistant": {
      "command": "/home/you/.local/bin/meet-assistant",
      "args": ["mcp"]
    }
  }
}
```

</details>

The server reads the same configuration and the same database as the CLI. It needs no environment of its own: the
`meet-assistant` command knows where the installation lives. Tools are read-only, and stdout carries JSON-RPC only.

## The 12 tools

| Tool | When to use | Key parameters |
| --- | --- | --- |
| **`search_calls`** | find calls by TOPIC or phrase (hybrid, ranked) | `query`, `mode` (`auto`/`lexical`/`semantic`), `speaker`, `participant`, `since`/`until`, `min_score`, `limit`/`offset`, `context` |
| **`list_calls`** | browse or filter calls by date, series (title), participant or speaker | `since`/`until`, `speaker`, `participant`, `title`, `topic`, `limit`/`offset` |
| **`list_topics`** | topics (keywords) present in the corpus | `since`/`until`, `limit` |
| **`list_speakers`** | who spoke and in how many calls; gives the exact spelling for the `speaker` filter | `since`/`until` |
| **`get_call`** | the notes of ONE call: overview, decisions, action items, open questions, participants | `call_id` |
| **`get_transcript`** | the call's verbatim words | `call_id`, `from_time`/`to_time` (seconds), `by_turn` |
| **`get_action_items`** | tasks across calls, and overdue tasks | `owner`, `since`/`until`, `due_before` (overdue: today's date), `query`, `limit`/`offset` |
| **`list_decisions`** | decisions or open questions across calls | `kind` (`decisions`/`open_questions`), `query`, `since`/`until`, `limit`/`offset` |
| **`list_owners`** | task owners with counts; gives the canonical name for `get_action_items(owner=…)` | `since`/`until` |
| **`find_related_calls`** | meetings similar to a given one | `call_id`, `limit`, `min_score` |
| **`search_within_call`** | WHERE INSIDE one call something was discussed | `call_id`, `query`, `mode`, `limit`, `context` |
| **`get_stats`** | corpus counts and the date range | none |

## Locate first, then call

`get_call`, `get_transcript`, `search_within_call` and `find_related_calls` need a `call_id`. With only a
description, participants, a series title or "this call", find the `call_id` with `search_calls` or `list_calls`
first, then call the tool by id.

## Behaviour notes

- `search_calls` is hybrid by default (`mode=auto`). Use `lexical` for exact strings, ids, quotes and rare names, and
  `semantic` for purely conceptual queries.
- An empty semantic result means "nothing passed the threshold", not an error; lower `min_score` to loosen it.
- `degraded: true` on `search_calls` means semantic search was expected and unavailable, and the hits are real
  lexical results. With `embed_provider none`, results are lexical by choice: not degraded, and a note says so.
  `search_within_call` in `semantic` mode has no lexical fallback: when semantics is unavailable it returns no
  passages, degraded. Use `auto` there.
- For a specific or recent call, narrow the query with `since`/`until`, `participant` or `title`.
- **Hidden calls** (duplicates, tests, calls the user hid) are left out of every list, search and aggregate. Reading
  one by id still works and reports `hidden`.
- **`Speaker N` is not a name.** It labels a voice the recorder could not identify, numbered per call. `list_speakers`
  and `list_owners` leave these labels out, a task such a voice took on counts as unassigned, and a speaker or owner
  filter on one returns `{error: unidentified_speaker}`.
- **`Presentation` is not a person** either: it is the audio of a tab or screen the user shared. It owns no task, but
  a speaker filter on it finds what was presented.
- A chat message is a turn of its own in the transcript, printed as `Name (chat): text`.
- **Rejoins are separate calls here.** The meetings page shows a room you left and rejoined as one meeting; the
  tools return each visit as its own call with its own notes. Use `list_calls` with a date and `title` to see them
  side by side.
- What the configuration turns off reads as off: with `llm_provider none`, `get_call` reports `summary_state: off`
  for a call that would be waiting for notes, never pending. Notes that exist still read as ready.
- **Tool errors are in-band**: a normal text result containing JSON `{error: "…"}`, not a protocol error and not
  `isError`.

## See also

- [Search](search.md)
- [How it works](architecture.md)
- [Configuration](configuration.md)
- [Troubleshooting](troubleshooting.md)
- [CLI commands](cli.md)
