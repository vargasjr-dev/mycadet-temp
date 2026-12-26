#!/usr/bin/env bash
# Build the offline disk on a Linux x86-64 host with Docker and e2fsprogs.
set -euo pipefail
worlds=$(cd "$(dirname "$0")" && pwd)
cd "$worlds/../../.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

docker build -f "$worlds/Dockerfile" -t cadet-evals .
guest=$(docker create cadet-evals)
trap 'docker rm "$guest" >/dev/null; rm -rf "$work"' EXIT
mkdir "$work/root"
docker export "$guest" | tar -xf - -C "$work/root"

# Resolve exactly what the checkout CLI will look up when it hatches offline.
refs=$(bun -e '
  import { resolveOwnImageRefs } from "./packages/local-mode/src/remotes/docker/hatch.ts";
  import { version } from "./cli/package.json";
  console.log(Object.values(resolveOwnImageRefs(version)).join(" "));
')
read -ra images <<< "$refs"
images+=(busybox:latest ollama/ollama:latest)
for image in "${images[@]}"; do docker pull "$image"; done
docker save "${images[@]}" | gzip -1 > "$work/root/images.tar.gz"

models=$(bun -e 'import { profiles } from "./evals/src/profile.ts"; console.log(profiles.map(p => p.model).join(" "))')
read -ra tags <<< "$models"
docker run --rm --entrypoint sh ollama/ollama -ec '
  ollama serve >&2 &
  for i in $(seq 30); do ollama list >/dev/null && break; sleep 1; done
  for model in "$@"; do ollama pull "$model" >&2; done
  tar -C /root/.ollama/models -cf - .
' sh "${tags[@]}" > "$work/root/models.tar"

mkfs.ext4 -d "$work/root" -F "$work/cadet-evals.ext4" 48G
mv "$work/cadet-evals.ext4" "$worlds/cadet-evals.ext4"
