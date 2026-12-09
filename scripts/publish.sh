#!/usr/bin/env bash
# Commit the build's notes (build/: topic plans, learned answers, fan-wiki category lists) and push.
# The questions themselves go to the site's storage (scripts/lib-sync.mjs), not the repo.
set -e
git config user.name "question-builder"
git config user.email "actions@users.noreply.github.com"
git add build
git fetch -q origin main
if git diff --cached --quiet; then
  [ -z "$(git log origin/main..HEAD --oneline)" ] && { echo "No changes"; exit 0; }
else
  git commit -qm "${1:-Build notes}"
fi
# Anything else the build touched (nothing else is committed) would block the rebase below.
git reset -q --hard HEAD
for i in 1 2 3 4 5; do
  git pull -q --rebase -X theirs origin main || { git rebase --abort || true; sleep 3; continue; }
  git push -q origin HEAD:main && exit 0
  sleep $((i * 5))
done
echo "Could not push after 5 tries"; exit 1
