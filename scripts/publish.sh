#!/usr/bin/env bash
# Commit built question files and push. If another build pushed meanwhile, keep both sets of question
# files (ours win on the same file) and rebuild index.json from all of them, so no build's work is lost.
set -e
git config user.name "question-builder"
git config user.email "actions@users.noreply.github.com"
git add public/data build
git fetch -q origin main
if git diff --cached --quiet; then
  [ -z "$(git log origin/main..HEAD --oneline)" ] && { echo "No changes"; exit 0; }
else
  git commit -qm "${1:-Rebuild questions}"
fi
for i in 1 2 3 4 5; do
  git pull -q --rebase -X theirs origin main || { git rebase --abort || true; sleep 3; continue; }
  REINDEX=1 node scripts/build.mjs
  git add public/data
  git diff --cached --quiet || git commit -qm "Reindex questions"
  git push -q origin HEAD:main && exit 0
  sleep $((i * 5))
done
echo "Could not push after 5 tries"; exit 1
