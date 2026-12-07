#!/usr/bin/env bash
# Merges upstream Tencent/teamai-cli main into this fork on a sync branch, then checks the result.
# Run it from a clean main. On a conflict it stops: resolve, `git commit`, and run it again to run the checks.
# It never pushes: after it passes, run the Phorge smoke, fast-forward main to the sync branch and push.
# Arguments go to vitest, so a slow machine can run the unit suite in parts: --shard=1/4, then 2/4, ...
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

git remote get-url upstream >/dev/null 2>&1 || git remote add upstream https://github.com/Tencent/teamai-cli.git
git fetch --quiet upstream
behind=$(git rev-list --count HEAD..upstream/main)

if [ "$behind" -gt 0 ]; then
  [ -z "$(git status --porcelain)" ] || { echo "The working tree has changes; commit or stash them first." >&2; exit 1; }
  [ "$(git branch --show-current)" != main ] || git switch --quiet -c "sync/upstream-$(date +%F)"
  echo "Merging $behind upstream commits into $(git branch --show-current)"
  # Merge, never rebase: main is published and releases point at its commits.
  # rerere replays conflict resolutions recorded by earlier syncs.
  git -c rerere.enabled=true -c rerere.autoUpdate=true merge --no-ff --quiet \
    -m "Merge upstream main at $(git rev-parse --short upstream/main)" upstream/main || {
    echo "Resolve the conflicts above, git commit, then run this script again for the checks." >&2
    exit 1
  }
fi

# Fork-only invariants that no test covers.
grep -q '"name": "@mahmoud-abuqtiesh/teamai-cli"' package.json || { echo "package.json lost the fork's package name" >&2; exit 1; }
grep -q "if: github.repository == 'Tencent/teamai-cli'" .github/workflows/release.yml || { echo "release.yml lost the gate that keeps the fork from publishing to npm" >&2; exit 1; }

npm ci --no-audit --no-fund
npm run typecheck
npm run lint
npm test -- "$@"
npm run build
echo "Checks passed on $(git branch --show-current). Run the Phorge smoke, then: git switch main && git merge --ff-only $(git branch --show-current) && git push origin main"
