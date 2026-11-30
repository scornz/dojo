<picture>
  <source media="(prefers-color-scheme: light)" srcset="media/banner-light.svg">
  <img alt="dojo: Claude and Codex accounts moving between a laptop and two servers." src="media/banner-dark.svg" width="100%">
</picture>

<p align="center">A terminal dashboard for Claude Code and Codex accounts across your machines.</p>

<p align="center">
  <a href="https://github.com/scornz/dojo/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/scornz/dojo/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
  <a href="#install"><img alt="Platforms: macOS and Linux" src="https://img.shields.io/badge/platform-macOS%20%C2%B7%20Linux-lightgrey"></a>
  <a href="https://x.com/mikescornz"><img alt="X: @mikescornz" src="https://img.shields.io/badge/@mikescornz-000000?logo=x&logoColor=white"></a>
</p>

<p align="center">
  <a href="#about">About</a> ·
  <a href="#install">Install</a> ·
  <a href="#features">Features</a> ·
  <a href="#usage">Usage</a> ·
  <a href="#themes">Themes</a> ·
  <a href="#license">License</a>
</p>

## About

dojo puts your Claude Code and Codex accounts in one place. Keep several logins on each machine, see
how much of each one's limits you've used, and continue a Claude conversation on any account. It
works on your own computer and on machines you reach over SSH.

## Install

dojo runs on macOS (Apple silicon and Intel) and Linux (x64 and arm64). Each machine also needs the
Claude Code or Codex CLI for the accounts you add there.

**Homebrew.** Recommended on macOS and Linux.

```sh
brew install scornz/tap/dojo
```

**Install script.** Recommended on machines without Homebrew, such as servers.

```sh
curl -fsSL https://github.com/scornz/dojo/releases/latest/download/install.sh | sh
```

**npm.** An alternative if you prefer npm. It needs Node.

```sh
npm install -g @scornz/dojo
```

dojo keeps itself up to date. To stop that, turn off **Settings → Automatic updates**, or set
`automatic = false` under `[updates]` in `~/.dojo/config.toml`. Run `dojo update` to update by hand.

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

### Uninstall

Run `dojo uninstall` on each machine. It keeps `~/.dojo`, which holds your settings and the sign-ins
for accounts you added; delete that folder to remove those too. If you installed dojo with Homebrew
or npm, also run `brew uninstall dojo` or `npm rm -g @scornz/dojo`.

## Features

- **Accounts.** Add more Claude or Codex logins to a machine, each shown by its email. Your existing
  login is the default account. Added Claude accounts share its settings, skills and plugins.
- **Usage.** See how much of each account's limits you've used, as Claude or Codex last reported it.
  Readings older than 15 minutes are marked old. Claude usage needs Claude Code 2.1.330 or later.
- **Sessions.** List your conversations, and continue a Claude conversation on another account.
- **Hosts.** Add machines over SSH. dojo installs itself there if needed.
- **Remote Control.** Turn it on for each Claude account and choose which project folders it serves.
- **Open.** Open a terminal signed in to one account, or the Claude or Codex desktop app on a Mac.

## Usage

Run `dojo` to open the dashboard. The first time, a short guide walks you through setup. You can
replay it from **Settings → Get started**.

```sh
dojo add claude                             # add a Claude account and sign in to it
dojo add codex                              # add a Codex account and sign in to it
dojo login claude                           # sign in the default Claude account again
dojo login claude you@work.example          # sign in another Claude account again
dojo status --all                           # usage on every machine
dojo session list                           # list conversations
dojo session continue <id> --account work   # continue a Claude conversation on you@work.example
dojo open work terminal                     # open a shell signed in as you@work.example
dojo exec work -- claude mcp list           # run one command as you@work.example
dojo host add devbox                        # add a machine by its SSH alias
dojo rc enable --account work               # turn on Remote Control for you@work.example
dojo rc add ~/code/web --account work       # serve a folder through Remote Control
dojo rc set ~/code/web --account work --spawn worktree  # start each new session in a git worktree
```

Wherever a command takes an account, give its email, any part of the email that matches only one
account, such as `work`, or `main` for the default account. If you sign in with a different email,
`dojo login` keeps the account's own sign-in. For the default account, it asks first.

Each Claude account keeps its own user-level MCP servers. To add one to another account, run
`claude mcp add` through `dojo exec`, such as `dojo exec work -- claude mcp add --scope user …`.

Until you choose a folder, Remote Control serves your home folder, and its sessions can edit any
file there. To serve another folder, run `dojo rc set-primary <folder>`.

`dojo rc set-primary`, `dojo rc add` and `dojo rc set` take `--spawn` (`same-dir`, `worktree` or
`session`), `--name` to name the server's sessions in place of the machine's hostname, and
`--capacity` for the most sessions at once. `worktree` needs a folder in a git repository. A running
server keeps its settings until it restarts, and `dojo rc list` shows the new ones as pending.
Several logins can serve the same folder, and each gets its own sessions back after a restart.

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
