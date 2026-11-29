---
name: pr-writing
description:
  Write a short PR title and description. Use when opening a PR or writing or updating a PR title or
  description.
---

# PR description

A reviewer should get the change in 10 seconds. The diff holds the details, so the description only
says what changed, why, and how you checked it.

## Title

Conventional Commits, checked by commitlint in CI: `<type>(<optional scope>): <subject>`, e.g.
`feat(hosts): manage remote Dojo over SSH`.

- Type is one of `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`,
  `style` or `test`.
- The scope is a lowercase area name. The subject starts with a lowercase verb and has no final
  period.
- Aim for about 70 characters; commitlint rejects a title over 100.
- The title becomes the squash commit subject, so it must stand alone.

## Body

Use exactly this shape. Keep it under 100 words, not counting the footer.

```markdown
One plain sentence on what changed and why.

- A notable change, in plain words.
- Another one, only if it matters.

Testing: what you ran and what happened.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```

- Write 2–4 bullets, each under about 15 words. A trivial fix may use one.
- `Testing:` names what you actually ran and the result, or `N/A` with a short reason. Skip routine
  checks CI already runs.
- End with that footer line exactly, with nothing after it.
- No headers, `<details>`, bold, tables or other emoji.
- Put each paragraph and bullet on one line: GitHub shows every newline as a line break.

## Wording

Apply the clean-copy skill (`.claude/skills/clean-copy/SKILL.md`) to every sentence. Ask whether it
needs to exist before you polish it, cut whole clauses, and drop anything that answers a worry the
reviewer never had.

- Use everyday words and active voice. Explain any term a newcomer to dojo would not know.
- Leave out what the diff already shows: file lists, renamed symbols, test inventories, "also
  updated docs".
- No "This PR…", no "why this matters", no closing summary.
- Say why only when the diff cannot show it. Name a code symbol only when the reviewer needs it.

## Before posting

- [ ] Under 100 words without the footer: `grep -v 'Generated with' body.md | wc -w`.
- [ ] A newcomer to dojo can follow every sentence without opening the diff.
- [ ] Nothing repeats the diff: no file names, function lists or test inventories.
- [ ] The title passes: `printf '%s\n' "$TITLE" | pnpm exec commitlint`.

Write the body to a file and post with `gh pr create --title "$TITLE" --body-file body.md` (or
`gh pr edit`). When updating an existing PR, read it first with `gh pr view <n> --json title,body`
and keep the author's wording unless the facts changed.

See [references/examples.md](references/examples.md) for two PRs and a trimmed long draft.

<!-- Adapted from withlo/lo's pr-writing skill (GPL-3.0, see LICENSE). Rewritten for dojo,
2026-11-29. -->
