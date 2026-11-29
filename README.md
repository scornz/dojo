<picture>
  <source media="(prefers-color-scheme: light)" srcset="media/banner-light.svg">
  <img alt="dojo: Claude and Codex accounts moving between a laptop and two servers." src="media/banner-dark.svg" width="100%">
</picture>

<p align="center">A terminal dashboard for Claude Code and Codex accounts across your machines.</p>

<p align="center">
  <a href="https://github.com/scornz/dojo/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/scornz/dojo/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
  <a href="#install"><img alt="Platforms: macOS and Linux" src="https://img.shields.io/badge/platform-macOS%20%C2%B7%20Linux-lightgrey"></a>
</p>

<p align="center">
  <a href="#about">About</a> ·
  <a href="#features">Features</a> ·
  <a href="#install">Install</a> ·
  <a href="#usage">Usage</a> ·
  <a href="#themes">Themes</a> ·
  <a href="#license">License</a>
</p>

## About

dojo puts your Claude Code and Codex accounts in one place. Keep several logins on each machine, see
how much of each one's limits you've used, and continue a Claude conversation on any account. It
works on your own computer and on machines you reach over SSH.

## Features

- **Accounts.** Add more Claude or Codex logins to a machine. Your existing login is `main`.
- **Usage.** See how much of each account's limits you've used, as Claude or Codex last reported it.
  Readings older than 15 minutes are marked old. Claude usage needs Claude Code 2.1.330 or later.
- **Sessions.** List your conversations, and continue a Claude conversation on another account.
- **Hosts.** Add machines over SSH. dojo installs itself there if needed.
- **Remote Control.** Turn it on for each Claude account and choose which project folders it serves.
- **Open.** Open a terminal signed in to one account, or the Claude or Codex desktop app on a Mac.

## Install

dojo runs on macOS (Apple silicon and Intel) and Linux (x64 and arm64). Install it with one of:

```sh
brew install scornz/tap/dojo
npm install -g @scornz/dojo
curl -fsSL https://github.com/scornz/dojo/releases/latest/download/install.sh | sh
```

Each machine also needs the Claude Code or Codex CLI for the accounts you add there.

dojo keeps itself up to date. To stop that, turn off **Settings → Automatic updates**, or set
`automatic = false` under `[updates]` in `~/.dojo/config.toml`. Run `dojo update` to update by hand.

To remove dojo from a machine, run `dojo uninstall`. It keeps `~/.dojo`, which holds your settings
and the sign-ins for accounts you added; delete that folder to remove those too. If you installed
dojo with Homebrew or npm, also run `brew uninstall dojo` or `npm rm -g @scornz/dojo`.

### Run the daemon yourself

dojo's daemon keeps each account's Remote Control and Codex servers running. dojo starts it for you:
as a LaunchAgent on macOS, and as a systemd user service or from your shell startup files on Linux.
To run it yourself instead, so `claude` gets your terminal's environment and the macOS permissions
you gave that terminal, install with:

```sh
curl -fsSL https://github.com/scornz/dojo/releases/latest/download/install.sh | sh -s -- --manual-daemon
```

With Homebrew or npm, set `DOJO_DAEMON_MODE=manual` the first time you run `dojo`. If dojo is
already installed, run `dojo daemon mode manual`, and `dojo daemon mode service` to switch back.

Then keep the daemon running in a terminal, for example in tmux:

```sh
tmux new -s dojo 'while :; do dojo daemon run; sleep 1; done'
```

When dojo updates itself, the daemon exits and the loop starts the new version, which keeps the
running servers. dojo never starts the daemon in this mode; it tells you when it isn't running. To
set up a new host the same way, run `DOJO_DAEMON_MODE=manual dojo host add <alias>`.

## Usage

Run `dojo` to open the dashboard. The first time, a short guide walks you through setup. You can
replay it from **Settings → Get started**.

```sh
dojo add claude work                        # add a Claude login named work
dojo add codex personal                     # add a Codex login named personal
dojo status --all                           # usage on every machine
dojo session list                           # list conversations
dojo session continue <id> --account work   # continue a Claude conversation as work
dojo open work terminal                     # open a shell signed in as work
dojo host add devbox                        # add a machine by its SSH alias
dojo rc enable --account work               # turn on Remote Control for work
dojo rc add ~/code/web --account work       # serve a folder through Remote Control
dojo rc set ~/code/web --account work --spawn worktree  # start each new session in a git worktree
```

`dojo rc set-primary`, `dojo rc add` and `dojo rc set` take `--spawn` (`same-dir`, `worktree` or
`session`), `--name` for the server's sessions and `--capacity` for the most sessions at once. A
running server keeps its settings until it restarts, and `dojo rc list` shows the new ones as
pending. Several logins can serve the same folder, and each gets its own sessions back after a
restart.

Many commands take `--host <alias>` to run on another machine. Run `dojo <command> --help` for the
rest.

dojo keeps one SSH connection open to each host and reuses it, so only the first command waits for
SSH to connect. The connection closes 10 minutes after its last use.

If a host asks for a password, a one-time code or a key passphrase that isn't in ssh-agent, dojo
asks for it once in your terminal when you add the host. After the connection closes, the host shows
as needing sign-in. Choose **Reconnect** on it in the dashboard, or run `dojo host connect <alias>`.

## Themes

Press `s` to open Settings, where you can pick a theme or turn on reduced motion. To add your own
theme, add a table to `~/.dojo/config.toml`, then pick it in Settings:

```toml
[tui.themes.blue-hour]
base = "dark"
canvas = "#11182B"
accent = "#B6CAFF"
```

`base` is `dark`, `light`, `high-contrast` or `monokai-pro:ce`, and any color you leave out comes
from it. Theme names use lowercase letters, digits and hyphens. The colors are `canvas`, `chrome`,
`surface`, `panel`, `lifted`, `selected`, `inset`, `border`, `text`, `muted`, `subtle`, `accent`,
`good`, `warn`, `bad`, `claude` and `codex`.

The default theme uses colors from
[Monokai Pro (CE) for Zed](https://github.com/monokai-pro/zed/blob/master/themes/monokai-pro-ce.json)
by Erik Brüggemann, under the
[MIT license](https://github.com/monokai-pro/zed/blob/master/LICENSE.md).

## License

dojo is under the [MIT license](LICENSE). Issues and pull requests are welcome.

[Made by scornz](https://x.com/mikescornz)
