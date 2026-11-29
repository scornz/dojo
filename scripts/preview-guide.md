# Dojo 0.1.0 prerelease

Use one Mac Terminal window for the walkthrough. Start with an idle devbox. Leave `coder.main` until
last if your current session depends on it. This bundle is build `@COMMIT@`.

## 1. Copy and verify the bundle on the Mac

Replace the checksum placeholder with the SHA-256 supplied for this archive. Keep the verified
extraction for installing other hosts.

```sh
archive='@ARCHIVE@'
bundle='@DIRECTORY@'
sha256='REPLACE_WITH_SUPPLIED_SHA256'
mkdir -p "$HOME/Downloads"
work=$(mktemp -d "$HOME/Downloads/dojo-preview.XXXXXXXX")
cd "$work" &&
  scp "coder.main:dojo-next/dist/$archive" . &&
  printf '%s  %s\n' "$sha256" "$archive" | shasum -a 256 -c -
```

Continue after `OK`. These commands verify the enclosed hashes, the Apple Silicon binary’s ad-hoc
code signature and the version before installation.

```sh
export DOJO_NO_UPDATE=1
test "$(uname -m)" = arm64 &&
  tar -xzf "$archive" &&
  cd "$bundle" &&
  shasum -a 256 -c SHA256SUMS &&
  /usr/bin/codesign --verify --strict ./dojo-darwin-arm64 &&
  test "$(./dojo-darwin-arm64 version)" = 0.1.0 &&
  ./dojo-darwin-arm64 --json version
```

Expect `{"product":"dojo-next","version":"0.1.0","stage":"prerelease"}`. Stop if any verification
fails. Developer ID signing and notarization are separate distribution steps.

## 2. Install or explicitly replace an earlier Dojo

```sh
bundle_dir=$PWD
d="$HOME/.local/bin/dojo"
sh ./install.sh --from-dir "$bundle_dir"
```

A fresh install starts the Dojo user daemon. A repeat with identical verified bytes keeps a healthy
daemon running. If the installer identifies an earlier Dojo or the **2.0.0 development preview**, it
requires explicit replacement. When the Mac is idle and you can interrupt its current Dojo
connections, authorize just that replacement:

```sh
sh ./install.sh --from-dir "$bundle_dir" --replace-legacy
```

Any pin in the earlier product or 2.0.0 pilot blocks replacement. A pin already matching the
installed current product is retained. Leave the pin in place unless its owner deliberately resolves
it through the earlier product’s supported release workflow. The previous `update --latest` needs a
published release and cannot clear an unpublished pilot pin by itself. An unknown executable, an
unidentified service left behind without its executable, or a newer version of this product also
blocks installation. Restore or identify the previous installation before retrying. Dojo preserves
provider profiles, registered hosts and dashboard preferences.

```sh
"$d" --json version
"$d" daemon status
"$d" status
```

## 3. Check your Mac accounts

Each tool on each machine has a protected **main · Default profile**. Claude adopts the existing
`~/.claude` and Codex adopts `~/.codex` in place. Dojo protects both from account removal. The
account argument `main` selects a provider profile on one machine; the SSH alias `coder.main`
selects a machine.

For an additional subscription, add it **once on this Mac**. The example calls the additional login
`work` in each provider. Install each provider CLI you want to use.

```sh
"$d" add claude work
"$d" add codex work --no-pair
"$d" status
```

`login` and **Sign in to CLI again** reauthenticate the selected provider CLI. **Open desktop** on
`main` uses the ordinary existing Desktop profile. A fresh named Claude Desktop profile can require
its own first-use native sign-in and reuse it on later launches. Named Codex Desktop normally reuses
its matching CLI login on macOS. Controller pairing is separate. When default and named windows are
open together, Dojo focuses the single verified default instance. If the running instances remain
ambiguous, select the window you recognize directly.

## 4. Connect or install one idle devbox

Replace this example with a configured SSH alias for a devbox you own. Start with a read-only
connection attempt:

```sh
peer=coder.alt
"$d" host add "$peer" --connect-only
```

For a compatible running daemon, this adds the alias to the Mac’s registry and leaves the remote
installation and daemon untouched. For a compatible **stopped** daemon you intend to resume, run
`"$d" host add "$peer" --start`. For an **empty** host, install the verified bundle:

```sh
"$d" host add "$peer" --install --from-dir "$bundle_dir"
```

If the remote installation was positively identified as an earlier Dojo or 2.0.0 development
preview, authorize its replacement only when possible interruption is acceptable:

```sh
"$d" host add "$peer" --install --from-dir "$bundle_dir" --replace-legacy
```

The Mac remembers the verified full bundle folder. You can change it with `--from-dir`. An SSH
registration and a provider controller authorization are independent.

## 5. Add any extra accounts on that devbox

