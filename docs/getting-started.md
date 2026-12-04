# Getting started

Install Meet Assistant, load the extension into Chrome, record the first call, and check what your platform needs.

## Quick start

```sh
git clone https://github.com/vadimstroganov/meet-assistant.git
cd meet-assistant
./install.sh
```

The installer downloads its own Bun, asks a few questions, starts the background service and tells you how to load the
extension. For development, use a **checkout** instead:

```sh
git clone https://github.com/vadimstroganov/meet-assistant.git && cd meet-assistant
bun install --frozen-lockfile
bun src/cli/main.ts help
```

An installation is managed: it supports `update`, `rollback` and `uninstall`, and runs a built release, never the
files of the clone. A checkout runs TypeScript directly with no build step; see [`CONTRIBUTING.md`](../CONTRIBUTING.md).

## What you need

- macOS or Linux, arm64 or x86_64, and a user account that is not root (the installer refuses to run as root).
- Google Chrome. On Linux, Chrome from the .deb or .rpm package is the tested setup. A Chromium from snap or flatpak
  cannot read hidden folders, so when the installer detects one it puts the extension into
  `~/meet-assistant-extension` instead of the hidden default.
- `git`, `curl` and `tar`; on Linux also `unzip`. The installer names the exact package command for anything missing.
- On Linux, user services: `systemctl --user show-environment` has to exit 0. Without them, install with
  `--no-service` and keep `meet-assistant daemon` running in a terminal while calls are recorded.

### Providers

Speech to text, AI notes and search by meaning are three roles, each filled by a provider you choose. These are the
providers the installer sets up; pick one per role you want.

| Role | Needed | Provider | How to get it |
| --- | --- | --- | --- |
| Speech to text | yes | DeepInfra | sign up at [deepinfra.com](https://deepinfra.com), create a key under [API Keys](https://deepinfra.com/dash/api_keys) and add funds; an hour of calls costs about three cents |
| AI notes | optional | Claude Code | a Claude subscription, and `claude` signed in |
| AI notes | optional | Codex CLI | a ChatGPT subscription, and `codex login` |
| Search by meaning | optional | Voyage AI | sign up at [voyageai.com](https://www.voyageai.com), create a key and add a payment method: the free allowance stays, and without a card requests are heavily limited |

Without a provider for notes you still get transcripts and word search. Without one for search by meaning, search is
by words only and nothing goes to Voyage AI. Without a speech-to-text key the installer still installs: calls are
recorded and wait for the key.

A role is not tied to these names. Each one also takes any OpenAI-compatible endpoint, set after the installation
with `meet-assistant config set`: the keys are in [Configuration](configuration.md#keys), and how the roles fit
together is in [Providers](architecture.md#providers).

## Installing

`./install.sh` picks the newest release tag of the clone, extracts its built files, and runs the installer of that
release. In a terminal it asks:

1. the DeepInfra key (checked at once with half a second of silence);
2. which AI writes the notes: `claude`, `codex` or none, with whatever it found signed in offered first;
3. a Voyage key, or Enter to skip;
4. the language most calls are in and the language of the notes: `ru` or `en`.

Then it writes the files, starts the service (a launchd agent on macOS, a `systemd --user` unit on Linux), adds the
`meet-assistant` MCP server to Claude Code and Codex when they are installed, and waits for the extension.

Every answer is also a flag, so the installer runs without a terminal, for example from an AI agent:

```sh
./install.sh --yes --ai claude --no-voyage --language en --summary-language en --add-to-path
```

`./install.sh --help` lists the flags. Running the installer again is safe: it repairs the installation and keeps
every earlier answer. If it offers to add `~/.local/bin` to your PATH, accept: that is where the `meet-assistant`
command lives. Restart open Claude Code and Codex sessions so they see the meeting tools.

To let an AI agent do all of this, give it [Installing with an AI agent](install-with-ai.md).

## Loading the extension

The extension is not in the Chrome Web Store: Chrome loads it from a folder the installer filled for your machine.

1. Open `chrome://extensions` in the Chrome profile you use for Meet.
2. Turn on Developer mode (the switch at the top right).
3. Click Load unpacked.
4. In the folder dialog press `Cmd+Shift+G` on macOS or `Ctrl+L` on Linux, paste the extension's path and confirm.
   The installer prints the path; when it adds `(copied to the clipboard)`, the path is already in the clipboard. On
   Linux that needs `wl-copy`, `xclip` or `xsel`; otherwise copy the path from the output.

When the extension checks in, the installer prints **Extension connected**. After that the cloned folder can be
deleted: the installation keeps its own copy of the release repository for updates.

`meet-assistant extension` prints the folder and the steps again, for another Chrome profile or after the extension
was removed.

## The first call

- **Recording.** Join a call in Chrome. The recording starts by itself and the extension's icon shows a red `REC`.
  The transcript and the notes appear a few minutes after the call ends. A Meet tab that was open before the extension
  was first loaded does not record until it is reloaded.
- **The extension's popup** shows the current call: pause or resume the recording, rename the call, choose its
  language. Below it are the latest meetings and the switch for automatic recording.
- **All meetings** opens the meetings page: every call with its notes and transcript, text search, copy and Markdown
  export. The ⋯ menu at the end of a meeting's title has “Delete meeting”, which removes the recording, the transcript
  and the notes from the computer.
- **Rejoins.** Leaving a call and rejoining the same room within 20 minutes shows one meeting, with each rejoin
  marked in its transcript and notes written for the whole meeting. “Split here” at a rejoin makes two meetings of it,
  and “Merge with previous meeting” joins two that were kept apart. The window is the `merge_gap_minutes` setting.
- **Claude Code and Codex.** Ask in plain words: "what did we agree with design on Tuesday?", "which action items
  from this week's standups are mine?". The assistant finds the calls through the [MCP tools](mcp.md).
- **Tell the participants** that the call is recorded.

## Platform notes

| Platform | Service | Notes |
| --- | --- | --- |
| macOS | launchd agent `com.github.vadimstroganov.meet-assistant` | macOS may show "Background Items Added: bun": that is the service. Keep it on in System Settings > General > Login Items, where it is listed as `bun`. The data folder and the extension folder must be outside Desktop, Documents, Downloads and iCloud Drive |
| Linux | `systemd --user` unit `meet-assistant.service` | beta. Tested with Chrome from the .deb or .rpm package; with a snap or flatpak Chromium the default extension folder is `~/meet-assistant-extension` |

## See also

- [Configuration](configuration.md): every setting the installer wrote, and the ones it did not ask about
- [CLI commands](cli.md)
- [Install lifecycle](lifecycle.md): updating, rolling back, uninstalling
- [Troubleshooting](troubleshooting.md)
