#!/usr/bin/env bash
# Use only trusted main code. Never check out the candidate commit.
set -euo pipefail
head=${1:?candidate SHA required}
version=${2:?version required}
base=${3:?trusted main SHA required}
[[ $head =~ ^[0-9a-f]{40}$ && $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
parent=$(git show -s --format=%P "$head")
[[ $parent =~ ^[0-9a-f]{40}$ ]]
git merge-base --is-ancestor "$parent" "$base"
[[ $(git show -s --format=%B "$head") == "Release v$version" ]]

script=$(realpath "$(dirname "$0")/bump-release.mjs")
expected=$(mktemp -d)
git worktree add --detach --quiet "$expected" "$parent"
trap 'git worktree remove --force "$expected"' EXIT
(cd "$expected" && node "$script" "$version" && git add -u)
git diff --exit-code --stat "$(git -C "$expected" write-tree)" "$head^{tree}"
