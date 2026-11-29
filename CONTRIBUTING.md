# Contributing to Dojo

Run `pnpm install` at the repository root. Use `pnpm hooks:install` in your clone to enable the
commit-message hook. The hook and CI use the same Conventional Commits rules.

## Changes and pull requests

Use a short topic branch such as `accounts` or `hosts`. Commit messages and PR titles follow
Conventional Commits. Use an optional scope that names the affected area, for example
`feat(hosts): manage remote Dojo over SSH`. Start the subject with a verb. Open the PR against
`main`. Merge `origin/main` into a published branch to update it, and use the PR title as the squash
commit subject.

Explain what changed and why in Summary. Use Testing for behavior that new tests cover. Include E2E
Testing when you ran a smoke or end-to-end check, with the commands, results, and platform
exercised.

## Where code goes

`apps/cli` is the private `@dojo/cli` package. Keep related code in short domain folders under
`apps/cli/src`, and use `.ts` extensions for relative source imports. Put tooling that builds or
validates the repository in `scripts/` and test-only harnesses and fixtures in `testing/`. Place any
unit tests beside their source as `*.test.ts`.

## Verify a change

Run these from the repository root. Release verification runs the executable with a throwaway home
and automatic updates disabled.

```sh
pnpm format:check
pnpm typecheck
pnpm compile
mkdir -p .sandbox/verify-home
HOME="$PWD/.sandbox/verify-home" DOJO_NO_UPDATE=1 node scripts/release.mjs --prepare-only
HOME="$PWD/.sandbox/verify-home" DOJO_NO_UPDATE=1 node testing/release.mjs
```

The smoke test runs on the current platform. CI checks both Linux x64 and macOS arm64.

## Manual pre-release checklist

Use two real test accounts per provider, separate provider profiles, and disposable hosts for
installation. Keep ordinary sign-ins, windows, and histories out of the test.

- Prepare both artifacts and the manifest. Confirm the exact filenames, size, and SHA-256 for each
  binary. On its native platform, run `<binary> version` with `DOJO_NO_UPDATE=1` and confirm it
  matches the manifest version.
- Check both Claude accounts in the provider app. Each should connect to its own Remote Control
  server from the same host folder and answer a synthetic prompt. Verify Codex app-server identity
  and use the normal pairing flow if testing a fresh controller.
- Check `dojo status` and `dojo status --all`. Compare the reported windows, source, and observation
  time with the providers. Missing or expired readings should stay unknown. Check that an
  unavailable peer is reported and the available peers still show their status.
- Run `dojo session continue <id> --account <name>` to continue a synthetic Claude conversation from
  A to B on the same machine. Confirm it resumes in the original folder with its prior context and
  only one active writer. Confirm Codex history stays account-scoped.
- On macOS, use `dojo open <name> desktop` for Claude and `dojo open <name> codex` for Codex. Verify
  both named Claude windows show the intended accounts concurrently and that each named Codex window
  reuses the corresponding CLI sign-in. Check whether reopening a named Claude window focuses that
  instance and whether its Code tab lists the seeded CLI title. Record any unverified result and use
  the CLI to find or continue local conversations.
- Run `dojo open <name> terminal` from a terminal and verify the provider reports the intended test
  account. If both tools use that name, select `--tool claude` or `--tool codex`. Exit the test
  shell and check that the original terminal still uses its original account.
- On a disposable host, try a fresh candidate install, repeat it, and exercise a v1 takeover.
  Confirm that the new daemon starts, repeated setup leaves one daemon, and unrelated settings,
  startup entries, and owned data survive. Check SSH host registration and local-only removal.
- Close only test windows and sessions, stop disposable daemons, and restore any temporary test
  links. Leave ordinary provider profiles and existing sessions alone.

## Dashboard settings

Click **Settings** or press `s`. Choose **Theme** or **Reduced motion**. Hover over a theme or use
the arrow keys to preview it. Click or press Enter to save. Press Esc to go back without saving.

