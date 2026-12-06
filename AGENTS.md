# AGENTS.md

dojo is a terminal dashboard and CLI for Claude Code and Codex accounts across your machines. It is
written in TypeScript and compiled with bun into one binary per platform.

Keep everything simple, short and easy to maintain. Make the smallest change that works.

## Where code goes

- App code lives in `apps/cli/src`, in flat folders named for a domain. No nested folders, and no
  index files that only re-export.
- Put new code in the folder and file whose job it serves. A small helper stays in the file that
  uses it.
- Start a new file when a piece has its own job and name. Start a new folder only for a new domain
  that will hold several files. One file never needs its own folder.
- Keep command definitions thin: they parse options and call domain code. The dashboard calls the
  same domain code.
- Read the environment, paths, output and child processes through the `Context` you are passed,
  never `process.env` or `homedir()`. That is what lets tests run against a throwaway home.
- Build and release tools go in `scripts/`, npm packaging in `npm/`, and tests in `testing/`.

## Naming and imports

- File names are lowercase kebab-case, such as `update-policy.ts`.
- Relative imports end in `.ts`. Node built-ins use the `node:` prefix. Types use `import type`.
- Use named exports, not default exports.
- Prettier formats code and Markdown at 100 columns. Run `pnpm format` before you commit.

## Tests

- Tests are plain Node scripts in `testing/*.mjs` that use `node:assert/strict` and print a
  `PASS ...` line for each behavior they check.
- Put fake CLIs, SSH transports and other fixtures in `testing/fixtures/`.
- A suite that drives the compiled binary takes its path as the first argument, defaulting to
  `dist/dojo-<platform>-<arch>`, and runs with `node`. A suite that imports `.ts` source runs with
  `apps/cli/node_modules/.bin/bun testing/<name>.mjs`.
- Each suite makes its own temporary home and deletes it at the end. Never touch the real
  `~/.claude`, `~/.codex` or `~/.dojo`.
- CI runs `testing/daemon.mjs` and `testing/release.mjs`. Call a new suite from `testing/daemon.mjs`
  so CI runs it too.

## Verify a change

These are the CI checks. Run them from the repo root:

```sh
pnpm install --frozen-lockfile
pnpm format:check
pnpm typecheck
pnpm compile
mkdir -p .sandbox/home
HOME="$PWD/.sandbox/home" DOJO_NO_UPDATE=1 node testing/daemon.mjs
HOME="$PWD/.sandbox/home" DOJO_NO_UPDATE=1 node scripts/release.mjs --prepare-only
HOME="$PWD/.sandbox/home" DOJO_NO_UPDATE=1 node testing/release.mjs
```

`pnpm compile` builds all four targets (macOS and Linux, arm64 and x64), which the release checks
need. `pnpm compile linux-x64` builds one. Keep scratch files in `.sandbox/`, which git ignores.

## Commits and pull requests

- Commit messages and PR titles follow Conventional Commits, such as
  `fix(hosts): retry a dropped SSH check`. The subject starts with a lowercase verb. CI checks both
  with commitlint, and `pnpm hooks:install` checks commits as you make them.
- Work on a short topic branch. PRs are squash-merged, and the PR title becomes the commit on
  `main`.
- Write PR titles and bodies with `.claude/skills/pr-writing/SKILL.md`.
- Apply `.claude/skills/clean-copy/SKILL.md` to all prose: docs, dashboard text, help text and PRs.

## Docs

- `README.md` at the root is the only README and is written for users. The npm packages copy it when
  they publish.
- This file holds the rules for working in the repo. `CLAUDE.md` only points here. New docs go in
  one of these two files, not in new ones.
- Keep `README.md` short and put option details in `--help`. In a PR, fix only README lines that
  became wrong, and add to it only for a major new feature, in one line at most. Check every command
  it shows against `dojo <command> --help`.
- Write rules here, not the current state: no file trees and no lists of modules.

## Releases

- The version and release stage live in `apps/cli/package.json`. Change them in a PR.
- npm trusts `release.yml` in `scornz/dojo`, in the `npm` environment, to publish the packages, so
  keep that file name and environment and never add an npm token.
- Self-update, the installer's `latest` link and the Homebrew tap only see published releases, never
  drafts.
- Agents never approve a deployment, publish a draft release themselves or change the `release`
  environment's protection rules.
- To try a build before a release, run `node scripts/preview.mjs`. Unpack the bundle it makes on a
  test machine and run `sh ./install.sh --from-dir "$PWD"` inside it.
- Only the `publish` job signs the Mac binaries, with the Developer ID certificate in the `release`
  environment. Other builds keep an ad-hoc signature. macOS checks privacy grants, such as Screen
  Recording, against the identifier `dojo` and the certificate's team, so never change either.
- To try the signed Mac binaries before a release, ask the owner, then push an rc tag of the version
  in `apps/cli/package.json`, such as `v0.2.0-rc.1`, on a commit on `main`. Once the owner approves
  its `publish` job, the run keeps them as its `dojo-darwin-signed` artifact. An rc tag drafts and
  publishes nothing.

To release `v0.2.0`:

1. Once the version change merges, tag that commit on `main` and push the tag:
   `git tag v0.2.0 && git push origin v0.2.0`. The tag must match the version.
2. The tag starts the `release` workflow. It runs CI, then drafts the GitHub release with the
   binaries. Wait for the `draft` job to pass: `gh run list --workflow release.yml`.
3. Save the draft's notes with `gh release view v0.2.0 --json body -q .body > .sandbox/notes.md`.
   They list the commits since the last tag. Rewrite them in the format below and save them to the
   draft, which stays a draft: `gh release edit v0.2.0 --notes-file .sandbox/notes.md`.
4. Tell the owner the draft is ready. The owner reads it on GitHub and approves the run's `publish`
   job, which signs the Mac binaries, puts them in the draft and publishes it.
5. The `npm` job follows. Once it passes, check that `npm view @scornz/dojo version` and
   `gh release view --json tagName` show the new version. The tap's hourly `update` workflow then
   moves the formula to it. To run it now: `gh workflow run update.yml -R scornz/homebrew-tap`.

Release notes start with a header and a sentence or two on what the release does, then list the
changes users see under Features and Fixes. Each bullet is one line ending with its PR number. Leave
out docs, CI, refactors and tests, and drop an empty section.

```markdown
## dojo 0.2.0

Sort the dashboard's accounts, and keep SSH hosts online through a dropped check.

### Features

- Sort accounts by name or by machine in the dashboard (#21)

### Fixes

- Retry an SSH check that drops once instead of marking the host offline (#24)
```
