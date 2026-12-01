#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

UPSTREAM_REMOTE="${UPSTREAM_REMOTE:-origin}"
UPSTREAM_BRANCH="${UPSTREAM_BRANCH:-dev}"
UPSTREAM_REF="${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH}"
CURRENT_BRANCH="$(git symbolic-ref --short HEAD 2>/dev/null || echo "")"

echo "Fetching latest upstream changes from ${UPSTREAM_REMOTE}..."
git fetch "${UPSTREAM_REMOTE}" "${UPSTREAM_BRANCH}"

if [ "${CURRENT_BRANCH}" = "${UPSTREAM_BRANCH}" ]; then
  echo "Fast-forwarding ${UPSTREAM_BRANCH} to ${UPSTREAM_REF}..."
  git merge --ff-only "${UPSTREAM_REF}"
else
  # Keep local dev branch aligned with origin/dev without checking it out.
  if git show-ref --verify --quiet "refs/heads/${UPSTREAM_BRANCH}"; then
    git branch -f "${UPSTREAM_BRANCH}" "${UPSTREAM_REF}"
  fi

  if [ -n "${CURRENT_BRANCH}" ]; then
    if git merge-base --is-ancestor "${UPSTREAM_REF}" HEAD; then
      echo "Branch '${CURRENT_BRANCH}' is already up to date with ${UPSTREAM_REF}."
    else
      echo "Rebasing '${CURRENT_BRANCH}' onto ${UPSTREAM_REF}..."
      if ! git rebase --autostash "${UPSTREAM_REF}"; then
        echo ""
        echo "Rebase onto ${UPSTREAM_REF} hit a conflict."
        echo "Resolve conflicts then run 'git rebase --continue', or abort with 'git rebase --abort'."
        exit 1
      fi
    fi
  fi
fi

echo "Updating dependencies with bun..."
bun install
echo "Compiling native binary..."
bun run --cwd packages/cli script/build.ts --single --skip-web-ui --skip-install
echo "OpenCode is up to date and ready to use!"
