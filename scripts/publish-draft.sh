#!/usr/bin/env bash
# All assets must be present before the single publication transition.
set -euo pipefail
tag=${1:?tag required}
channel=${2:?channel required}
shift 2
: "${GH_REPO:?}" "${GITHUB_SHA:?}"
latest=true
flags=()
if [[ $channel == dev ]]; then
  flags+=(--prerelease)
  latest=false
fi
if ! gh release view "$tag" --json isDraft >/dev/null 2>&1; then
  notes=$(mktemp)
  trap 'rm -f "$notes"' EXIT
  bash scripts/prepare-github-release-notes.sh "$tag" "$notes"
  gh release create "$tag" --draft --target "$GITHUB_SHA" "${flags[@]}" \
    --title "Cadet ${tag#v}" --notes-file "$notes"
fi
release=$(gh release view "$tag" --json isDraft,targetCommitish,assets)
if [[ $(jq -r .isDraft <<<"$release") == false ]]; then
  echo "Already published. Leaving $tag unchanged."
  exit 0
fi
jq -e --arg sha "$GITHUB_SHA" '.isDraft and .targetCommitish == $sha' <<<"$release" >/dev/null
# Resume only if previously uploaded assets match this build byte for byte.
upload() {
  local file=${1%%#*} name digest
  name=$(basename "$file")
  if jq -e --arg name "$name" '.assets[] | select(.name == $name)' <<<"$release" >/dev/null; then
    digest="sha256:$(sha256sum "$file" | cut -d' ' -f1)"
    jq -e --arg name "$name" --arg digest "$digest" \
      '.assets[] | select(.name == $name and .digest == $digest)' <<<"$release" >/dev/null
  else
    gh release upload "$tag" "$1"
  fi
}
for asset in "$@"; do upload "$asset"; done
# Both release workflows download canary artifacts into these directories.
# Copy to canonical filenames: gh's # suffix is a display label, not a rename.
asset_dir=$(mktemp -d)
trap 'rm -rf "$asset_dir"; if [[ -n ${notes:-} ]]; then rm -f "$notes"; fi' EXIT

attach() {
  local source_dir="$1" pattern="$2" name="$3" source_file
  source_file=$(find "$source_dir" -type f -name "$pattern" -print -quit 2>/dev/null || true)
  if [ -z "$source_file" ]; then
    echo "::warning::$name unavailable; its desktop build produced no installer"
    return
  fi
  cp "$source_file" "$asset_dir/$name"
  upload "$asset_dir/$name"
}

attach electron-artifacts '*.dmg' mycadet.dmg
attach electron-artifacts-x64 '*.dmg' mycadet-electron-x64.dmg
attach linux-artifacts '*.AppImage' mycadet-linux-x64.AppImage
attach windows-artifacts '*.exe' mycadet-windows-x64.exe
gh release edit "$tag" --draft=false --latest="$latest"
