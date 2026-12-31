#!/usr/bin/env bash
# Build remote sandbox images against the latest published mycadet.
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$repo_root"

published=$(npm view mycadet version)
echo "Practice-building remote images against published mycadet@${published}"

shopt -s nullglob
dockerfiles=(operator/src/remotes/*/Dockerfile)
[ ${#dockerfiles[@]} -gt 0 ] || { echo "::error::no remote Dockerfiles found"; exit 1; }

for dockerfile in "${dockerfiles[@]}"; do
  remote=$(basename "$(dirname "${dockerfile}")")
  echo "== remote: ${remote} =="
  staged=$(bun cli/scripts/stage-remote-image-context.ts --remote "${remote}")
  sed -i "s/^ARG MYCADET_VERSION=.*/ARG MYCADET_VERSION=\"${published}\"/" "${staged}/Dockerfile"
  docker build -t "cadet-remote-practice:${remote}" "${staged}"
  rm -rf "${staged}"
done