Monokai Pro (Community) is the default. Dark, Light, High contrast, and saved custom palettes remain
available. Turn on **Reduced motion** to disable meter transitions. Both choices are saved in
`~/.dojo/config.toml`. `DOJO_REDUCED_MOTION=1` forces reduced motion for the current terminal.

To add a palette, append a theme table to the existing configuration, then select it in Settings.

```toml
[tui.themes.blue-hour]
base = "dark"
canvas = "#11182B"
accent = "#B6CAFF"
```

Custom names start with a letter and use lowercase letters, digits, and hyphens. Set `base` to
`dark`, `light`, `high-contrast`, or `monokai-pro:ce`. Omitted tokens use that base. Color values
use six RGB hex digits with an optional `#`.

- Surfaces: `canvas`, `chrome`, `surface`, `panel`, `lifted`, `selected`, `inset`, `border`
- Text and states: `text`, `muted`, `subtle`, `accent`, `good`, `warn`, `bad`
- Provider accents: `claude`, `codex`

An unavailable saved theme leaves its name in the config and uses the default until it returns or
you choose another theme.

The default uses color values from Monokai Pro (CE) for Zed, maintained by Erik Brüggemann, under
the MIT license.
[Palette source](https://github.com/monokai-pro/zed/blob/master/themes/monokai-pro-ce.json) and
[license](https://github.com/monokai-pro/zed/blob/master/LICENSE.md).

## Usage readings

For verified Claude profiles the daemon reads the native usage report serially, normally every five
minutes. The local dashboard refresh is nonblocking; `dojo usage refresh claude <account>` waits for
its result. Dojo sends only a read-only control frame, uses safe mode with no tools, and requests no
project or behavior data. Unsupported native protocols fall back to an interactive status-line
callback. [Native usage report](https://code.claude.com/docs/en/agent-sdk/typescript#sdkusagereport)

Dojo attributes a reading to a registered provider profile. The dashboard and `dojo status --json`
keep the provider source and observation time. Across machines, the account overview uses the newest
single observation and identifies its host. It never sums balances or limits across profiles.

- **Time windows.** The dashboard and CLI label quotas as used. A true 0% is a reading. A 100%
  reading means that window is fully used. A weekly-only report shows one meter. Claude can omit
  either window, including after a reset. The human display rounds readings without rounding a
  near-full window to 100%. The JSON retains provider precision. Verified Ultra accounts have no
  five-hour limit, but Ultra tier alone does not establish verification. On that plan, Anthropic
  says Settings → Usage with no Current session bar confirms the account is verified.
  [Claude status-line fields](https://code.claude.com/docs/en/statusline#available-data) ·
  [Ultra verification](https://support.claude.com/en/articles/17728952-what-is-the-ultra-plan)
- **Claude spend.** A Claude apps gateway can report the applicable cap, estimated spend in USD,
  percentage used, reset time and period. Dollar amounts may arrive later than the percentage. These
  are gateway observations. A session's `total_cost_usd` is a session estimate and is never treated
  as account spend. Claude `/usage` can report personal usage credits separately. Amounts appear
  when the provider gives their currency. Settings → Usage in Claude also shows the provider view.
  [Gateway fields](https://code.claude.com/docs/en/statusline#spend-limit-fields) ·
  [Native usage report](https://code.claude.com/docs/en/agent-sdk/typescript#sdkusagereport) ·
  [Personal usage credits](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans)
- **Codex credits.** The native app-server may report a workspace credit balance, an explicit
  unlimited-credit flag, and a separate individual monthly credit limit with the amount used. These
  amounts are credits. The monthly credits can have a remaining balance when a time window is fully
  used. When credit use is available and the balance is hidden, the row shows **Available**. Credit
  amounts are grouped and rounded to two decimals on screen. JSON keeps the original values.
  Rate-limit reset credits count resets. Dojo keeps financial observations for at most 15 minutes
  and drops period-specific figures at reset. A cached billing amount stays hidden until the
  app-server confirms the selected workspace or supplies a fresh reading.
  [App-server rate limits](https://learn.chatgpt.com/docs/app-server#6-rate-limits-chatgpt) ·
  [Native credit display](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/tui/src/status/rate_limits.rs#L316-L329)
