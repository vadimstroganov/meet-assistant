# Installing Meet Assistant with an AI agent

This page is for an AI coding agent (Claude Code, Codex or similar) that someone asked to install Meet Assistant on
their computer. People read the [README](../README.md) instead.

Meet Assistant records the Google Meet calls the user joins in Chrome: a Chrome extension sends the audio to a local
background service, which transcribes it with the user's DeepInfra key, writes notes with the user's `claude` or
`codex`, and serves the archive to Claude Code and Codex through an MCP server. Everything runs as the user and lives
in their home directory. Your job: check the machine, ask a few questions, run the installer, fix what fails, and
walk the user through the one step only they can do, loading the extension into Chrome.

## Ground rules

- Talk to the user in their language, briefly and without internals.
- The repository's `CLAUDE.md` / `AGENTS.md` is the developers' handbook. Installing needs none of it: do not run
  `bun install`, tests or builds, and do not change the checkout.
- Run everything as the user: never `sudo`, never as root (the installer refuses).
- Keys stay out of the chat. Do not ask the user to paste a key to you: they type it into a terminal of their own
  (step 4). If they paste one anyway, pass it only to the installer's flag, never repeat it, never save it elsewhere.
- Your shell has no terminal, so the installer asks nothing: pass every answer as a flag, together with `--yes`.
- Never run the installer, a repair or `meet-assistant restart` while the user is in a call: without a terminal
  nothing asks before the service restarts, and the call loses audio. Ask first.
- The installer writes under the home directory, loads a launchd (macOS) or `systemd --user` (Linux) service and adds
  MCP entries with `claude mcp add` / `codex mcp add`. If your commands run in a sandbox, ask the user to let the
  installer run outside it.
- Only with the user's explicit yes: `--allow-blocked`, `meet-assistant uninstall`, deleting anything under
  `~/.local/share/meet-assistant` or `~/.config/meet-assistant`. Change settings with `meet-assistant config set`,
  never by editing `config.json`.
- Loading the extension into Chrome is the user's step: tell them exactly what to click, then check that it worked.

## 1. Check the machine

Run the checks, then tell the user only what is missing and how to fix it.

| Check | How | Needed |
|---|---|---|
| macOS or Linux, arm64 or x86_64 | `uname -sm` | yes |
| not root | `id -u` is not 0 | yes |
| git and tar; curl and unzip | `command -v git tar curl unzip` | yes: curl and unzip download Meet Assistant's own Bun |
| Google Chrome | macOS: `/Applications/Google Chrome.app`; Linux: `google-chrome` from the .deb or .rpm package | yes: Chromium from snap or flatpak cannot read hidden folders |
| Linux: user services | `systemctl --user show-environment` exits 0 | yes, or install with `--no-service` |
| repository access | `git ls-remote https://github.com/vadimstroganov/meet-assistant.git` | yes |
| notes by Claude | `claude auth status` shows `"loggedIn": true` | one of the two, or no notes |
| notes by Codex | `codex login status` exits 0 | |
| already installed | `~/.local/bin/meet-assistant status` | a repeat install repairs and keeps every earlier answer |

If `git ls-remote` fails, the machine cannot reach GitHub (offline, or a proxy your shell does not know about): ask
the user to clone the repository in their own terminal and tell you where.

## 2. Ask the user

Ask everything in one message, with the defaults, and wait for the answers:

1. **DeepInfra key** (required, speech to text): do they have one with a positive balance? If not: sign up at
   https://deepinfra.com, create a key under API Keys (https://deepinfra.com/dash/api_keys) and add funds; an hour of
   calls costs about three cents. They type the key themselves in step 4.
2. **Notes**: `claude` (a Claude subscription), `codex` (a ChatGPT subscription) or `none` (transcripts and search
   only). Suggest whichever step 1 found signed in.
3. **Search by meaning** with Voyage AI: transcripts, notes and search queries then go to Voyage under the user's own
   key. Default: no, word search only.
4. **Languages**: the language most calls are in, and the language of the notes: `ru` or `en` (default `ru` for both,
   so pass both flags).
5. **PATH**: add `~/.local/bin` to the shell's PATH so `meet-assistant` works in a terminal (recommended: yes).
6. **Chrome profile** they use for Meet: the extension goes there.

## 3. Run the installer

Clone into a temporary directory (the installer keeps its own copy for updates, so the clone can go afterwards) and run
`install.sh` from it, with the answers as flags:

```sh
dir="$(mktemp -d)"
git clone https://github.com/vadimstroganov/meet-assistant.git "$dir/meet-assistant"
"$dir/meet-assistant/install.sh" --yes --ai claude --no-voyage --language en --summary-language en --add-to-path
```

| Answer | Flag |
|---|---|
| notes | `--ai claude`, `--ai codex` or `--ai none` |
| no Voyage, or a Voyage key the user gave you | `--no-voyage`, or `--voyage-key <key>` |
| call language, notes language | `--language ru` or `en`, `--summary-language ru` or `en` |
| PATH yes or no | `--add-to-path` or `--no-path` |
| Linux without `systemd --user` | `--no-service`: then `meet-assistant daemon` must run in a terminal while calls are recorded |
| a DeepInfra key the user gave you | `--deepinfra-key <key>` (it is checked at once); otherwise step 4 |

