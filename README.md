<h1 align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="media/dojo-banner.png">
    <img src="media/dojo-banner.gif" alt="Dojo in lowercase geometric lettering." width="100%">
  </picture>
</h1>

<p align="center">A terminal dashboard for Claude Code and Codex accounts across your machines.</p>

<p align="center">
  <a href="#get-started">Get started</a> ·
  <a href="#use-dojo">Usage</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="LICENSE">MIT license</a>
</p>

## Get started

Dojo 0.1.0 is a development prerelease for Apple silicon Macs and x86-64 Linux. Build a preview
from a clean checkout with Node.js 22.5 or later and pnpm 10.32.1.

```sh
pnpm install --frozen-lockfile
node scripts/preview.mjs
```

The build prints the archive path and its SHA-256. Unpack it and follow the enclosed `README.md` to
verify and install Dojo for your user. Install the official Claude Code or Codex CLI on each machine
where you use that provider.

To install manually, copy the archive to the target Mac or Linux devbox and follow its verification
steps. In the verified, extracted folder run `sh ./install.sh --from-dir "$PWD"`. On your controller,
`dojo host add devbox --connect-only` then registers that running installation over SSH.

To install from the controller instead, run `dojo host add devbox --install --from-dir "$PWD"`
from its extracted bundle. For a recognized earlier Dojo installation or 2.0.0 development pilot,
append `--replace-legacy` to the install command after checking the host is idle. Active connections
can disconnect during replacement. Use your actual SSH alias in place of `devbox`.

## Use Dojo

Run `dojo` in a terminal. **Overview** lists each verified provider login once and shows the hosts
where it is signed in. Select a login to see a dated quota reading and its source. **Sessions**
lists conversations, and **Hosts** lists each machine’s configured profiles, including profiles that
need sign-in. On each machine, `main` is the provider’s existing default profile. Add a named
profile there for another login.
When Codex shows **Usage by profile**, open a host profile for its limits and credits. Matching
workspace names alone do not establish a shared quota.

```sh
dojo add claude work
dojo add codex personal
dojo session list
```

Continue a Claude conversation under another account on the same machine, or open a terminal for
one account. Codex history stays with the account that owns it.

One Claude login can serve several existing project folders through Remote Control. Use the
host-specific **Manage profile → Remote Control projects** action or `dojo rc list --account work`.
From Overview, pick the login and then its profile on the intended host. From Hosts, pick the
machine and manage the same profile. On a registered host, run
`dojo rc add --account work --host devbox -- '~/projects/web'` and confirm the resolved path. The
quotes let the host expand its own home directory. The
[Mac and devbox walkthrough](scripts/preview-guide.md) covers setup, recovery and controller
pairing.

Under **Hosts → Add host**, choose an SSH alias or type one. Dojo checks that machine. Connect to
an existing daemon, start a stopped one, or install Dojo there using your saved preview folder.

```sh
dojo host add devbox --connect-only
dojo status --all
```

**Settings → Automatic updates** controls the current machine. Preview installs default to off.
Automatic checks use the independent Dojo release repository’s stable releases. A published
prerelease can be selected explicitly with `dojo update --version <version>`. Installing an update
can restart the daemon. Local preview bundles work without a GitHub release.

[Made by scornz](https://x.com/mikescornz)