The devbox’s existing provider logins appear as its own default profiles. Add only the named
subscriptions needed **on that machine**, even if the same account is already registered on the Mac.
Complete any provider prompt for the intended account. Dashboard sign-in uses the registered alias’s
SSH policy. If you completed provider sign-in directly on that host, refresh Dojo status to see the
account.

```sh
"$d" add claude work --host "$peer"
"$d" add codex work --host "$peer" --no-pair
"$d" status --all
"$d" session list --host "$peer"
```

To reauthenticate an existing registration, use `"$d" login claude work --host "$peer"` or
`"$d" login codex work --host "$peer" --no-pair`. Multiple named logins of one provider must belong
to distinct subscriptions on that machine.

## 6. Choose the Claude project folders

The initial primary uses the machine’s configured Dojo host folder. Replace the example paths with
actual existing project directories on the devbox. Quoting `~/...` lets the selected host resolve
them. For the default Claude profile, substitute `--account main`. Omit `--host` for a Mac-local
change.

```sh
"$d" rc list --account work --host "$peer"
"$d" rc set-primary '~/src/atlas' --account work --host "$peer"
"$d" rc add '~/src/reports' --account work --host "$peer"
"$d" rc list --account work --host "$peer"
```

Review the exact account, host and canonical folder before confirming. Setting or adding a folder
grants that Claude profile trust there. Changing the primary can disconnect clients of the previous
primary. The additional folder has its own server under the same login. Use `--preview` on a change
for a read-only plan. In **Overview**, select the Claude login, then **Manage profile** beside the
intended machine. In **Hosts**, select the machine and **Manage profile** beside the same Claude
profile. Both routes open the same controls, including **Remote Control projects** for that host and
local alias.

To retire only the additional server, run the following when you intend to disconnect it. Its
project files and conversation history stay in place.

```sh
"$d" rc remove '~/src/reports' --account work --host "$peer"
```

## 7. Verify recovery, pair a controller if needed, then repeat

```sh
ssh "$peer" 'DOJO_NO_UPDATE=1 "$HOME/.local/bin/dojo" daemon status'
"$d" rc list --account work --host "$peer"
"$d" status --all
```

A stopped workspace cannot serve projects. With a persistent home and persistent project
directories, the daemon reconciles the saved project choices when it starts again. A missing
directory shows as unavailable. See **Pause or recover** below for systemd, shell/tmux and explicit
stop behavior.

For Codex, local usage and sessions can work while remote access is off. On a host Mac, use
**Settings → Connections → Control this Mac** to enable host access when desired. When the selected
account’s relay is connected, additional controllers can be authorized with **Pair device** or:

```sh
"$d" pair codex work --device desktop --host "$peer"
```

Choose `--device phone` for a QR code, or enter the temporary desktop code on the controlling device
in **Settings → Connections → Control other devices**. Existing controller pairings stay authorized.
Repeat steps 4–7 for other idle aliases. Handle `coder.main` last from the Mac when its current Dojo
connections can be interrupted.

## Account and app reference

On the Mac, `"$d" open work desktop --tool claude` and `"$d" open work codex --tool codex` open the
selected named profiles. **Open terminal** opens a scoped shell prompt. Claude shares local project
history on a machine. Codex history stays account-scoped.

The selected host profile displays Codex’s installed CLI and actual serving version. Codex 0.144.3
supports local quota reads and a scoped Unix app-server; account-filtered session listing needs
0.168.0 or newer. For a verified worker, use **Restart app-server** or
`"$d" daemon restart codex work --host "$peer"` when a brief interruption is acceptable. Dojo
verifies the replacement version. A vendor-managed server can use a different standalone package
than the updated CLI on PATH. In its scoped terminal, `codex app-server daemon version` reports
`managedCodexPath`. On 0.144.3, running that specific executable with `update` updates its own
installation. Recheck the managed version before restarting. Use the owning app to quit and reopen
an unverified external server.

Local preview installation defaults automatic updates off and preserves a saved preference.
`DOJO_NO_UPDATE=1` temporarily suppresses updater checks in this shell. Automatic updates select
stable releases. Once a prerelease is published, `dojo update --version 0.1.0` requests that exact
version. The verified bundle works before publication.

## Check the dashboard and CLI

Run `"$d"` in an interactive terminal. **Overview** shows each verified provider login once, even
when different machines use different local names. Its signed-in count includes only verified hosts.
**Sessions** lists conversations, and **Hosts** includes all configured profiles, even when signed
out. Select **Manage profile** for machine-specific sign-in, server and project controls. Use
`[Tab]` to focus, `[Enter]` to open, `[Esc]` to go back, and `[q]` to quit. `[p]` opens Problems.
Select an entry to inspect the affected host or account. `[i]` opens Info with the build and daemon
status.

Open **Settings** with `[s]` to choose a theme, reduce motion, or revisit **Get started**.

```sh
"$d" status --all
"$d" --json status --all
"$d" session list
```