`./install.sh --help` lists the rest. Without a DeepInfra key the installer still installs: calls are recorded and wait
for the key.

The output comes in sections: `== Settings` (the keys and the AI CLI it found), `== Files`, `== Service`,
`== Claude Code / Codex` (the MCP entries), `== Chrome extension` (the steps and the folder; without a terminal it does
not wait for Chrome), `== Updates` and `== Done`. Read all of it: every problem is named there in words. Running the
installer again is safe.

## 4. Keys and access

- **DeepInfra**, unless it went in with the flag: the user runs, in their own terminal,
  `~/.local/bin/meet-assistant config set deepinfra_api_key <key>`. It applies at once. Then
  `meet-assistant status --json` shows `stt.key` as `ok`. `meet-assistant doctor --deep` proves the key with a tiny
  paid request (one to the AI as well): ask first.
- **Voyage**, if wanted later: `meet-assistant config set voyage_api_key <key>`, then
  `meet-assistant config set embed_provider voyage`.
- **Updates**: the public repository needs no credentials. When `== Updates` says the service cannot read the release
  repository (a private fork or mirror), the background service has no access to it without a prompt. The user
  creates an access token that can read the repository (a long expiry) and runs
  `meet-assistant config set update_token <token>` in their terminal. Check with `meet-assistant update --check`: no
  error in its `service` line.

## 5. The extension: the user's step

Run `meet-assistant extension`: it prints the extension's folder and copies it to the clipboard (on Linux only with
`wl-copy`, `xclip` or `xsel`). Then give the user these steps with that exact path:

1. In the Chrome profile they use for Meet, open `chrome://extensions`.
2. Turn on Developer mode (the switch at the top right).
3. Click Load unpacked.
4. In the folder dialog press `Cmd+Shift+G` (macOS) or `Ctrl+L` (Linux), paste the path, press Enter, then Select.

Chrome shows these labels in its own interface language: name them as the user sees them.

Then check every ten seconds or so, for a few minutes, that `meet-assistant status --json` shows `extension.level` as
`ok` (its text says `connected`). Opening a Meet tab in that profile makes the extension check in sooner. A Meet tab
opened before the extension was loaded does not record until it is reloaded.

## 6. Finish

Run `meet-assistant status`: every line should be `ok`, apart from what the user chose to leave off (notes, search by
meaning). Then tell the user:

- Recording starts by itself when they join a call in Chrome (a red `REC` on the extension's icon); the transcript
  and notes come a few minutes after the call. Participants should be told the call is recorded.
- Restart Claude Code and Codex sessions, this one included, to get the meeting tools.
- Open a new terminal if PATH was changed.
- macOS may show "Background Items Added: bun": that is the service. Keep it on in System Settings > General >
  Login Items.
- The temporary clone can be deleted.

## When something fails

| What you see | What to do |
|---|---|
| `do not run the installer as root` | run it as the user, without `sudo` |
| `this clone has no release tag` | `git -C <clone> fetch --tags`, then run it again |
| `` `systemctl --user` does not answer `` | run it in the user's desktop session, or with `--no-service` |
| `the DeepInfra key was rejected` | the key is wrong: the user checks it at https://deepinfra.com/dash/api_keys; run without `--deepinfra-key` and do step 4 |
| DeepInfra: `no balance` | the user adds funds, then `meet-assistant retry` |
| Voyage limits accounts without a payment method | the user adds a card at https://dashboard.voyageai.com (the free tokens stay free), or install with `--no-voyage` |
| `claude` or `codex`: `not signed in` | the user runs `claude` and logs in (or `codex login`) in their terminal; then `meet-assistant install --repair --yes --ai claude` (or `codex`) and `meet-assistant retry` |
| `is blocked on this machine` | the user rolled back from that version, or it did not start; the installer keeps the working one. `--allow-blocked` only if the user asks |
| `is installed, newer than this` | `git -C <clone> pull` and run it again, or `meet-assistant install --repair` |
| `is used by another program` (a port) | `--port` with a free port |
| `which macOS protects` | `MEET_ASSISTANT_HOME` or `--extension-dir` must point outside Desktop, Documents, Downloads and iCloud Drive |
| status `service` is not `ok` | `meet-assistant start`; on macOS check Login Items, where the service may be listed as `bun` |
| status `extension`: `knocks without the service's secret` | `meet-assistant extension rebuild`, then the reload button of Meet Assistant in `chrome://extensions` |
| status `extension`: `not seen since the service started` | step 5 again, in the right Chrome profile; on Linux, a Chromium from snap or flatpak will not do: Google Chrome from the .deb or .rpm package |
| a call is not recorded | reload the Meet tab; `meet-assistant status` names the reason |

Anything else: `meet-assistant doctor` (read-only checks, each with its fix) and `meet-assistant logs`.
`meet-assistant doctor --report` writes a report with the keys masked that the user can attach to an issue at
https://github.com/vadimstroganov/meet-assistant/issues.
