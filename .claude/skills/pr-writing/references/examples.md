# PR description examples

These are made-up dojo PRs. Copy the shape, not the facts.

## A feature

Title: `feat(hosts): show when each host last answered`

```markdown
The host list now shows when each SSH host last answered, so stale hosts are easy to spot.

- A host that misses three checks in a row is marked offline.
- `dojo host list` prints the same time.

Testing: `node testing/hosts.mjs` passes; checked by hand against a stopped devbox.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```

## A fix

Title: `fix(usage): stop counting Codex usage twice after a restart`

```markdown
Codex usage doubled after a daemon restart because dojo read old session logs again.

- Dojo now remembers which logs it has read.
- Wrong totals correct themselves on the next refresh.

Testing: `node testing/usage.mjs`, plus a manual restart with two Codex sessions open.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```

## Trimming a long draft

The first draft, about 130 words:

```markdown
### Summary

This PR introduces a new onboarding flow for the TUI. Previously, when a new user opened dojo for
the first time, they were shown an empty dashboard with no guidance, which was confusing. Many users
did not know where to start and had to go back to the README to learn how to add an account.

- Added `OnboardingView` in `apps/cli/src/tui/onboarding.ts`
- Updated `App` to render `OnboardingView` when `accounts.length === 0`
- Updated the README

### Why this matters

First impressions matter. A blank screen can make users think dojo is broken, and this change
ensures that every new user knows exactly what to do next. It should also cut down on support
questions.

<details>
<summary><b>Testing</b></summary>

- Added tests in `testing/tui-layout.mjs`
- Ran `pnpm typecheck` and `pnpm format:check`

</details>
```

The trimmed version, 45 words:

Title: `feat(tui): walk new users through adding an account`

```markdown
A first run used to open an empty dashboard; now dojo walks you through adding an account.

- The guide shows whenever no accounts are set up.
- Esc skips it.

Testing: `node testing/tui-layout.mjs` covers both screens; tried a first run with an empty HOME.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```

What went:

- The headers, the `<details>` block and the "Why this matters" essay.
- The file and symbol list, which the diff already shows.
- The README update and the type check, which need no mention.
