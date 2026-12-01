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
  <a href="#uninstall">Uninstall</a> ·
  <a href="#license">License</a>
</p>

## About

dojo puts your Claude Code and Codex accounts in one place. Keep several logins on each machine, see
how much of each one's limits you've used, and continue a Claude conversation on any account. It
works on your own computer and on machines you reach over SSH.

<p align="center">
  <a href="https://x.com/mikescornz/status/2127462006685106280"><img alt="dojo demo: accounts on several machines, then a conversation continued on another account." src="media/demo.webp" width="100%"></a>
</p>

## Install

dojo runs on macOS (Apple silicon and Intel) and Linux (x64 and arm64).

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

Each machine also needs the Claude Code or Codex CLI. dojo keeps itself up to date; to stop that,
turn off **Settings → Automatic updates**.

## Features

- **Accounts.** Add more Claude or Codex logins to a machine. Your existing login is the default.
- **Usage.** See how much of each account's limits you've used, as Claude or Codex last reported it.
- **Sessions.** List your conversations, and continue a Claude conversation on another account.
- **Hosts.** Add machines over SSH. dojo installs itself there if needed.
- **Remote Control.** Turn it on for each Claude account and choose which project folders it serves.
- **Open.** Open a terminal signed in to one account, or the Claude or Codex desktop app on a Mac.

## Usage

Run `dojo` to open the dashboard. The first time, a short guide walks you through setup.

```sh
dojo add claude                              # add a Claude login
dojo add codex                               # add a Codex login
dojo status --all                            # usage on every machine
dojo session list                            # list conversations
dojo session continue <id> --account work    # continue a conversation on another account
dojo open work terminal                      # open a shell signed in to an account
dojo host add devbox                         # add a machine by its SSH alias
dojo rc add ~/code/web --account work        # serve a folder through Remote Control
```

Wherever a command takes an account, use its email or any part of it that matches one account, such
as `work`. Many commands take `--host <alias>` to run on another machine. Run
`dojo <command> --help` for the rest.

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

## Uninstall

Run `dojo uninstall`. It keeps `~/.dojo`, which holds your settings and added sign-ins. With
Homebrew or npm, also run `brew uninstall dojo` or `npm rm -g @scornz/dojo`.

## License

dojo is under the [MIT license](LICENSE). Issues and pull requests are welcome.

[Made by scornz](https://x.com/mikescornz)