Start a new session from Claude Remote Control. **Sessions** lists live sessions and history. Select
a Claude entry to resume, continue on another account, or close it when the action is available. Use
`"$d" session --help` for command options and `--host` for a registered peer.

Overview shows a dated provider quota reading and its host. When several Codex profiles have
readings, **Usage by profile** leads to each host’s limits and credits. Workspace display names
alone cannot establish a shared billing pool. A single available observation is shown with its host.
Claude gateway budgets also stay with their reporting profile. Open the profile for its source,
observation time and reset. The meters show percent used. A weekly-only report shows one meter. A 0%
reading means none of that window is used. A 100% reading means that window is fully used. On a
verified Claude Ultra account there is no five-hour cap. Look for the absence of the Current session
bar in Claude Settings → Usage to confirm verification.
[Anthropic's Ultra guide](https://support.claude.com/en/articles/17728952-what-is-the-ultra-plan)

For each verified, signed-in Claude profile, the daemon checks the native account usage report about
every five minutes, one profile at a time. A running interactive terminal is unnecessary. Choose
**Refresh Claude usage** in the selected host profile to request an immediate background check, or
run `"$d" usage refresh claude main` on the account's host to wait for its result. The native
control sends no prompt, creates no persistent conversation, and skips local behavior analysis.
Claude 2.1.330 supports the experimental control. A new login can be verified before the provider
supplies a meter. Dojo retries missing readings after about 30 seconds, one minute, two minutes and
then five minutes. A manual check is available every 30 seconds. A response with no plan data leaves
the last valid measurement at its original observation time; an explicit empty meter list means no
windows were reported in that particular response. Neither establishes an unlimited plan. If data
stays absent, check the account in Claude Settings → Usage. Dojo never starts a model conversation
to populate a reading.
[Claude usage report](https://code.claude.com/docs/en/agent-sdk/typescript#sdkusagereport)

Claude Code’s interactive status line is an independent fallback. To use it, open a trusted project
folder, run `"$d" open main terminal --tool claude` (substitute the selected account), then run
`claude` or resume an existing session. `/usage` is the provider’s own account view. Eligible
status-line fields arrive after ordinary session activity. A Remote Control server alone does not
render a terminal status line. Dojo’s own silent wrapper redraws locally every 60 seconds; your
existing status-line command keeps its cadence and output. Unverified callbacks while Dojo is
stopped are not attributed to a later login.

Codex reads quota from the local app-server independently of the device relay. In
`"$d" --json status`, the account’s `server.relayIssue` identifies the operation, code and a safe
reason when available. Both managed restrictions and an unavailable local state database can produce
`-32600`; an unclassified refusal is shown as a refusal. Reaching a weekly quota does not establish
the cause of a relay failure. On the host Mac, check **Settings → Connections → Control this Mac**.
**Remote access off** can coexist with readable local sessions and usage.

A Claude apps gateway can report estimated USD spend and its cap. Claude `/usage` can report
personal usage credits for a separate budget. Settings → Usage in Claude shows the provider view.
Session cost is a session estimate. Codex can report workspace credits and a separate individual
monthly budget. Monthly credits can remain available after a time window reaches 100% used. Dojo
groups and rounds credit amounts on screen. Use `--json` for the original figures.

Desktop Code-tab history depends on the app. Use the CLI to find or continue local Claude sessions
if a title is missing in Desktop.

## Pause or recover

```sh
"$d" daemon stop
"$d" daemon start
"$d" daemon status
```

Run these on the machine whose daemon you want to change. If service setup needs repair, run
`"$d" daemon install` on that machine. `"$d" host remove "$peer"` forgets the SSH alias locally and
leaves the peer installation and service running.

The primary and extra project selections live in the machine’s Dojo configuration. Whenever the
daemon starts it reconciles the configured folders with the signed-in Claude accounts and available
directories.

- On Linux with a working systemd user manager, the installer enables user lingering and enables and
  starts `dojo.service` under `default.target`. The service restarts after a crash; lingering lets
  the user manager start at boot and continue after logout. If the system rejects
  `loginctl enable-linger`, installation reports the failure. Check using
  `systemctl --user status dojo.service` and `loginctl show-user "$USER" -p Linger`.
  [systemd user lingering](https://www.freedesktop.org/software/systemd/man/latest/loginctl.html)
- On a devbox without systemd, Dojo uses its shell/tmux startup hooks and a recovery process. After
  a restart, a login shell or tmux startup that loads those hooks can bring it back. You can start
  it directly with `"$d" daemon start`.
- A stopped workspace has no running servers. A persistent home retains the binary, account
  registrations and project choices. Project files must also persist at the configured paths. Once
  the workspace is running, check `"$d" rc list --account work` there or add its registered `--host`
  alias from your Mac. A deliberate `"$d" daemon stop` keeps recovery paused until you choose
  `"$d" daemon start`. Keep the extraction available for reinstalling the same verified build.
