#!/bin/sh
set -eu

commits=$(git rev-list --reverse "$1..$2")
for commit in $commits; do
  # Apply the policy from the commit that adds it. Its parent also covers a policy-removal commit.
  if git cat-file -e "$commit:commitlint.config.mjs" 2>/dev/null ||
    git cat-file -e "$commit^:commitlint.config.mjs" 2>/dev/null; then
    git show -s --format=%B "$commit" | pnpm exec commitlint --verbose
  fi
done
