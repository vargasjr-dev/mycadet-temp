#!/usr/bin/env bash
# Exercise the production gates offline against a disposable Git repository.
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git archive HEAD -- bun.lock '*/package.json' clients/chrome-extension/manifest.json | tar -x -C "$tmp"
mkdir -p "$tmp/.github"
cp -R .github/scripts "$tmp/.github/"
cd "$tmp"
git init -q -b main
git config user.name Test
git config user.email test@example.com
git add .
git commit -qm base
export GITHUB_SHA=$(git rev-parse HEAD)
export GITHUB_REPOSITORY=example/repo OPS_BOT=123 GITHUB_OUTPUT="$tmp/output"
version=1.2.3456
branch=release/v$version
git switch -qc "$branch"
node .github/scripts/bump-release.mjs "$version"
git commit -qam "Release v$version"
head=$(git rev-parse HEAD)
git bundle create "$tmp/release.bundle" "refs/heads/$branch" ^"$GITHUB_SHA"
git switch -q main
git fetch -q --no-tags "$tmp/release.bundle" "refs/heads/$branch"
test "$(git rev-parse FETCH_HEAD)" = "$head"
git init -q --bare remote.git
ref=refs/heads/$branch
git push -q --force-with-lease="$ref:" remote.git "FETCH_HEAD:$ref"
git update-ref "refs/remotes/origin/$branch" "$head"
git tag "v$version" "$head"

gh() {
  case "$2" in
    repos/example/repo/actions/runs/42)
      jq -n --arg sha "$head" --arg branch "$branch" --arg result "$result" '{
        path: ".github/workflows/release.yaml", event: "push", conclusion: $result,
        head_repository: {full_name:"example/repo"}, actor:{type:"Bot", id:123},
        head_sha:$sha, head_branch:$branch
      }' ;;
    repos/example/repo/releases/tags/*)
      jq -n --arg tag "v$version" '{tag_name:$tag,draft:false,prerelease:false}' ;;
    *) return 1 ;;
  esac
}
export -f gh
export head branch version result=success
reject() {
  if "$@" >/dev/null 2>&1; then
    echo "Unexpected success: $*" >&2
    exit 1
  fi
}
verify=(bash .github/scripts/verify-published-release.sh 42)
"${verify[@]}"
grep -qx "head=$head" "$GITHUB_OUTPUT"
result=failure reject "${verify[@]}"
OPS_BOT=456 reject "${verify[@]}"
git tag -f "v$version" "$GITHUB_SHA"
reject "${verify[@]}"

git switch -q "$branch"
echo tampered >> bun.lock
git commit -qam "Release v$version"
reject git push --force-with-lease="$ref:" remote.git "HEAD:$ref"
reject bash .github/scripts/verify-release-tree.sh "$(git rev-parse HEAD)" "$version" "$GITHUB_SHA"
# A single commit with the right message and an unrelated lockfile edit.
bad=$(git commit-tree HEAD^{tree} -p "$GITHUB_SHA" -m "Release v$version")
reject bash .github/scripts/verify-release-tree.sh "$bad" "$version" "$GITHUB_SHA"
echo "Release gates passed"
