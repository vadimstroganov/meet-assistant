# Troubleshooting

Symptoms in the order they actually happen, with the cause and the page that explains the mechanism. Start with
`meet-assistant status`: every line that is not fine names the problem and the command that fixes it.
`meet-assistant doctor` goes deeper: it is read-only, and each failed check comes with its fix.

| Symptom | Likely cause |
| --- | --- |
| a call is not recorded | the Meet tab was open before the extension was loaded: reload the tab |
| the popup says “Recording service isn't responding” | the service is not running: `meet-assistant start` |
| `status` says the extension was not seen | the extension is loaded in another Chrome profile, or not at all: `meet-assistant extension` |
| `status` says the extension knocks without the service's secret | the extension's files are from another install: `meet-assistant extension rebuild`, then reload it in `chrome://extensions` |
| a call has no transcript | the speech-to-text key was rejected or the balance ran out: fix it, then `meet-assistant retry` |
| a call has a transcript and no notes | the AI is signed out, out of quota or turned off: `status` says which |
| everyone but you is `Speaker 1` | Meet did not say who was speaking: see [Names](#speakers-are-not-named) |
| semantic search returns nothing, results carry `degraded: true` | the embedding key is rejected, or the index was built by another model |
| a query about a real topic returns an empty result | the relevance floor dropped everything, or the call is not indexed yet |
| one meeting shows up as two, or two as one | the rejoin came outside (or inside) the `merge_gap_minutes` window: use “Merge with previous meeting” or “Split here” on the meetings page |
| `status` says updates stopped | the service cannot read the release repository: see [Private mirrors](lifecycle.md#private-mirrors) |
| `status` says a version did not start and was reverted | the release was bad on this machine; the previous one runs and the bad one is blocked |

## A call is not recorded

The extension can only record a tab it was injected into when the page loaded. A Meet tab opened before the
extension was installed has no recorder in it: reload the tab. After an update the extension reconnects to the tabs
that are open by itself; if one of them still does not record, reload it.

If the popup says “Recording service isn't responding”, the service is down. Start it with `meet-assistant start`
and look at `meet-assistant logs` for why it stopped. While the service is away the tab holds the call's audio for a
few minutes and hands it over when the service returns.

On macOS, check System Settings > General > Login Items: the service is listed there as `bun`, and switching it off
stops it from starting at login.

The extension records the Chrome profile it is loaded in. If you use Meet in another profile, load it there too:
`meet-assistant extension` prints the folder and the steps.

## No transcript

Calls are never thrown away for a provider problem. When DeepInfra rejects the key or the balance is empty, every
call waits and `status` says `speech` needs attention. Add funds or set a working key
(`meet-assistant config set deepinfra_api_key <key>`), then run `meet-assistant retry`. Audio is kept for
`audio_retention_days`, and the audio of a call with speech is never deleted before its transcript is in the database.

## No notes

`meet-assistant status` names the reason on its `AI notes` line.

- **Signed out.** Run `claude` and log in, or `codex login`, then `meet-assistant retry`, or click “Check now” in the
  popup. The queue is not lost: paused calls are summarized once the login works.
- **Quota.** Notes resume by themselves when the subscription's limit resets.
- **Older calls.** The background worker takes calls of the last seven days. For older ones run
  `meet-assistant summarize --backlog`.
- **One call keeps failing.** `meet-assistant summarize <call-id>` retries it and prints the error.
- **Turned off.** With `llm_provider none` no new notes are written, and `status` says notes are off instead of
  counting calls as waiting.

The service sees the AI CLI through the environment captured at install (`ai_env`). If `claude` works in your
terminal and not for the service, `meet-assistant doctor` compares the two identities, and
`meet-assistant install --repair` captures the environment again.

## Speakers are not named

Names come from Meet's captions, which the extension subscribes to by itself. When Meet does not deliver them, the
voices are still transcribed separately and labelled `Speaker N`. Switching captions on in Meet during the call
usually brings the names back. `Speaker N` is never treated as a person: such a voice owns no action items and is left
out of the speakers list.

## Search behaves unexpectedly

- **Empty result for a real topic.** Semantic hits below the relevance floor are dropped on purpose. Check that the
  call is indexed (`meet-assistant index --status`), then try `--mode lexical` with a distinctive word.
- **`degraded: true`.** Semantic search was expected and failed; the results are real lexical ones. `status` names the
  reason on its `search` line: a rejected key, or an index built by a different `embed_model` or `embed_dim`. After a
  deliberate change run `meet-assistant index --reindex`.
- **A call you know about is missing.** It may be hidden: `meet-assistant list --all` shows hidden calls with `h`,
  and `meet-assistant unhide <call-id>` brings one back.

The ranking itself is explained in [Search](search.md).

## Updates do not arrive

`meet-assistant update --check` says what the service sees. "Offline" is reported only after three days without a
successful check. A version listed as blocked is one you rolled back from, or one that did not start here; a newer
release replaces it, or `./install.sh --allow-blocked` takes it anyway. See [Install lifecycle](lifecycle.md).

## Nothing helps

```sh
meet-assistant doctor --report
```

writes a report with the status, the checks, the versions and the last lines of the log, with every key masked.
Attach it to an [issue](https://github.com/vadimstroganov/meet-assistant/issues).

## See also

- [Getting started](getting-started.md)
- [CLI commands](cli.md): `status`, `doctor`, `retry`, `logs`
- [How it works](architecture.md)
