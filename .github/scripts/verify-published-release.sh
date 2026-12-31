#!/usr/bin/env bash
# Both apps independently verify GitHub's run, publication and branch state.
set -euo pipefail
run_id=${1:?release run required}
[[ $run_id =~ ^[0-9]+$ ]]
repo="repos/$GITHUB_REPOSITORY"
run=$(gh api "$repo/actions/runs/$run_id")
jq -e --arg repo "$GITHUB_REPOSITORY" --arg bot "$OPS_BOT" '
  .path == ".github/workflows/release.yaml" and .event == "push" and
  .conclusion == "success" and .head_repository.full_name == $repo and
  .actor.type == "Bot" and (.actor.id | tostring) == $bot
' <<<"$run" >/dev/null

branch=$(jq -r .head_branch <<<"$run")
head=$(jq -r .head_sha <<<"$run")
[[ $branch =~ ^release/v[0-9]+\.[0-9]+\.[0-9]+$ && $head =~ ^[0-9a-f]{40}$ ]]
tag=${branch#release/}
test "$(git rev-parse "refs/remotes/origin/$branch")" = "$head"
test "$(git rev-parse "refs/tags/$tag^{commit}")" = "$head"
gh api "$repo/releases/tags/$tag" | jq -e --arg tag "$tag" '
  .tag_name == $tag and .draft == false and .prerelease == false
' >/dev/null
bash .github/scripts/verify-release-tree.sh "$head" "${tag#v}" "$GITHUB_SHA"

{
  echo "branch=$branch"
  echo "head=$head"
} >> "$GITHUB_OUTPUT"
